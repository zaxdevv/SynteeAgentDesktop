import { log } from '../logger'

// Извлекает строку из любого формата reasoning токена
// Провайдеры могут слать: string, {text: "..."}, {thinking: "..."}, {content: "..."}
export function extractReasoningText(val: unknown, depth = 0): string {
  if (val == null) return ''
  if (typeof val === 'string') return val
  if (depth >= 6) return ''
  if (Array.isArray(val)) return val.map(block => extractReasoningText(block, depth + 1)).join('')
  if (typeof val === 'object') {
    const block = val as Record<string, unknown>
    // Anthropic: { type: "thinking", thinking: "..." }
    if (typeof block.thinking === 'string') return block.thinking
    // Некоторые прокси: { text: "..." }
    if (typeof block.text === 'string') return block.text
    // { content: "..." }
    if (typeof block.content === 'string') return block.content
    // { delta: { thinking: "..." } }
    if (block.delta) return extractReasoningText(block.delta, depth + 1)
    if (Array.isArray(block.content)) return extractReasoningText(block.content, depth + 1)
  }
  return ''
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

export function backoffDelay(attempt: number): number {
  const base = 1000 * Math.pow(2, attempt)
  const jitter = base * 0.3 * Math.random()
  return Math.min(base + jitter, 60000)  // max 60с
}

// Общий wall-clock deadline на все retry-попытки одного запроса.
// Если суммарное время ожидания (с учётом backoff) превысит этот лимит,
// цикл прерывается с понятным сообщением вместо тихого ожидания 8-10 минут.
export const OVERALL_TIMEOUT_MS = 4 * 60 * 1000  // 4 минуты

// Защитный потолок выполнения одного тула (Promise.race в executeCall).
// Гарантия, что любая итерация закрывается tool_result'ом — даже если тул
// завис без собственного таймаута (MCP stdio-транспорт с повисшим пайпом,
// spawn_agent с зависшим суб-агентом, исключение до эмита результата).
// Без этого агентский цикл блокируется навсегда, а UI крутит спиннер
// «Выполняется…» пока весь агент не завершится.
export const MAX_TOOL_TIMEOUT_MS = 180 * 1000  // 180 секунд

// Дефолтные параметры генерации. Ранее читались из store ('temperature' /
// 'maxTokens'), но UI-контролы сохраняли в другой ключ (modelParams) —
// настройки пользователя фактически ни на что не влияли. Поля убраны из UI;
// используем фиксированные значения (Anthropic API требует max_tokens).
export const DEFAULT_TEMPERATURE = 0.7
export const DEFAULT_MAX_TOKENS = 16384

export { log }
