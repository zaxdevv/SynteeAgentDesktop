import { create } from 'zustand'
import type { Chat, Message, ChatMode, Project, ToolStep, QueueItemMeta, LastTurnChanges } from '../../../shared/types'
import type { OrchestrationProgress } from '../utils/orchestrationProgress'

// ── Per-chat live state ────────────────────────────────────────────────
// Раньше всё live-состояние (стриминг-текст, шаги тулов, thinking, todo)
// лежало в useState одного компонента ChatPage и не было разделено по chatId.
// При переключении чатов оно утекало в чужой чат или терялось. Теперь это
//.per-chat словарь в Zustand: каждый активный чат имеет свой LiveState,
// привязанный к chatId. ChatPage читает только liveByChat[currentChatId].
export interface LiveIter {
  textBefore: string
  thinking?: string
  thinkingMs?: number
  steps: ToolStep[]
}

export interface ChatLiveState {
  msgId: string | null
  outputSpeed?: { rate: number; at: number }
  text: string
  thinking: string
  thinkingMs?: number
  isThinkingLive: boolean
  iters: LiveIter[]
  steps: ToolStep[]
  todo: Array<{ text: string; status: 'pending' | 'in_progress' | 'done' | 'skipped' }>
  agentStatus: string | null
  rateLimitSec: number
  isTyping: boolean
  isAgentRunning: boolean
  /** Live progress для долгих тулов (run_command / process_attachments): {toolName → {stage, detail, sessionId, files...}} */
  toolProgress: Record<string, { stage: string; detail?: string; sessionId?: string; filesProcessed?: number; filesTotal?: number; filesFound?: Array<{ path: string; score: number; why: string }>; ts: number }>
  /** Live-маппинг саб-агентов, запущенных в текущем стриме. Ключ — agentId.
   *  Заполняется событием agent:spawn (эмитится из main ДО запуска worker'а
   *  суб-агента). Renderer матчит запись с live-шагом tool_call spawn_agent
   *  по callId (или по task как fallback) и сразу рисует карточку саб-агента. */
  spawnedAgents: Array<{ agentId: string; callId?: string; task: string; msgId: string; model?: string; role?: string; ts: number }>
  /** Live-прогресс оркестрации текущего рана (одна запись на фазу).
   *  Приходит событием agent:orchestration_progress, гидрируется из
   *  chat live state payload при возврате в чат. В истории тот же массив
   *  лежит в Message.orchestration. Пусто — ран без оркестрации. */
  orchestration: OrchestrationProgress[]
  /** Структурированный ретрай для UI-счётчика «повтор 3/5». Не затирается
   *  следующим onStatus (в отличие от agentStatus). Сбрасывается в null
   *  при успехе/новом раунде. */
  retry?: { attempt: number; maxAttempts?: number; reason: string; waitSec?: number } | null
  /** Последняя ошибка тула/API для индикатора ожидания. Не затирается
   *  generic «Думаю…» — показывается пока не придёт новый токен/успех. */
  lastError?: string | null
}

export type RunStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled' | 'compacting'

export interface RunStatusInfo {
  status: RunStatus
  error?: string
  msgId?: string
  ts: number
}

// Терминальные статусы, после которых показываем бейдж ✓/✗ в сайдбаре.
// 'queued' и 'running' — spinner, не бейдж.
export const TERMINAL_RUN_STATUSES: ReadonlyArray<RunStatus> = ['done', 'error', 'cancelled']

export const EMPTY_LIVE: ChatLiveState = {
  msgId: null,
  text: '',
  thinking: '',
  isThinkingLive: false,
  iters: [],
  steps: [],
  todo: [],
  agentStatus: null,
  rateLimitSec: 0,
  isTyping: false,
  isAgentRunning: false,
  toolProgress: {},
  spawnedAgents: [],
  orchestration: [],
}

// ── Side chat (параллельный доп-чат в правой панели) ───────────────────
// Эфемерный чат-в-чате: хранится только в памяти (Zustand), не пишется в БД.
// Ключ — parentId (id основного чата). Один side-чат на основной чат.
// ИИ side-чата получает сводку основного чата в системном промпте + тул
// get_main_chat_messages для запроса конкретных сообщений по мере нужды.
export interface SideChatState {
  messages: Message[]
  live: ChatLiveState
  runStatus: RunStatus | null
}

export const EMPTY_SIDE_CHAT: SideChatState = {
  messages: [],
  live: { ...EMPTY_LIVE },
  runStatus: null,
}

