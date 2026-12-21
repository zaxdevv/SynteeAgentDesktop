/** Limits for accepted delegated requests and concurrently running child chats. */
export const DELEGATED_PENDING_LIMIT = 32
export const DELEGATED_CONCURRENCY_MIN = 1
export const DELEGATED_CONCURRENCY_MAX = 16
export const DEFAULT_DELEGATED_CONCURRENCY = 4
export const DELEGATED_CONCURRENCY_SETTING = 'delegatedChatsConcurrency'

export function normalizeDelegatedConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_DELEGATED_CONCURRENCY
  return Math.max(DELEGATED_CONCURRENCY_MIN, Math.min(DELEGATED_CONCURRENCY_MAX, Math.floor(value)))
}

export function isValidDelegatedConcurrency(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= DELEGATED_CONCURRENCY_MIN
    && value <= DELEGATED_CONCURRENCY_MAX
}
