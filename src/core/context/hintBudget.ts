import { estimateTokens } from '../tokens/usageTracker'
import { HINT_MARKER, type HintCandidate } from '../../shared/assistants'

export const MAX_PENDING_HINTS = 3

/** Count the actual injected message, including its marker and message overhead. */
function format(hint: HintCandidate, content = hint.content): { text: string; message: string } {
  const text = hint.title ? `[${hint.source}: ${hint.title}] ${content}` : `[${hint.source}] ${content}`
  return { text, message: `${HINT_MARKER}\n${JSON.stringify(text)}` }
}

export function consumeHintBudget(queue: HintCandidate[], tokenBudget: number): {
  selected: Array<{ hint: HintCandidate; text: string; message: string }>
  remaining: HintCandidate[]
} {
  const selected: Array<{ hint: HintCandidate; text: string; message: string }> = []
  const remaining: HintCandidate[] = []
  let available = Number.isFinite(tokenBudget) ? Math.max(0, Math.floor(tokenBudget)) : 0
  const ids = new Set<string>()
  const injected = new Set<string>()
  // Keep deferred candidates intact. A clipped hint does not cover the full text.
  const rulesFirst = [...queue.filter(h => h.source === 'constitution'), ...queue.filter(h => h.source !== 'constitution')]
  for (const hint of rulesFirst) {
    if (selected.length + remaining.length >= MAX_PENDING_HINTS) break
    const key = hint.content.trim().replace(/\s+/g, ' ')
    if (!key || ids.has(hint.id) || injected.has(key)) continue
    ids.add(hint.id)
    const full = format(hint)
    let formatted = full
    if (estimateTokens(formatted.message) + 4 > available) {
      // Defer whole hints to a later round rather than losing them when the
      // first hint consumed the budget. An individually oversized advisory
      // is clipped once so it cannot block the queue forever.
      if (hint.source === 'constitution' || selected.length || estimateTokens(format(hint, '').message) + 5 > available) {
        remaining.push(hint)
        continue
      }
      let low = 0, high = Math.min(hint.content.length, 8000)
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (estimateTokens(format(hint, hint.content.slice(0, mid) + '…').message) + 4 <= available) low = mid
        else high = mid - 1
      }
      const prefix = hint.content.slice(0, low).replace(/[\uD800-\uDBFF]$/, '')
      if (!prefix.trim()) { remaining.push(hint); continue }
      formatted = format(hint, prefix + '…')
    }
    const cost = estimateTokens(formatted.message) + 4
    if (cost > available) { remaining.push(hint); continue }
    if (formatted === full) injected.add(key)
    selected.push({ hint, ...formatted })
    available -= cost
  }
  return { selected, remaining }
}