interface ChatStore {
  chats: Chat[]
  projects: Project[]
  activeProjectId: string | null
  currentChatId: string | null
  messages: Message[]
  // Пагинация сообщений (reverse-infinite scroll). `messages` — загруженное
  // окно (старейшее-загруженное → новейшее), а НЕ обязательно вся история.
  // hasOlderMessages = в БД есть ещё более старые сообщения (не загружены).
  // isLoadingOlder = идёт догрузка старой страницы (индикатор сверху).
  hasOlderMessages: boolean
  /** Ручная пагинация текущей панели; только она управляет верхним спиннером. */
  isLoadingOlder: boolean
  /** Тихая фоновая догрузка; отдельна от визуального состояния foreground. */
  isLoadingOlderBackground: boolean
  olderRequestSource: 'foreground' | 'background' | null
  // Сеанс меняется при каждом переходе (включая A → B → A без рендера B).
  // Ревизия инвалидирует чтение хвоста после замены истории внутри сеанса.
  historySession: number
  historyRevision: number
  historyNeedsRefresh: boolean
  olderRequest: symbol | null
  isTyping: boolean
  streamingText: string
  pinnedMessages: Message[]
  isIncognito: boolean
  activeMode: ChatMode  // оставлен как 'code' — Work-режим удалён, но поле нужно для обратной совместимости с IPC

  // ── Сплит-режим (второй чат рядом с основным, 50/50) ────────────────────
  // splitChatId — id чата в правой половине экрана (null = сплит закрыт).
  // Сплит-чат ≠ вкладка: закрытие сплита не закрывает вкладку в шапке.
  // Персистится в electron-store ('splitChatTab'), восстанавливается в App.tsx
  // при boot (валидация: чат жив, ≠ активному, не архив).
  // Автозакрытие: чат удалён (dropChatState) или заархивирован/стал активным
  // (подписка в tabs.store.ts) → splitChatId сбрасывается в null.
  splitChatId: string | null

  // Per-chat live state — ключом является chatId. Параллельные чаты
  // каждый имеют свой LiveState, не перетирая друг друга.
  liveByChat: Record<string, ChatLiveState>
  // Статус запуска chat:send для каждого chatId — для сайдбар-индикатора.
  runStatusByChat: Record<string, RunStatusInfo>
  // Непрочитанные терминальные статусы — для бейджа ✓/✗ в сайдбаре.
  // Сбрасывается в markChatRead когда пользователь открыл чат.
  unreadStatusByChat: Record<string, RunStatus>

  // ── Очередь запросов чата ──
  // Ожидающие запросы (queued) по chatId — для UI-панели очереди.
  queueByChat: Record<string, QueueItemMeta[]>
  // Активный запуск (running) по chatId. null если ничего не выполняется.
  // Отличается от runStatusByChat тем, что хранит preview/startedAt для
  // отображения в панели; сбрасывается в null на терминальном статусе.
  activeRunByChat: Record<string, QueueItemMeta | null>

  // ── ChangesBadge: изменения последнего turn'а (per-chat) ──
  // Заполняется после CHAT_STREAM_DONE (если были правки файлов),
  // сбрасывается при новом send (CHAT_RUN_STATUS='running') или undo.
  lastTurnChangesByChat: Record<string, LastTurnChanges | null>

  // Actions
  setChats: (chats: Chat[]) => void
  setProjects: (projects: Project[]) => void
  setActiveProject: (id: string | null) => void
  setCurrentChat: (id: string | null) => void
  setMessages: (messages: Message[]) => void
  // Установить окно сообщений (пагинированный загруз). Обновляет messages +
  // hasOlderMessages + LRU-кеш messagesByChat[chatId]. messages (текущий чат)
  // обновляется только если chatId === currentChatId.
  setMessagesWindow: (chatId: string, messages: Message[], hasOlder: boolean) => void
  // Догрузить старую страницу вперёд (reverse-infinite scroll). Присоединяет
  // olderMessages в начало messages и обновляет hasOlderMessages + кеш.
  prependOlderMessages: (chatId: string, olderMessages: Message[], hasOlder: boolean) => void
  // Сверка хвоста не заменяет курсор уже загруженного префикса.
  mergeMessagesTail: (chatId: string, tail: Message[], hasMore: boolean) => void
  beginOlderRequest: (chatId: string, session: number, source?: 'foreground' | 'background') => symbol | null
  finishOlderRequest: (owner: symbol, source?: 'foreground' | 'background') => void
  addMessage: (message: Message) => void
  /** Патч одного сообщения в текущем окне + LRU-кеше (без IPC — локальная
   *  оптимистичная правка после прямой записи через window.chat). */
  patchMessage: (messageId: string, patch: Partial<Message>) => void
  // Атомарный (один set()) коммит: очистка live-состояния + добавление финального
  // сообщения. Устраняет race между liveClear и addMessage — два раздельных set()
  // могли дать кратковременную пустоту в конце чата (live-пузырь исчез, сообщение
  // ещё не добавлено). Также не пишет в s.messages для чужого chatId.
  finalizeStreamMessage: (chatId: string, message: Message) => void
  appendStreamToken: (token: string) => void
  clearStream: () => void
  setTyping: (typing: boolean) => void
  pinMessage: (id: string) => void
  unpinMessage: (id: string) => void
  toggleIncognito: () => void
  setActiveMode: (mode: ChatMode) => void
  setSplitChat: (id: string | null) => void

