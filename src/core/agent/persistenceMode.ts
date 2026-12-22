import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { dirname, join } from 'path'

export const PERSISTENCE_MAX_PASSES = 5
export const PERSISTENCE_MAX_DURATION_MS = 60_000
// Version 1 checkpoints written by previous builds can carry a longer deadline.
const LEGACY_V1_MAX_DURATION_MS = 120_000
export const PERSISTENCE_MAX_TOKENS = 240_000
export const PERSISTENCE_MAX_CHECKPOINT_BYTES = 256_000
const MAX_ACTIONS = 200
const STATUSES = ['ready', 'running', 'completed', 'failed', 'cancelled', 'exhausted', 'approval_required', 'blocked'] as const

export type PersistenceMode = 'simple' | 'advanced'
export type PersistenceStatus = typeof STATUSES[number]
export type PersistenceActionStatus = 'reserved' | 'completed' | 'uncertain'
export interface PersistenceSettings {
  enabled: boolean
  mode: PersistenceMode
  maxPasses: number
  maxDurationMs: number
  maxTokens: number
}
export interface PersistenceAction {
  id: string
  status: PersistenceActionStatus
  reservedAt: number
  completedAt?: number
  summary?: string
}
export interface PersistenceCheckpoint {
  version: 1
  id: string
  chatId: string
  taskGeneration: string
  taskFingerprint: string
  task: string
  /** The original task identity no longer suffices for draft recovery. */
  taskRevised?: true
  workdir?: string
  facts: string[]
  plan: Array<{ text: string; status: string }>
  boundaries: string[]
  goal?: string
  status: PersistenceStatus
  pass: number
  passLimit: number
  startedAt: number
  deadlineAt: number
  tokenLimit: number
  tokensSpent: number
  lastAnswer: string
  lastFinding?: string
  actions: PersistenceAction[]
  finalAnswer?: string
  updatedAt: number
}
export interface PersistenceCheckpointStore {
  create?(checkpoint: PersistenceCheckpoint): Promise<void>
  save(checkpoint: PersistenceCheckpoint): Promise<void>
  load(chatId: string): Promise<PersistenceCheckpoint | null>
  /** Atomic durable claim shared across workers. A failed claim never authorizes work. */
  claimAction?(checkpoint: PersistenceCheckpoint, actionId: string): Promise<boolean>
}
export interface PersistenceAttempt {
  answer: string
  facts?: string[]
  plan?: Array<{ text: string; status: string }>
  boundaries?: string[]
  tokensUsed: number
  needsApproval?: boolean
  blocked?: string
  exhausted?: string
  error?: string
}
export type PersistenceVerdict =
  | { status: 'met'; detail: string; finalAnswer?: string; tokensUsed?: number }
  | { status: 'not_met' | 'error' | 'exhausted'; detail: string; tokensUsed?: number }
export interface PersistencePassContext {
  checkpoint: Readonly<PersistenceCheckpoint>
  pass: number
  remainingTokens: number
  previousFinding?: string
  signal: AbortSignal
  reserveRequest: ReservePersistenceRequest
  reserveTokens: (tokens: number) => Promise<boolean>
  reserveAction: (stableActionId: string) => Promise<boolean>
  completeAction: (stableActionId: string, summary?: string) => Promise<boolean>
}
/** A reservation is durable before sending. Only confirmed usage may release it. */
export type ReservePersistenceRequest = (tokens: number) => Promise<((actual?: number) => Promise<boolean>) | null>

export interface PersistenceRunResult {
  status: PersistenceStatus
  checkpoint: PersistenceCheckpoint
  detail: string
  finalAnswer?: string
}

