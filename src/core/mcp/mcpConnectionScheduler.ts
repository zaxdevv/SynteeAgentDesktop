type ScheduledJob = {
  signal?: AbortSignal
  start: () => void
}

/** Две FIFO-очереди: явный вызов не ждёт весь фоновый прогрев. */
export class McpConnectionScheduler {
  private active = 0
  private readonly interactive: ScheduledJob[] = []
  private readonly background: ScheduledJob[] = []
  private readonly concurrency: number

  constructor(concurrency = 3) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error('MCP connection concurrency must be a positive integer')
    }
    this.concurrency = concurrency
  }

  run<T>(job: () => Promise<T>, signal?: AbortSignal, priority: 'interactive' | 'background' = 'interactive'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const scheduled: ScheduledJob = {
        signal,
        start: () => {
          signal?.removeEventListener('abort', onAbort)
          this.active++
          // До первого микротика менеджер успеет зарегистрировать общую попытку.
          void Promise.resolve().then(() => {
            signal?.throwIfAborted()
            return job()
          }).finally(() => {
            this.active--
            const next = this.interactive.shift() ?? this.background.shift()
            next?.start()
          }).then(resolve, reject)
        },
      }
      const onAbort = (): void => {
        for (const queue of [this.interactive, this.background]) {
          const index = queue.indexOf(scheduled)
          if (index >= 0) queue.splice(index, 1)
        }
        reject(signal?.reason)
      }
      if (this.active < this.concurrency) scheduled.start()
      else {
        signal?.addEventListener('abort', onAbort, { once: true })
        this[priority].push(scheduled)
      }
    })
  }

  /** Повысить приоритет уже поставленной задачи, не создавая вторую. */
  promote(signal: AbortSignal): void {
    const index = this.background.findIndex(job => job.signal === signal)
    if (index >= 0) this.interactive.push(this.background.splice(index, 1)[0])
  }

  get activeCount(): number { return this.active }
  get queuedCount(): number { return this.interactive.length + this.background.length }
}
