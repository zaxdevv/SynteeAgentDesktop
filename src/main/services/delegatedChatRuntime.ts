export interface DelegatedRetryOptions {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  shouldRetry?: (error: unknown) => boolean
  sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void
}

export class DelegatedStartupCancelledError extends Error {
  constructor() {
    super('Delegated request cancelled during startup')
    this.name = 'DelegatedStartupCancelledError'
  }
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DelegatedStartupCancelledError())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delayMs)
    const abort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      reject(new DelegatedStartupCancelledError())
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export async function runDelegatedStartupWithRetry<T>(
  operation: (attempt: number) => Promise<T>, signal: AbortSignal, options: DelegatedRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3))
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 250)
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 2000)
  const shouldRetry = options.shouldRetry ?? (() => true)
  const sleep = options.sleep ?? abortableDelay

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) throw new DelegatedStartupCancelledError()
    try {
      return await operation(attempt)
    } catch (error) {
      if (signal.aborted) throw new DelegatedStartupCancelledError()
      if (attempt >= maxAttempts || !shouldRetry(error)) throw error
      const delayMs = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)))
      options.onRetry?.(attempt + 1, delayMs, error)
      await sleep(delayMs, signal)
    }
  }
  throw new Error('Delegated startup exhausted without a result')
}