export function normalizePersistenceSettings(value?: Partial<PersistenceSettings> | null): PersistenceSettings {
  const mode: PersistenceMode = value?.mode === 'advanced' ? 'advanced' : 'simple'
  if (mode === 'simple') return { enabled: value?.enabled === true, mode, maxPasses: 3, maxDurationMs: 60_000, maxTokens: 40_000 }
  const clamp = (raw: unknown, fallback: number, min: number, max: number) =>
    typeof raw === 'number' && Number.isFinite(raw) ? Math.max(min, Math.min(max, Math.floor(raw))) : fallback
  return { enabled: value?.enabled === true, mode, maxPasses: clamp(value?.maxPasses, 3, 1, 5),
    maxDurationMs: clamp(value?.maxDurationMs, 60_000, 5_000, PERSISTENCE_MAX_DURATION_MS),
    maxTokens: clamp(value?.maxTokens, 40_000, 1_000, PERSISTENCE_MAX_TOKENS) }
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
/** Exact input: whitespace inside source code is significant. */
export function persistenceTaskFingerprint(task: string): string { return digest(task) }
const validId = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && !!value.trim()
const validFingerprint = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const boundedText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max
const integer = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 40 && value.every(item => boundedText(item, 1000))

export function validPersistenceCheckpoint(value: unknown): value is PersistenceCheckpoint {
  if (!value || typeof value !== 'object') return false
  const c = value as PersistenceCheckpoint
  if (c.version !== 1 || !validId(c.id) || !validId(c.chatId) || !validId(c.taskGeneration)
    || !validFingerprint(c.taskFingerprint) || !boundedText(c.task, 4000)
    || (c.taskRevised !== undefined && c.taskRevised !== true)
    || (c.workdir !== undefined && !boundedText(c.workdir, 2000))
    || !STATUSES.includes(c.status) || !integer(c.passLimit, 1, PERSISTENCE_MAX_PASSES) || !integer(c.pass, 0, c.passLimit)
    || !integer(c.startedAt, 0, Number.MAX_SAFE_INTEGER) || !integer(c.updatedAt, c.startedAt, Number.MAX_SAFE_INTEGER)
    || !integer(c.deadlineAt, c.startedAt + 5000, c.startedAt + PERSISTENCE_MAX_DURATION_MS)
    || !integer(c.tokenLimit, 1000, PERSISTENCE_MAX_TOKENS) || !integer(c.tokensSpent, 0, c.tokenLimit)
    || !boundedText(c.lastAnswer, 20_000) || (c.finalAnswer !== undefined && !boundedText(c.finalAnswer, 20_000))
    || (c.status === 'completed' && c.finalAnswer === undefined)
    || (c.lastFinding !== undefined && !boundedText(c.lastFinding, 1000))
    || (c.goal !== undefined && !boundedText(c.goal, 2000)) || !textList(c.facts) || !textList(c.boundaries)
    || !Array.isArray(c.plan) || c.plan.length > 40 || !c.plan.every(item => item && boundedText(item.text, 1000) && boundedText(item.status, 80))
    || !Array.isArray(c.actions) || c.actions.length > MAX_ACTIONS || !c.actions.every(action => action && validId(action.id)
      && ['reserved', 'completed', 'uncertain'].includes(action.status) && integer(action.reservedAt, c.startedAt, c.updatedAt)
      && (action.status !== 'completed' || action.completedAt !== undefined)
      && (action.completedAt === undefined || integer(action.completedAt, action.reservedAt, c.updatedAt))
      && (action.summary === undefined || boundedText(action.summary, 500)))) return false
  if (new Set(c.actions.map(action => action.id)).size !== c.actions.length) return false
  return Buffer.byteLength(JSON.stringify(c), 'utf8') <= PERSISTENCE_MAX_CHECKPOINT_BYTES
}

/** Isolation by chat and generation keeps retired workers from overwriting a new task. */
export class FilePersistenceCheckpointStore implements PersistenceCheckpointStore {
  constructor(private readonly root: string, private readonly generation: string) {}
  private path(chatId: string): string { return join(this.root, digest(chatId), `${digest(this.generation)}.json`) }
  private write(target: string, value: PersistenceCheckpoint, exclusive: boolean): void {
    const payload = JSON.stringify(value)
    if (Buffer.byteLength(payload) > PERSISTENCE_MAX_CHECKPOINT_BYTES) throw new Error('Checkpoint превышает лимит размера.')
    mkdirSync(dirname(target), { recursive: true })
    const temporary = `${target}.${randomUUID()}.tmp`
    const fd = openSync(temporary, 'wx', 0o600)
    try {
      try { writeFileSync(fd, payload, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
      if (exclusive) linkSync(temporary, target)
      else { renameSync(temporary, target); return }
    } catch (error) {
      try { unlinkSync(temporary) } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Не удалось записать checkpoint и удалить временный файл.')
      }
      throw error
    }
    unlinkSync(temporary)
  }
  async create(checkpoint: PersistenceCheckpoint): Promise<void> {
    this.assertIdentity(checkpoint)
    this.write(this.path(checkpoint.chatId), checkpoint, true)
  }
  private assertIdentity(checkpoint: PersistenceCheckpoint): void {
    if (!validPersistenceCheckpoint(checkpoint) || checkpoint.taskGeneration !== this.generation) {
      throw new Error('Недопустимый checkpoint или поколение задачи.')
    }
  }
  async save(checkpoint: PersistenceCheckpoint): Promise<void> {
    this.assertIdentity(checkpoint)
    const current = this.read(checkpoint.chatId)
    if (!current || current.id !== checkpoint.id || current.taskFingerprint !== checkpoint.taskFingerprint) {
      throw new Error('Устаревший checkpoint: запись заблокирована.')
    }
    this.write(this.path(checkpoint.chatId), checkpoint, false)
  }
  private read(chatId: string): PersistenceCheckpoint | null {
    let fd: number
    try { fd = openSync(this.path(chatId), 'r') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const buffer = Buffer.alloc(PERSISTENCE_MAX_CHECKPOINT_BYTES + 1)
    let size = 0
    try {
      while (size < buffer.length) {
        const read = readSync(fd, buffer, size, buffer.length - size, null)
        if (!read) break
        size += read
      }
    } finally { closeSync(fd) }
    if (size === buffer.length) throw new Error('Checkpoint превышает лимит размера.')
    let value: unknown
    try { value = JSON.parse(buffer.toString('utf8', 0, size)) } catch (error) {
      throw new Error('Повреждённый checkpoint: требуется ручная сверка.', { cause: error })
    }
    // Clamp only legacy data read from disk. New writes and in-memory checkpoints
    // must pass the current validator; never rewrite or extend the original file.
    if (value && typeof value === 'object') {
      const saved = value as Partial<PersistenceCheckpoint>
      if (saved.version === 1 && integer(saved.startedAt, 0, Number.MAX_SAFE_INTEGER)
        && integer(saved.deadlineAt, saved.startedAt + PERSISTENCE_MAX_DURATION_MS + 1, saved.startedAt + LEGACY_V1_MAX_DURATION_MS)) {
        saved.deadlineAt = saved.startedAt + PERSISTENCE_MAX_DURATION_MS
      }
    }
    if (!validPersistenceCheckpoint(value) || value.chatId !== chatId || value.taskGeneration !== this.generation) {
      throw new Error('Некорректный checkpoint: требуется ручная сверка.')
    }
    return value
  }
  async load(chatId: string): Promise<PersistenceCheckpoint | null> { return this.read(chatId) }
  resumeClaimed(chatId: string): boolean { return existsSync(`${this.path(chatId)}.resume`) }
  claimResume(checkpoint: PersistenceCheckpoint): boolean {
    this.assertIdentity(checkpoint)
    const current = this.read(checkpoint.chatId)
    if (!current || current.taskRevised || current.id !== checkpoint.id || current.updatedAt !== checkpoint.updatedAt
      || current.taskFingerprint !== checkpoint.taskFingerprint) return false
    return this.claim(`${this.path(checkpoint.chatId)}.resume`, checkpoint.id)
  }
  async claimAction(checkpoint: PersistenceCheckpoint, actionId: string): Promise<boolean> {
    this.assertIdentity(checkpoint)
    const folder = `${this.path(checkpoint.chatId)}.actions`
    mkdirSync(folder, { recursive: true })
    return this.claim(join(folder, digest(actionId)), checkpoint.id)
  }
  private claim(target: string, checkpointId: string): boolean {
    let fd: number
    try { fd = openSync(target, 'wx', 0o600) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
    try { writeFileSync(fd, checkpointId, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    return true
  }
}

/** Recovery never re-enters the original tool loop. It needs a finished draft. */
export function persistenceResumeIssue(c: PersistenceCheckpoint, settings: Partial<PersistenceSettings> | undefined, now = Date.now()): string | null {
  const limits = normalizePersistenceSettings(settings)
  if (!limits.enabled) return 'Persistence Mode выключен.'
  if (c.status === 'blocked' || c.actions.some(action => action.status !== 'completed')) return 'Исход действия требует ручной сверки.'
  if (c.status === 'approval_required') return 'Старое подтверждение не переносится. Сверьте состояние вручную.'
  if (!['ready', 'running', 'cancelled'].includes(c.status)) return 'Запуск уже завершён.'
  if (c.taskRevised) return 'Задача была уточнена. Возобновление по исходному сообщению недоступно.'
  if (c.startedAt > now || now >= Math.min(c.deadlineAt, c.startedAt + limits.maxDurationMs)
    || c.tokensSpent >= Math.min(c.tokenLimit, limits.maxTokens)) return 'Лимит времени или токенов исчерпан.'
  if (!c.lastAnswer.trim() || c.pass < 1) return 'Нет сохранённого черновика для проверки.'
  return null
}

/** Stop waiting even if a provider ignores the signal; its late result is never consumed. */
export async function untilPersistenceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  let onAbort: () => void = () => undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })])
  } finally { signal.removeEventListener('abort', onAbort) }
}