  // Live-state actions
  setLiveState: (chatId: string, partial: Partial<ChatLiveState>) => void
  hydrateLiveState: (chatId: string, full: Partial<ChatLiveState> & { msgId: string | null }) => void
  clearLiveState: (chatId: string) => void
  setRunStatus: (chatId: string, status: RunStatus, error?: string, msgId?: string) => void
  markChatRead: (chatId: string) => void
  dropChatState: (chatId: string) => void

  // ── Очередь запросов ──
  setQueue: (chatId: string, queue: QueueItemMeta[]) => void
  setActiveRun: (chatId: string, meta: QueueItemMeta | null) => void
  setLastTurnChanges: (chatId: string, changes: LastTurnChanges | null) => void

  // ── Prune stale per-chat state ──────────────────────────────────────
  // Удаляет liveByChat/activeRunByChat записи для неактивных, не-running
  // чатов. Вызывается из setRunStatus при терминальном статусе — момент,
  // когда чат гарантированно закончил работу. Оставляет currentChatId и
  // чаты со статусом running/queued.
  pruneStaleChatState: () => void

  // ── Side chat (параллельный доп-чат) ──
  sideChatByChat: Record<string, SideChatState>
  addSideMessage: (parentId: string, message: Message) => void
  setSideLiveState: (parentId: string, partial: Partial<ChatLiveState>) => void
  hydrateSideLiveState: (parentId: string, full: Partial<ChatLiveState> & { msgId: string | null }) => void
  clearSideLiveState: (parentId: string) => void
  setSideRunStatus: (parentId: string, status: RunStatus | null) => void
  resetSideChat: (parentId: string) => void

  // ── LRU-кеш загруженных окон сообщений ──────────────────────────────────
  // Переживает переключение чатов: при возврате в недавно открытый чат
  // сообщения показываются мгновенно из кеша, без IPC + JSON-парсинга. Кеш
  // хранит окно { messages, hasOlder } по chatId. cacheOrder — порядок доступа
  // (новейшие первыми); при превышении CACHE_CAP старейшие вытесняются.
  // Ограничение: лучше держать пару чатов под рукой (типичный back-and-forth).
  messagesByChat: Record<string, { messages: Message[]; hasOlder: boolean }>
  cacheOrder: string[]

  // ── Boot gate ──
  // bootRendered — ChatPage подтвердил что отрисовал реальный контент
  // (сообщения или empty-state) после первого монтирования. App.tsx
  // удерживает BootScreen пока это false, иначе UI мелькал пустым
  // шеллом (чаты/сообщения появляются с задержкой после исчезновения сплэша).
  bootRendered: boolean
  setBootRendered: (v: boolean) => void

  // ── Редактор чата (inline-правка сообщений) ─────────────────────────────
  // editorChatId — чат, у которого включён режим редактора (null = выключен
  // везде). Привязка к chatId, а не boolean: сплит-чат — отдельный чат, и
  // режим не должен «утекать» из основного чата в сплит (и наоборот).
  // Черновики живут ТОЛЬКО в сторе — в БД ничего не пишется до applyEditorDrafts
  // (ChatPage/SplitChatPane): закрыл редактор → все изменения разом применились.
  // Draft по ключу messageId: content (правка текста простого сообщения),
  // iterTexts (правка текстовых сегментов iterations[].textBefore у сообщений
  // с тулами — по индексу итерации), hidden (скрыть из AI-контекста),
  // deleted (удалить навсегда — визуально схлопывается).
  editorChatId: string | null
  editorDrafts: Record<string, { content?: string; iterTexts?: string[]; hidden?: boolean; deleted?: boolean }>
  enterEditorMode: (chatId: string) => void
  exitEditorMode: () => void
  updateEditorDraft: (messageId: string, patch: { content?: string; iterTexts?: string[]; hidden?: boolean; deleted?: boolean }) => void
  clearEditorDraft: (messageId: string) => void
  discardEditorDrafts: () => void
}

// LRU-кеш окон сообщений: максимум хранимых чатов. Сообщения идут в
// renderer только в slim-виде (slimMessages.ts урезает tool-пейлоады),
// окно — 50 сообщений → типичный чат в кеше занимает единицы МБ. Капа 12
// покрывает частое переключение между 10+ чатами без скелетона загрузки
// (раньше капа 4 — пятый чат в цикле всегда грузился с IPC-раундом).
const MSG_CACHE_CAP = 12

