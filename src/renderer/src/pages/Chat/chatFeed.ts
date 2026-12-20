import type { ChatLiveState } from '../../store/chat.store'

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