const cleanList = (values: unknown): string[] => Array.isArray(values)
  ? values.filter((item): item is string => typeof item === 'string' && !!item.trim()).slice(-40).map(item => item.slice(0, 1000)) : []
const copy = (c: PersistenceCheckpoint): PersistenceCheckpoint => structuredClone(c)

export class PersistenceSession {
  readonly settings: PersistenceSettings
  readonly checkpoint: PersistenceCheckpoint
  private readonly controller = new AbortController()
  private verification: AbortController | undefined
  private pendingTask: string | undefined
  private deadlineExpired = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopReason: string | undefined
  private running: Promise<PersistenceRunResult> | null = null
  private mutations: Promise<unknown> = Promise.resolve()
  private storageError: unknown
  private constructor(settings: Partial<PersistenceSettings> | null | undefined, checkpoint: PersistenceCheckpoint,
    private readonly store: PersistenceCheckpointStore, private readonly now: () => number) {
    this.settings = normalizePersistenceSettings(settings)
    this.checkpoint = checkpoint
  }
  static async start(input: {
    settings?: Partial<PersistenceSettings> | null; chatId: string; task: string; taskGeneration: string; taskFingerprint: string; workdir?: string
    facts?: string[]; plan?: Array<{ text: string; status: string }>; boundaries?: string[]; goal?: string
    store: PersistenceCheckpointStore; now?: () => number; responseStartedAt?: number
  }): Promise<PersistenceSession> {
    const now = input.now ?? Date.now
    const settings = normalizePersistenceSettings(input.settings)
    const currentTime = now()
    const startedAt = input.responseStartedAt ?? currentTime
    if (!integer(startedAt, 0, currentTime)) throw new Error('Invalid persistence start time.')
    const checkpoint: PersistenceCheckpoint = {
      version: 1, id: randomUUID(), chatId: input.chatId, taskGeneration: input.taskGeneration,
      taskFingerprint: input.taskFingerprint, task: input.task.slice(0, 4000),
      ...(input.workdir ? { workdir: input.workdir } : {}), facts: cleanList(input.facts), boundaries: cleanList(input.boundaries),
      plan: (input.plan ?? []).slice(-40).map(item => ({ text: item.text.slice(0, 1000), status: item.status.slice(0, 80) })),
      ...(input.goal ? { goal: input.goal.slice(0, 2000) } : {}), status: 'ready', pass: 0, passLimit: settings.maxPasses, startedAt,
      deadlineAt: startedAt + settings.maxDurationMs, tokenLimit: settings.maxTokens, tokensSpent: 0, lastAnswer: '', actions: [], updatedAt: startedAt,
    }
    if (!validPersistenceCheckpoint(checkpoint)) throw new Error('Invalid persistence identity or limits.')
    const session = new PersistenceSession(settings, checkpoint, input.store, now)
    if (input.store.create) await input.store.create(copy(checkpoint))
    else await session.persist()
    return session
  }
  static async restore(input: {
    settings?: Partial<PersistenceSettings> | null; chatId: string; taskGeneration?: string; taskFingerprint?: string
    store: PersistenceCheckpointStore; now?: () => number
  }): Promise<PersistenceSession | null> {
    // No chat-only restore, truncated identity, or guessed generation.
    if (!validId(input.taskGeneration) || !validFingerprint(input.taskFingerprint)) return null
    const saved = await input.store.load(input.chatId)
    if (!validPersistenceCheckpoint(saved) || saved.taskRevised || saved.chatId !== input.chatId
      || saved.taskGeneration !== input.taskGeneration || saved.taskFingerprint !== input.taskFingerprint) return null
    const now = input.now ?? Date.now
    if (saved.startedAt > now()) return null
    const checkpoint = copy(saved)
    const settings = normalizePersistenceSettings(input.settings)
    checkpoint.tokenLimit = Math.min(checkpoint.tokenLimit, settings.maxTokens)
    // Tightened settings do not forgive previously spent tokens.
    if (checkpoint.tokensSpent > checkpoint.tokenLimit) return null
    checkpoint.deadlineAt = Math.min(checkpoint.deadlineAt, checkpoint.startedAt + settings.maxDurationMs)
    for (const action of checkpoint.actions) if (action.status === 'reserved') action.status = 'uncertain'
    if (checkpoint.actions.some(action => action.status === 'uncertain')) checkpoint.status = 'blocked'
    else if (checkpoint.status === 'running' || checkpoint.status === 'cancelled') checkpoint.status = 'ready'
    return new PersistenceSession(settings, checkpoint, input.store, now)
  }
  get signal(): AbortSignal { return this.controller.signal }
  private async mutate<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.mutations.then(async () => {
      if (this.storageError) throw this.storageError
      try { return await work() } catch (error) { this.storageError = error; this.controller.abort(); throw error }
    })
    // The caller receives the error; keep the serialization tail observed.
    this.mutations = operation.then(() => undefined, () => undefined)
    return operation
  }
  private async saveNow(): Promise<void> {
    // A checkpoint written after a steer must not recover under the original criterion,
    // even if Stop or an uncertain action prevents admission of the revised pass.
    if (this.pendingTask !== undefined) this.checkpoint.taskRevised = true
    this.checkpoint.updatedAt = Math.max(this.checkpoint.updatedAt, this.now())
    await this.store.save(copy(this.checkpoint))
  }
  private persist(): Promise<void> { return this.mutate(() => this.saveNow()) }
  private acceptsWrites(): boolean {
    return !this.signal.aborted && this.now() < this.checkpoint.deadlineAt
      && (this.checkpoint.status === 'running' || this.checkpoint.status === 'ready')
  }
  async reserveTokens(tokens: number, current = () => true): Promise<boolean> {
    if (!integer(tokens, 1, PERSISTENCE_MAX_TOKENS)) return false
    return this.mutate(async () => {
      if (!current() || !this.acceptsWrites() || this.checkpoint.tokensSpent + tokens > this.checkpoint.tokenLimit) return false
      this.checkpoint.tokensSpent += tokens
      await this.saveNow()
      return current() && this.acceptsWrites()
    })
  }
  private async reserveRequest(tokens: number, current: () => boolean): ReturnType<ReservePersistenceRequest> {
    if (!await this.reserveTokens(tokens, current)) return null
    let settled = false
    return async actual => {
      if (settled) return false
      settled = true
      return this.mutate(async () => {
        if (!current() || !this.acceptsWrites()) return false
        if (!integer(actual, 1, Number.MAX_SAFE_INTEGER)) return true // Keep reservation without usage.
        const after = this.checkpoint.tokensSpent - tokens + actual
        this.checkpoint.tokensSpent = Math.min(this.checkpoint.tokenLimit, after)
        await this.saveNow()
        return after <= this.checkpoint.tokenLimit && current() && this.acceptsWrites()
      })
    }
  }
  async reserveAction(id: string, current = () => true): Promise<boolean> {
    if (!validId(id)) return false
    return this.mutate(async () => {
      if (!current() || !this.acceptsWrites() || this.checkpoint.actions.length >= MAX_ACTIONS
        || this.checkpoint.actions.some(action => action.id === id)) return false
      if (this.store.claimAction && !await this.store.claimAction(copy(this.checkpoint), id)) return false
      this.checkpoint.actions.push({ id, status: 'reserved', reservedAt: this.now() })
      await this.saveNow()
      return current() && this.acceptsWrites()
    })
  }
  async completeAction(id: string, summary = '', current = () => true): Promise<boolean> {
    return this.mutate(async () => {
      if (!current() || !this.acceptsWrites()) return false
      const action = this.checkpoint.actions.find(item => item.id === id && item.status === 'reserved')
      if (!action) return false
      action.status = 'completed'; action.completedAt = this.now(); action.summary = summary.slice(0, 500)
      await this.saveNow()
      return true
    })
  }
  /**
   * Stage the latest effective task (redacted by the caller) for the next safe pass.
   * True means queued, not yet checkpointed. The executing pass keeps its signal so
   * it can finish and record any actions it has already reserved.
   */
  beginRevision(sanitizedTask: string): boolean {
    const task = sanitizedTask.trim().slice(0, 4000)
    if (!task || !this.acceptsWrites()) return false
    this.pendingTask = task
    this.interruptVerification()
    return true
  }
  /** Abort only an active, uncommitted verification. Use beginRevision to also update its criterion. */
  interruptVerification(): boolean {
    const verification = this.verification
    if (!verification || verification.signal.aborted || this.signal.aborted) return false
    verification.abort()
    return true
  }
  stop(reason?: string): void {
    this.stopReason ??= reason
    this.controller.abort()
  }
  async cancel(): Promise<void> {
    this.stop()
    // If a pass/verifier is already running, its abort path owns the terminal
    // checkpoint write. Waiting for it avoids persisting cancelled and then
    // overwriting it with the late provider result.
    if (this.running) { await this.running; return }
    await this.mutations
    if (this.checkpoint.status === 'ready' || this.checkpoint.status === 'running') {
      const uncertainAction = this.checkpoint.actions.some(action => action.status !== 'completed')
      await this.finish(uncertainAction ? 'blocked' : 'cancelled', uncertainAction
        ? 'Исход действия неизвестен после остановки. Нужна ручная сверка.'
        : 'Ожидание отменено.')
    }
  }
  run(input: {
    executePass: (context: PersistencePassContext) => Promise<PersistenceAttempt>
    verify: (checkpoint: Readonly<PersistenceCheckpoint>, attempt: PersistenceAttempt, signal: AbortSignal,
      reserveRequest: ReservePersistenceRequest) => Promise<PersistenceVerdict>
    onStatus?: (checkpoint: Readonly<PersistenceCheckpoint>) => void
    /** Query the caller's queue; executePass consumes pending steers, not the verifier. */
    hasPendingSteers?: () => boolean
    claimResume?: (checkpoint: Readonly<PersistenceCheckpoint>) => boolean
    /** Verify the saved draft without replay; only a live steer may supersede it with a new pass. */
    verifySavedDraft?: boolean
  }): Promise<PersistenceRunResult> {
    if (this.running) return Promise.reject(new Error('Persistence Mode run is already active'))
    this.running = this.runLoop(input).finally(() => { this.running = null })
    return this.running
  }
  private async runLoop(input: Parameters<PersistenceSession['run']>[0]): Promise<PersistenceRunResult> {
    const notify = () => input.onStatus?.(copy(this.checkpoint))
    const stopAbort = () => this.mutate(() => {
      if (this.checkpoint.actions.some(action => action.status !== 'completed')) {
        return this.finishNow('blocked', 'Исход действия неизвестен после остановки. Нужна ручная сверка.')
      }
      return this.finishNow(this.stopReason ? 'blocked' : this.deadlineExpired ? 'exhausted' : 'cancelled',
        this.stopReason ?? (this.deadlineExpired ? 'Истёк лимит времени Persistence Mode.' : 'Ожидание отменено пользователем.'))
    })
    try {
      if (!this.settings.enabled) return this.finish('blocked', 'Persistence Mode выключен.')
      if (['completed', 'cancelled', 'failed', 'exhausted', 'blocked'].includes(this.checkpoint.status)) return this.result('Checkpoint уже завершён или заблокирован.')
      if (this.checkpoint.actions.some(action => action.status !== 'completed')) return this.finish('blocked', 'Исход внешней операции неизвестен; требуется ручная сверка, повтор запрещён.')
      const remaining = this.checkpoint.deadlineAt - this.now()
      if (remaining <= 0) return this.finish('exhausted', 'Истёк лимит времени Persistence Mode.')
      this.timer = setTimeout(() => { this.deadlineExpired = true; this.controller.abort() }, remaining)
      let savedDraft = input.verifySavedDraft === true
      if (savedDraft && (!input.claimResume || !input.claimResume(copy(this.checkpoint)))) {
        return this.result('Checkpoint устарел или возобновление уже использовано.')
      }
      while (true) {
        const admission = await this.admitIteration(savedDraft)
        if (admission === 'stopped') return stopAbort()
        if ('status' in admission) return admission
        savedDraft = admission.savedDraft
        let attempt: PersistenceAttempt
        if (admission.savedDraft) {
          attempt = admission.attempt
        } else {
          const { pass, beforePass } = admission
          notify()
          if (this.signal.aborted) return stopAbort()
          let current = true
          try {
            attempt = await untilPersistenceAbort(input.executePass({ checkpoint: copy(this.checkpoint), pass,
              remainingTokens: this.checkpoint.tokenLimit - beforePass, previousFinding: this.checkpoint.lastFinding,
              signal: this.signal, reserveTokens: tokens => this.reserveTokens(tokens, () => current),
              reserveRequest: tokens => this.reserveRequest(tokens, () => current),
              reserveAction: id => this.reserveAction(id, () => current),
              completeAction: (id, summary) => this.completeAction(id, summary, () => current) }), this.signal)
          } catch (error) {
            if (this.signal.aborted) return stopAbort()
            return this.finish('failed', error instanceof Error ? error.message.slice(0, 500) : 'Ошибка прохода Persistence Mode.')
          } finally { current = false }
          if (this.signal.aborted) return stopAbort()
          const reserved = this.checkpoint.tokensSpent - beforePass
          const actual = Number.isFinite(attempt.tokensUsed) ? Math.max(0, Math.floor(attempt.tokensUsed)) : this.checkpoint.tokenLimit
          if (actual > reserved) this.checkpoint.tokensSpent = Math.min(this.checkpoint.tokenLimit, beforePass + actual)
          if (attempt.answer.trim()) this.checkpoint.lastAnswer = attempt.answer.slice(0, 20_000)
          if (attempt.facts) this.checkpoint.facts = cleanList([...this.checkpoint.facts, ...attempt.facts])
          if (attempt.plan) this.checkpoint.plan = attempt.plan.slice(-40).map(item => ({ text: item.text.slice(0, 1000), status: item.status.slice(0, 80) }))
          if (attempt.boundaries) this.checkpoint.boundaries = cleanList([...this.checkpoint.boundaries, ...attempt.boundaries])
          await this.persist(); notify()
          if (this.signal.aborted) return stopAbort()
          if (attempt.error) return this.finish('failed', attempt.error.slice(0, 500))
          if (attempt.blocked) return this.finish('blocked', attempt.blocked.slice(0, 500))
          if (attempt.exhausted || this.checkpoint.tokensSpent >= this.checkpoint.tokenLimit) return this.finish('exhausted', attempt.exhausted ?? 'Исчерпан бюджет Persistence Mode.')
          if (attempt.needsApproval) return this.finish('approval_required', 'Действие не подтверждено. Автоматического повтора не будет.')
          if (this.checkpoint.actions.some(action => action.status !== 'completed')) return this.finish('blocked', 'Результат действия не зафиксирован; требуется сверка.')
        }
        const decision = await this.verifyAttempt(input, attempt, savedDraft)
        if (decision === 'stopped') return stopAbort()
        if (decision === 'revised') savedDraft = false
        else if (decision !== 'next') return decision
        notify()
      }
    } finally {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
  private admitIteration(savedDraft: boolean) {
    return this.mutate(async () => {
      if (this.signal.aborted) return 'stopped' as const
      // Admission runs behind pending action writes. Never start a revised pass
      // (or verify a draft) on top of an unfinished external action.
      if (this.checkpoint.actions.some(action => action.status !== 'completed')) {
        return this.finishNow('blocked', 'Результат действия не зафиксирован; требуется сверка.')
      }
      if (this.now() >= this.checkpoint.deadlineAt) return this.finishNow('exhausted', 'Истёк лимит времени Persistence Mode.')
      if (this.checkpoint.tokensSpent >= this.checkpoint.tokenLimit) return this.finishNow('exhausted', 'Исчерпан бюджет Persistence Mode.')
      if (savedDraft && this.pendingTask === undefined) {
        if (!this.checkpoint.lastAnswer.trim()) return this.finishNow('blocked', 'Нет сохранённого черновика.')
        return { savedDraft: true as const, attempt: { answer: this.checkpoint.lastAnswer, tokensUsed: 0 } }
      }
      if (this.checkpoint.pass >= Math.min(this.checkpoint.passLimit, this.settings.maxPasses)) {
        return this.finishNow('exhausted', 'Достигнут предел проходов Persistence Mode.')
      }
      if (this.pendingTask !== undefined) {
        this.checkpoint.task = this.pendingTask
        this.checkpoint.taskRevised = true
        this.pendingTask = undefined
        delete this.checkpoint.lastFinding
      }
      // Persist the effective task and admission before running tools.
      const pass = ++this.checkpoint.pass
      const beforePass = this.checkpoint.tokensSpent
      this.checkpoint.status = 'running'
      await this.saveNow()
      return { savedDraft: false as const, pass, beforePass }
    })
  }
  private async verifyAttempt(input: Parameters<PersistenceSession['run']>[0], attempt: PersistenceAttempt, savedDraft: boolean):
    Promise<PersistenceRunResult | 'stopped' | 'revised' | 'next'> {
    const verification = new AbortController()
    const signal = AbortSignal.any([this.signal, verification.signal])
    this.verification = verification
    const needsRevision = () => this.pendingTask !== undefined || verification.signal.aborted || input.hasPendingSteers?.() === true
    const beforeVerify = this.checkpoint.tokensSpent
    try {
      let verdict: PersistenceVerdict | undefined
      if (!needsRevision()) {
        let current = true
        try {
          signal.throwIfAborted()
          verdict = await untilPersistenceAbort(input.verify(copy(this.checkpoint), attempt, signal,
            tokens => this.reserveRequest(tokens, () => current && !signal.aborted)), signal)
        } catch (error) {
          verdict = { status: 'error', detail: error instanceof Error ? error.message.slice(0, 500) : 'Не удалось проверить результат.' }
        } finally { current = false }
      }
      return await this.mutate(async () => {
        // Check under the write lock as well: a provider can resolve just before a steer.
        const revised = needsRevision()
        this.verification = undefined
        if (revised) this.checkpoint.taskRevised = true
        if (this.signal.aborted) return 'stopped' as const
        if (this.checkpoint.actions.some(action => action.status !== 'completed')) {
          return this.finishNow('blocked', 'Результат действия не зафиксирован; требуется сверка.')
        }
        if (this.now() >= this.checkpoint.deadlineAt) return this.finishNow('exhausted', 'Истёк лимит времени Persistence Mode.')
        if (revised) {
          // Keep the draft as context and all prior charges/actions. It cannot be finalized
          // or recovered as the original task after a steer has superseded verification.
          delete this.checkpoint.lastFinding
          this.checkpoint.status = 'ready'
          await this.saveNow()
          return 'revised' as const
        }
        if (!verdict) return this.finishNow('failed', 'Проверяющий не вернул вердикт.')
        const verifyActual = Number.isFinite(verdict.tokensUsed) ? Math.max(0, Math.floor(verdict.tokensUsed ?? 0)) : 0
        if (verifyActual > this.checkpoint.tokensSpent - beforeVerify) this.checkpoint.tokensSpent = Math.min(this.checkpoint.tokenLimit, beforeVerify + verifyActual)
        if (verdict.status === 'met') return this.finishNow('completed', verdict.detail, (verdict.finalAnswer ?? attempt.answer).slice(0, 20_000))
        if (verdict.status === 'exhausted') return this.finishNow('exhausted', verdict.detail)
        if (verdict.status === 'error') return this.finishNow('failed', verdict.detail)
        this.checkpoint.lastFinding = verdict.detail.slice(0, 1000)
        if (savedDraft) return this.finishNow('blocked', 'Сохранённый результат не подтверждён. Действия не повторялись.')
        this.checkpoint.status = 'ready'
        await this.saveNow()
        return 'next' as const
      })
    } finally { this.verification = undefined }
  }
  isGoalMet(verdict: PersistenceVerdict): boolean { return !!this.checkpoint.goal && verdict.status === 'met' }
  private finish(status: PersistenceStatus, detail: string, finalAnswer?: string): Promise<PersistenceRunResult> {
    return this.mutate(() => this.finishNow(status, detail, finalAnswer))
  }
  /** Called only inside the serialized checkpoint mutation. */
  private async finishNow(status: PersistenceStatus, detail: string, finalAnswer?: string): Promise<PersistenceRunResult> {
    this.checkpoint.status = status
    if (finalAnswer !== undefined) this.checkpoint.finalAnswer = finalAnswer
    await this.saveNow()
    return this.result(detail)
  }
  private result(detail: string): PersistenceRunResult {
    return { status: this.checkpoint.status, checkpoint: copy(this.checkpoint), detail,
      ...(this.checkpoint.finalAnswer === undefined ? {} : { finalAnswer: this.checkpoint.finalAnswer }) }
  }
}