function cacheWindow(s: ChatStore, chatId: string, messages: Message[], hasOlder: boolean) {
  const messagesByChat = { ...s.messagesByChat, [chatId]: { messages, hasOlder } }
  const cacheOrder = [chatId, ...s.cacheOrder.filter(id => id !== chatId)]
  if (cacheOrder.length > MSG_CACHE_CAP) {
    // Фоновый preload не должен вытеснять открытые окна.
    const victim = [...cacheOrder].reverse().find(id => id !== s.currentChatId && id !== s.splitChatId)!
    delete messagesByChat[victim]
    cacheOrder.splice(cacheOrder.indexOf(victim), 1)
  }
  return { messagesByChat, cacheOrder }
}

function replaceWindow(s: ChatStore, chatId: string, messages: Message[], hasOlder: boolean) {
  if (messages.some(message => message.chatId !== chatId)) return s
  const more = hasOlder && messages.length > 0
  const cache = cacheWindow(s, chatId, messages, more)
  if (s.currentChatId !== chatId) return cache
  return {
    ...cache, messages, hasOlderMessages: more, historyNeedsRefresh: false,
    historyRevision: s.historyRevision + 1, olderRequest: null, olderRequestSource: null,
    isLoadingOlder: false, isLoadingOlderBackground: false,
  }
}

// Порог «большого чата»: чаты с messageCount > порога НЕ догружаются тихим
// фоном целиком (рисково по памяти/перформансу на 10k+). Для них остаётся
// старый reverse-infinite scroll по требованию (со спиннером сверху). Чаты
// меньше порога грузятся полностью в фоне — минимапа стабильна, спиннер
// не показывается никогда. См. хук useBackgroundLoadFullChat.
export const LARGE_CHAT_THRESHOLD = 200

/** Селектор: является ли чат «большим» (по messageCount из списка chats).
 *  messageCount приходит из БД (COUNT(*)) при загрузке списка чатов. */
export function selectIsLargeChat(chats: Chat[], chatId: string | null | undefined): boolean {
  if (!chatId) return false
  const chat = chats.find(c => c.id === chatId)
  return (chat?.messageCount ?? 0) > LARGE_CHAT_THRESHOLD
}

