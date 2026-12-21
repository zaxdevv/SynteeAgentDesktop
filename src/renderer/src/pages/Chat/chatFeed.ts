import type { ChatLiveState, useChatStore } from '../../store/chat.store'
import type { Message } from '../../../../shared/types'

export const HISTORY_PAGE_SIZE = 50

type HistoryState = ReturnType<typeof useChatStore.getState>
export type ReadPage = (chatId: string, limit: number, before?: number, id?: string) =>
  Promise<{ messages: Message[]; hasMore: boolean }>

/** Берёт только хвост истории, достаточный для первого рендера чата. */
export function selectLatestMessages<T>(messages: readonly T[], limit: number): T[] {
  const safeLimit = Math.max(0, Math.floor(limit))
  if (safeLimit === 0) return []
  return messages.length <= safeLimit ? [...messages] : messages.slice(-safeLimit)
}

/** /fork пока отдаёт всю копию. Не отдаём виртуализатору тысячи строк.
 * getMessages сортирует только по времени, поэтому при равных метках на
 * границе берём каноническую страницу из БД, чтобы не потерять соседей. */
export function forkWindow(chatId: string, messages?: Message[]) {
  if (!messages || messages.some(message => message.chatId !== chatId)) return null
  // getMessages() sorts only by created_at; the paginated reader orders by the
  // stable (created_at,id) cursor. Canonicalize here before slicing so an equal
  // timestamp at the fork boundary cannot hide or repeat an ancestor.
  const ordered = [...messages].sort((a, b) =>
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const start = Math.max(0, ordered.length - HISTORY_PAGE_SIZE)
  return { messages: ordered.slice(start), hasMore: start > 0 }
}

export interface PrependScrollSnapshot {
  oldScrollHeight: number
  oldScrollTop: number
  chatId?: string
}

/** Restores the reader anchor after newly prepended rows have been measured. */
export function restorePrependScroll(
  snapshot: PrependScrollSnapshot,
  element: { scrollHeight: number; scrollTop: number } | null,
  currentChatId?: string | null,
): boolean {
  if (!element || (snapshot.chatId != null && snapshot.chatId !== currentChatId)) return false
  const delta = element.scrollHeight - snapshot.oldScrollHeight
  if (delta <= 0) return false
  element.scrollTop = snapshot.oldScrollTop + delta
  return true
}

export interface HistoryRequestToken {
  chatId: string
  sequence: number
  cancelled: boolean
}

/** Персональный ledger истории: поздний ответ того же чата становится stale. */
export function createHistoryRequestLedger() {
  const nextByChat = new Map<string, number>()
  const activeByChat = new Map<string, HistoryRequestToken>()
  const begin = (chatId: string): HistoryRequestToken => {
    const previous = activeByChat.get(chatId)
    if (previous) previous.cancelled = true
    const token = {
      chatId,
      sequence: (nextByChat.get(chatId) ?? 0) + 1,
      cancelled: false,
    }
    nextByChat.set(chatId, token.sequence)
    activeByChat.set(chatId, token)
    return token
  }
  const isCurrent = (token: HistoryRequestToken) =>
    !token.cancelled && activeByChat.get(token.chatId) === token
  const finish = (token: HistoryRequestToken) => {
    if (activeByChat.get(token.chatId) === token) activeByChat.delete(token.chatId)
  }
  const cancel = (token: HistoryRequestToken) => {
    token.cancelled = true
    if (activeByChat.get(token.chatId) === token) activeByChat.delete(token.chatId)
  }
  const cancelAll = () => {
    for (const token of activeByChat.values()) token.cancelled = true
    activeByChat.clear()
  }
  return { begin, isCurrent, finish, cancel, cancelAll }
}

/** Проверяет, что ответ догрузки всё ещё принадлежит текущему окну. */
export function isHistoryRequestCurrent(
  request: { chatId: string; session: number; owner: symbol },
  state: { currentChatId: string | null; historySession: number; olderRequest: symbol | null },
): boolean {
  return state.currentChatId === request.chatId
    && state.historySession === request.session
    && state.olderRequest === request.owner
}

/** В компоненте только одно активное чтение хвоста. Токен защищает от
 * перестановок refresh/compact, сеанс — от A → B → A, ревизия — от rewind. */
export function createHistoryLoader(getState: () => HistoryState, read: ReadPage) {
  let active: symbol | null = null
  return {
    cancel() { active = null },
    async load(chatId: string, replace = false) {
      const before = getState()
      if (before.currentChatId !== chatId) return false
      const token = active = Symbol(chatId)
      const cached = before.messagesByChat[chatId]
      const current = (s: HistoryState) => active === token && s.currentChatId === chatId
        && s.historySession === before.historySession && s.historyRevision === before.historyRevision
      try {
        const page = await read(chatId, HISTORY_PAGE_SIZE)
        const s = getState()
        if (!current(s)) return false
        if (page.messages.some(m => m.chatId !== chatId)) throw new Error('Получена история другого чата')
        const live = s.liveByChat[chatId]
        // Не затираем локально завершённый ответ/правку и не дублируем
        // промежуточный checkpoint из БД рядом с активным пузырём.
        if (cached && !replace && (live?.isTyping || s.messages.at(-1) !== before.messages.at(-1))) return false
        let messages = page.messages
        let hasOlder = page.hasMore
        if (live?.isTyping && live.msgId) messages = messages.filter(m => m.id !== live.msgId)
        if (cached && !replace && cached.messages.length) {
          const tailFirst = messages[0]
          const oldestCached = cached.messages[0]
          const firstIsAfterCache = !!tailFirst && !!oldestCached
            && (tailFirst.createdAt > oldestCached.createdAt
              || (tailFirst.createdAt === oldestCached.createdAt && tailFirst.id > oldestCached.id))
          const tailOverlaps = messages.some(message => cached.messages.some(cachedMessage => cachedMessage.id === message.id))
          if (firstIsAfterCache && !tailOverlaps && cached.hasOlder) {
            // The fresh 50-row tail moved beyond the cached boundary. Fetch
            // cursor pages until one overlaps the cache, or reaches chat start;
            // without this bridge a plain merge would silently drop ancestors.
            const bridge: Message[] = []
            let cursor = tailFirst
            let hasMore = true
            for (let pass = 0; pass < 40 && hasMore && !bridge.some(m => cached.messages.some(c => c.id === m.id)); pass++) {
              const older = await read(chatId, HISTORY_PAGE_SIZE, cursor.createdAt, cursor.id)
              if (active !== token || !current(getState())) return false
              if (older.messages.some(m => m.chatId !== chatId)) throw new Error('Получена история другого чата')
              if (!older.messages.length) { hasMore = false; break }
              bridge.unshift(...older.messages)
              cursor = older.messages[0]
              hasMore = older.hasMore
            }
            if (bridge.length) {
              const cachedIds = new Set(cached.messages.map(message => message.id))
              const uniqueBridge = [...new Map(bridge.map(message => [message.id, message])).values()]
              let lastOverlap = -1
              for (let i = 0; i < uniqueBridge.length; i++) {
                if (cachedIds.has(uniqueBridge[i].id)) lastOverlap = i
              }
              if (!hasMore) {
                // Reaching database start proves the cached prefix is stale
                // (compact/deletion may have removed rows from it).
                messages = [...uniqueBridge.filter(m => !messages.some(t => t.id === m.id)), ...messages]
                replace = true
                hasOlder = false
              } else {
                // Include the last cache overlap as an explicit merge anchor.
                // The cache contains a later page than this bridge; appending
                // only the noncached interval after the anchor closes the gap
                // without duplicating cached rows.
                const anchor = lastOverlap >= 0 ? uniqueBridge[lastOverlap] : oldestCached
                messages = [anchor, ...uniqueBridge.slice(lastOverlap + 1).filter(m => !cachedIds.has(m.id)), ...messages]
                hasOlder = true
              }
            }
          }
        }
        if (!cached || replace) {
          // До первого ответа уже могли прийти локальные сообщения. Для
          // replace нельзя брать хвост по индексу: между запросом и ответом
          // reverse-pagination могла prepend-нуть предков, и тогда старый
          // suffix ошибочно выглядел как «новые» сообщения. Сохраняем только
          // сообщения после исходного курсора (либо всё, если окно было пустым).
          const beforeTail = before.messages.at(-1)
          const local = !replace || !beforeTail
            ? s.messages
            : s.messages.filter(message => message.createdAt > beforeTail.createdAt
              || (message.createdAt === beforeTail.createdAt && message.id > beforeTail.id))
          if (local.length) {
            const byId = new Map(messages.map(m => [m.id, m]))
            for (const m of local) byId.set(m.id, m)
            messages = Array.from(byId.values())
          }
          s.setMessagesWindow(chatId, messages, hasOlder)
        } else {
          s.mergeMessagesTail(chatId, messages, hasOlder)
        }
        return getState().messages !== before.messages
      } catch (error) {
        if (current(getState())) throw error
        return false
      } finally {
        if (active === token) active = null
      }
    },
  }
}

// Видимость синтетического ряда, а не его содержимое. Замена pending-id
// на реальный, флаши текста и обновления прогресса не меняют ключи ленты.
export function selectShowLiveBubble(state: {
  currentChatId: string | null
  liveByChat: Record<string, ChatLiveState>
}): boolean {
  const live = state.currentChatId ? state.liveByChat[state.currentChatId] : undefined
  return !!(live?.msgId && (live.isTyping || live.text || live.isThinkingLive ||
    live.steps.length || live.iters.length || Object.keys(live.toolProgress).length))
}

// За время от IPC/коммита до кадра пользователь может отлипнуть от низа
// или сменить чат. Старый callback не должен заново включить автоскролл.
export function followIfPinned(
  chatId: string | null,
  pinned: { current: boolean },
  getChatId: () => string | null,
  pin: (instant: boolean) => void,
) {
  if (!pinned.current) return
  requestAnimationFrame(() => {
    if (pinned.current && getChatId() === chatId) pin(true)
  })
}

// /compact может продолжаться в фоне или вне окна виртуализатора. Буфер
// живёт столько же, сколько ChatPage; подписывается только видимый индикатор.
export function createCompactStream() {
  const summaries = new Map<string, string>()
  const listeners = new Set<() => void>()
  let frame: number | null = null
  const publish = () => {
    frame = null
    for (const listener of listeners) listener()
  }
  const cancel = () => {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }
  return {
    get: (chatId: string) => summaries.get(chatId) ?? '',
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) cancel()
      }
    },
    append(chatId: string, chunk: string) {
      summaries.set(chatId, (summaries.get(chatId) ?? '') + chunk)
      if (listeners.size && frame === null) frame = requestAnimationFrame(publish)
    },
    reset(chatId: string) {
      if (!summaries.delete(chatId)) return
      cancel()
      publish()
    },
  }
}