export const useChatStore = create<ChatStore>((set, get) => ({
  chats: [],
  projects: [],
  activeProjectId: null,
  currentChatId: null,
  messages: [],
  hasOlderMessages: false,
  isLoadingOlder: false,
  isLoadingOlderBackground: false,
  olderRequestSource: null,
  historySession: 0,
  historyRevision: 0,
  historyNeedsRefresh: false,
  olderRequest: null,
  isTyping: false,
  streamingText: '',
  pinnedMessages: [],
  isIncognito: false,
  activeMode: 'code',
  splitChatId: null,

  liveByChat: {},
  runStatusByChat: {},
  unreadStatusByChat: {},

  queueByChat: {},
  activeRunByChat: {},

  lastTurnChangesByChat: {},

  sideChatByChat: {},

  messagesByChat: {},
  cacheOrder: [],

  bootRendered: false,
  setBootRendered: (bootRendered) => set({ bootRendered }),

  // ── Редактор чата ──
  editorChatId: null,
  editorDrafts: {},
  enterEditorMode: (chatId) => set({ editorChatId: chatId, editorDrafts: {} }),
  exitEditorMode: () => set({ editorChatId: null, editorDrafts: {} }),
  updateEditorDraft: (messageId, patch) => set(s => ({
    editorDrafts: { ...s.editorDrafts, [messageId]: { ...s.editorDrafts[messageId], ...patch } },
  })),
  clearEditorDraft: (messageId) => set(s => {
    const next = { ...s.editorDrafts }
    delete next[messageId]
    return { editorDrafts: next }
  }),
  discardEditorDrafts: () => set({ editorChatId: null, editorDrafts: {} }),

  setChats: (chats) => set({ chats }),
  setProjects: (projects) => set({ projects }),
  setActiveProject: (activeProjectId) => set({ activeProjectId }),
  setCurrentChat: (currentChatId) => set(s => {
    if (currentChatId === s.currentChatId) return s
    const cached = currentChatId ? s.messagesByChat[currentChatId] : undefined
    // id, окно и курсор публикуются одним коммитом. Пустое окно на промахе
    // не попадает в LRU: отмена/ошибка не превращается в успешный cache hit.
    return {
      currentChatId, messages: cached?.messages ?? [], hasOlderMessages: cached?.hasOlder ?? false,
      historySession: s.historySession + 1, historyNeedsRefresh: !!currentChatId,
      isLoadingOlder: false, isLoadingOlderBackground: false,
      olderRequest: null, olderRequestSource: null,
      cacheOrder: cached && currentChatId
        ? [currentChatId, ...s.cacheOrder.filter(id => id !== currentChatId)]
        : s.cacheOrder,
    }
  }),
  // patchMessage — точечная правка одного сообщения в текущем окне messages
  // и в LRU-кеше его чата (напр. hiddenFromContext после прямой записи через
  // window.chat.setMessageHidden — бейдж «скрыто из контекста»). Не трогает
  // hasOlderMessages — окно остаётся тем же.
  patchMessage: (messageId, patch) =>
    set((s) => {
      const apply = (msgs: Message[]) => msgs.map(m => (m.id === messageId ? { ...m, ...patch } : m))
      const byChat = { ...s.messagesByChat }
      for (const cid of Object.keys(byChat)) {
        if (byChat[cid].messages.some(m => m.id === messageId)) {
          byChat[cid] = { ...byChat[cid], messages: apply(byChat[cid].messages) }
        }
      }
      return {
        messages: s.messages.some(m => m.id === messageId) ? apply(s.messages) : s.messages,
        messagesByChat: byChat,
      }
    }),
  // Полная установка (rewind, compact, новый чат) и пагинированное окно
  // используют одну проверку принадлежности и одинаковый LRU.
  setMessages: messages => set(s => s.currentChatId
    ? replaceWindow(s, s.currentChatId, messages, false)
    : s),
  setMessagesWindow: (chatId, messages, hasOlder) =>
    set(s => replaceWindow(s, chatId, messages, hasOlder)),
  prependOlderMessages: (chatId, page, hasMore) => set(s => {
    const current = chatId === s.currentChatId
    const existing = current ? s.messages : s.messagesByChat[chatId]?.messages
    const oldest = existing?.[0]
    if (!existing || !oldest || oldest.chatId !== chatId || page.some(m => m.chatId !== chatId)) return s
    // Строгий курсор БД (createdAt, id). Не строим Set всего чата на каждом
    // шаге: пересечение с уже загруженным окном отсекает сам курсор.
    const seen = new Set<string>()
    const older = page.filter(m => {
      if (seen.has(m.id) || m.id === oldest.id || m.createdAt > oldest.createdAt ||
        (m.createdAt === oldest.createdAt && m.id >= oldest.id)) return false
      seen.add(m.id)
      return true
    })
    // Повтор устаревшей страницы не меняет окно; пустая страница также
    // закрывает курсор, иначе фоновая загрузка повторяла бы один IPC бесконечно.
    if (page.length && !older.length) return s
    const messages = older.length ? [...older, ...existing] : existing
    const hasOlder = older.length > 0 && hasMore
    const cache = cacheWindow(s, chatId, messages, hasOlder)
    // Pagination changes the loaded window, not the underlying history revision.
    // Cursor ownership rejects stale page replies; a tail refresh may merge into
    // the expanded prefix without losing it.
    return current ? { ...cache, messages, hasOlderMessages: hasOlder } : cache
  }),
  mergeMessagesTail: (chatId, tail, hasMore) => set(s => {
    if (s.currentChatId !== chatId || tail.some(m => m.chatId !== chatId)) return s
    const existing = s.messages
    // A cache refresh can race deletion or compaction and return an empty page.
    // Never let an empty response erase the last visible message window.
    if (!tail.length && existing.length) return s
    // hasMore относится к НАЧАЛУ ответа, не к началу всего окна. При
    // пересечении сохраняем уже прочитанные страницы и их настоящий флаг,
    // даже когда чат ранее был догружен до самого начала.
    const start = hasMore && tail.length ? existing.findIndex(m => m.id === tail[0].id) : -1
    const hasOlder = start > 0 ? s.hasOlderMessages : hasMore && tail.length > 0
    const unchanged = existing.length >= tail.length && (hasMore || existing.length === tail.length)
      && tail.every((m, i) => {
        const prev = existing[existing.length - tail.length + i]
        return prev.id === m.id && prev.content === m.content
      })
    const messages = unchanged ? existing : start > 0 ? [...existing.slice(0, start), ...tail] : tail
    // При разрыве истории нельзя склеивать два окна с дырой. Только смена
    // курсора инвалидирует уже отправленный запрос старой страницы.
    const sameCursor = messages[0]?.id === existing[0]?.id && messages[0]?.createdAt === existing[0]?.createdAt
    if (!sameCursor || !hasOlder && s.hasOlderMessages) return replaceWindow(s, chatId, messages, hasOlder)
    if (messages === existing && hasOlder === s.hasOlderMessages) return { historyNeedsRefresh: false }
    const cursorChanged = messages[0]?.id !== existing[0]?.id || messages[0]?.createdAt !== existing[0]?.createdAt
    return {
      ...cacheWindow(s, chatId, messages, hasOlder), messages, hasOlderMessages: hasOlder,
      historyNeedsRefresh: false,
      ...(cursorChanged ? { historyRevision: s.historyRevision + 1 } : {}),
    }
  }),
  beginOlderRequest: (chatId, session, source = 'foreground') => {
    const s = get()
    if (s.currentChatId !== chatId || s.historySession !== session || s.olderRequest ||
      !s.hasOlderMessages || s.messages[0]?.chatId !== chatId) return null
    const owner = Symbol(chatId)
    set({
      olderRequest: owner,
      olderRequestSource: source,
      isLoadingOlder: source === 'foreground',
      isLoadingOlderBackground: source === 'background',
    })
    return owner
  },
  finishOlderRequest: owner => set(s => s.olderRequest === owner
    ? {
        isLoadingOlder: false,
        isLoadingOlderBackground: false,
        olderRequest: null,
        olderRequestSource: null,
      }
    : s),
  addMessage: (message) =>
    set((s) => {
      if (s.messages.some(m => m.id === message.id)) return s
      // Держим кеш тёплым для chatId этого сообщения (чтобы при возврате в чат
      // финальное сообщение уже было в окне).
      const cached = s.messagesByChat[message.chatId]
      let byChat = s.messagesByChat
      if (cached) {
        byChat = {
          ...s.messagesByChat,
          [message.chatId]: { messages: [...cached.messages, message], hasOlder: cached.hasOlder },
        }
      }
      // s.messages обновляем ТОЛЬКО если сообщение принадлежит текущему чату.
      // Иначе чужое сообщение (стрим завершился в фоне) попадёт в массив
      // текущего чата → коррупция UI: сообщение A видно в чате B, а кеш B
      // при этом не обновлён → при следующем selectChat(B) оно затрётся.
      //
      // RACE GUARD: при быстром переключении чатов (send в A → switch на B
      // → switch обратно на A) selectChat делает setCurrentChat(B) синхронно,
      // но s.messages ещё содержит сообщения A пока hydrateFromMain(B) не
      // завершится и setMessagesWindow(B) не отработает. В этом окне
      // addMessage с chatId=A и currentChatId=A пройдёт проверку выше, но
      // запишет сообщение A поверх сообщений B (если setMessagesWindow(B)
      // успел выполниться). Проверяем последний элемент: если он чужого
      // chatId — s.messages contaminated, пишем только в кеш.
      if (message.chatId === s.currentChatId) {
        const lastMsg = s.messages[s.messages.length - 1]
        if (lastMsg && lastMsg.chatId !== message.chatId) {
          return { messagesByChat: byChat }
        }
        return { messages: [...s.messages, message], messagesByChat: byChat }
      }
      return { messagesByChat: byChat }
    }),
  // finalizeStreamMessage — объединяет clearLiveState + addMessage в один set().
  // Вызывается из обработчика CHAT_STREAM_DONE. Устраняет race: два раздельных
  // set() (liveClear → addMessage) давали кратковременную пустоту — live-пузырь
  // уже схлопнулся, финальное сообщение ещё не в массиве. Также не пишет в
  // s.messages для чужого chatId (см. addMessage выше).
  finalizeStreamMessage: (chatId, message) =>
    set((s) => {
      // 1. Очистка live-состояния (live-пузырь схлопывается)
      const nextLive = { ...s.liveByChat }
      delete nextLive[chatId]
      // 2. Финальное сообщение. Checkpoint-таймер main мог сохранить partial
      // с тем же id в БД, и фоновая сверка могла тащить его в кэш/messages.
      // Заменяем partial по id, не пропускаем (иначе огрызок остаётся навсегда).
      const cached = s.messagesByChat[message.chatId]
      let byChat = s.messagesByChat
      if (cached) {
        const idx = cached.messages.findIndex(m => m.id === message.id)
        if (idx >= 0) {
          const newMsgs = [...cached.messages]
          newMsgs[idx] = message
          byChat = { ...s.messagesByChat, [message.chatId]: { messages: newMsgs, hasOlder: cached.hasOlder } }
        } else {
          byChat = { ...s.messagesByChat, [message.chatId]: { messages: [...cached.messages, message], hasOlder: cached.hasOlder } }
        }
      }
      // s.messages: заменяем partial если найден, иначе добавляем (с race guard)
      if (message.chatId === s.currentChatId) {
        const idx = s.messages.findIndex(m => m.id === message.id)
        if (idx >= 0) {
          const newMsgs = [...s.messages]
          newMsgs[idx] = message
          return { liveByChat: nextLive, messages: newMsgs, messagesByChat: byChat }
        }
        const lastMsg = s.messages[s.messages.length - 1]
        if (lastMsg && lastMsg.chatId !== message.chatId) {
          return { liveByChat: nextLive, messagesByChat: byChat }
        }
        return { liveByChat: nextLive, messages: [...s.messages, message], messagesByChat: byChat }
      }
      return { liveByChat: nextLive, messagesByChat: byChat }
    }),
  appendStreamToken: (token) =>
    set((s) => ({ streamingText: s.streamingText + token })),
  clearStream: () => set({ streamingText: '', isTyping: false }),
  setTyping: (isTyping) => set({ isTyping }),
  pinMessage: (id) =>
    set((s) => {
      const msg = s.messages.find((m) => m.id === id)
      if (!msg) return s
      return { pinnedMessages: [...s.pinnedMessages, msg] }
    }),
  unpinMessage: (id) =>
    set((s) => ({ pinnedMessages: s.pinnedMessages.filter((m) => m.id !== id) })),
  toggleIncognito: () => set((s) => ({ isIncognito: !s.isIncognito })),
  setActiveMode: (activeMode) => set({ activeMode }),

  setSplitChat: (splitChatId) => {
    set({ splitChatId })
    try {
      void window.syntee?.settings?.set('splitChatTab', splitChatId)
    } catch { /* ок — вне electron (браузерный dev) */ }
  },

  setLiveState: (chatId, partial) =>
    set((s) => {
      const prev = s.liveByChat[chatId] ?? EMPTY_LIVE
      return {
        liveByChat: {
          ...s.liveByChat,
          [chatId]: { ...prev, ...partial },
        },
      }
    }),

  hydrateLiveState: (chatId, full) =>
    set((s) => ({
      liveByChat: {
        ...s.liveByChat,
        [chatId]: { ...EMPTY_LIVE, ...full },
      },
    })),

  clearLiveState: (chatId) =>
    set((s) => {
      if (!s.liveByChat[chatId]) return s
      const next = { ...s.liveByChat }
      delete next[chatId]
      return { liveByChat: next }
    }),

  setRunStatus: (chatId, status, error, msgId) =>
    set((s) => {
      const nextRunStatus: RunStatusInfo = { status, error, msgId, ts: Date.now() }
      // Для терминальных статусов — помечаем как unread (бейдж в сайдбаре).
      // Для running/queued — просто обновляем runStatus (spinner).
      const isTerminal = TERMINAL_RUN_STATUSES.includes(status)
      if (!isTerminal) {
        return {
          runStatusByChat: {
            ...s.runStatusByChat,
            [chatId]: nextRunStatus,
          },
        }
      }
      // Терминальный статус — заодно чистим stale live-состояние чужих чатов.
      const cur = s.currentChatId
      const split = s.splitChatId
      const nextLive = { ...s.liveByChat }
      const nextActive = { ...s.activeRunByChat }
      for (const id of Object.keys(nextLive)) {
        if (id === cur || id === split || id === chatId) continue
        const rs = s.runStatusByChat[id]
        if (rs && (rs.status === 'running' || rs.status === 'queued' || rs.status === 'compacting')) continue
        delete nextLive[id]
      }
      for (const id of Object.keys(nextActive)) {
        if (id === cur || id === chatId) continue
        const rs = s.runStatusByChat[id]
        if (rs && (rs.status === 'running' || rs.status === 'queued' || rs.status === 'compacting')) continue
        delete nextActive[id]
      }
      return {
        runStatusByChat: {
          ...s.runStatusByChat,
          [chatId]: nextRunStatus,
        },
        unreadStatusByChat: { ...s.unreadStatusByChat, [chatId]: status },
        liveByChat: nextLive,
        activeRunByChat: nextActive,
      }
    }),

  markChatRead: (chatId) =>
    set((s) => {
      if (!s.unreadStatusByChat[chatId]) return s
      const next = { ...s.unreadStatusByChat }
      delete next[chatId]
      return { unreadStatusByChat: next }
    }),

  dropChatState: (chatId) => {
    // Удалённый чат был открыт в сплите — закрываем сплит.
    if (get().splitChatId === chatId) get().setSplitChat(null)
    set((s) => {
      const deletedCurrent = s.currentChatId === chatId
      const nextLive = { ...s.liveByChat }
      const nextRun = { ...s.runStatusByChat }
      const nextUnread = { ...s.unreadStatusByChat }
      const nextQueue = { ...s.queueByChat }
      const nextActive = { ...s.activeRunByChat }
      const nextSide = { ...s.sideChatByChat }
      const nextByChat = { ...s.messagesByChat }
      const nextChanges = { ...s.lastTurnChangesByChat }
      const nextOrder = s.cacheOrder.filter(c => c !== chatId)
      delete nextLive[chatId]
      delete nextRun[chatId]
      delete nextUnread[chatId]
      delete nextQueue[chatId]
      delete nextActive[chatId]
      delete nextSide[chatId]
      delete nextByChat[chatId]
      delete nextChanges[chatId]
      return {
        liveByChat: nextLive,
        runStatusByChat: nextRun,
        unreadStatusByChat: nextUnread,
        queueByChat: nextQueue,
        activeRunByChat: nextActive,
        sideChatByChat: nextSide,
        messagesByChat: nextByChat,
        lastTurnChangesByChat: nextChanges,
        cacheOrder: nextOrder,
        ...(deletedCurrent ? {
          currentChatId: null,
          messages: [],
          hasOlderMessages: false,
          isLoadingOlder: false,
          isLoadingOlderBackground: false,
          olderRequest: null,
          olderRequestSource: null,
          historySession: s.historySession + 1,
          historyNeedsRefresh: false,
        } : {}),
      }
    })
  },

  setQueue: (chatId, queue) =>
    set((s) => ({
      queueByChat: { ...s.queueByChat, [chatId]: queue },
    })),

  setActiveRun: (chatId, meta) =>
    set((s) => {
      const next = { ...s.activeRunByChat }
      if (meta === null) delete next[chatId]
      else next[chatId] = meta
      return { activeRunByChat: next }
    }),

  setLastTurnChanges: (chatId, changes) =>
    set((s) => {
      const next = { ...s.lastTurnChangesByChat }
      if (changes === null) delete next[chatId]
      else next[chatId] = changes
      return { lastTurnChangesByChat: next }
    }),

  pruneStaleChatState: () =>
    set((s) => {
      const cur = s.currentChatId
      const split = s.splitChatId
      let changed = false
      // liveByChat — оставляем только current + split + running
      const nextLive = { ...s.liveByChat }
      for (const id of Object.keys(nextLive)) {
        if (id === cur || id === split) continue
        const rs = s.runStatusByChat[id]
        if (rs && (rs.status === 'running' || rs.status === 'queued')) continue
        delete nextLive[id]
        changed = true
      }
      // activeRunByChat — оставляем только running
      const nextActive = { ...s.activeRunByChat }
      for (const id of Object.keys(nextActive)) {
        if (id === cur) continue
        const rs = s.runStatusByChat[id]
        if (rs && (rs.status === 'running' || rs.status === 'queued')) continue
        delete nextActive[id]
        changed = true
      }
      if (!changed) return s
      return { liveByChat: nextLive, activeRunByChat: nextActive }
    }),

  // ── Side chat actions ──
  addSideMessage: (parentId, message) =>
    set((s) => {
      const prev = s.sideChatByChat[parentId] ?? EMPTY_SIDE_CHAT
      if (prev.messages.some(m => m.id === message.id)) return s
      return {
        sideChatByChat: {
          ...s.sideChatByChat,
          [parentId]: { ...prev, messages: [...prev.messages, message] },
        },
      }
    }),

  setSideLiveState: (parentId, partial) =>
    set((s) => {
      const prev = s.sideChatByChat[parentId] ?? EMPTY_SIDE_CHAT
      return {
        sideChatByChat: {
          ...s.sideChatByChat,
          [parentId]: { ...prev, live: { ...prev.live, ...partial } },
        },
      }
    }),

  hydrateSideLiveState: (parentId, full) =>
    set((s) => {
      const prev = s.sideChatByChat[parentId] ?? EMPTY_SIDE_CHAT
      return {
        sideChatByChat: {
          ...s.sideChatByChat,
          [parentId]: { ...prev, live: { ...EMPTY_LIVE, ...full } },
        },
      }
    }),

  clearSideLiveState: (parentId) =>
    set((s) => {
      const prev = s.sideChatByChat[parentId]
      if (!prev) return s
      return {
        sideChatByChat: {
          ...s.sideChatByChat,
          [parentId]: { ...prev, live: { ...EMPTY_LIVE } },
        },
      }
    }),

  setSideRunStatus: (parentId, status) =>
    set((s) => {
      const prev = s.sideChatByChat[parentId] ?? EMPTY_SIDE_CHAT
      return {
        sideChatByChat: {
          ...s.sideChatByChat,
          [parentId]: { ...prev, runStatus: status },
        },
      }
    }),

  resetSideChat: (parentId) =>
    set((s) => {
      const next = { ...s.sideChatByChat }
      delete next[parentId]
      return { sideChatByChat: next }
    }),
}))
