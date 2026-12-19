export interface WorkerToolProgress {
  toolName: string
  stage: string
  detail?: string
  sessionId?: string
  filesProcessed?: number
  filesTotal?: number
  filesFound?: Array<{ path: string; score: number; why: string }>
}

const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  ? value : undefined

/** Worker payloads cross a runtime boundary. Ignore malformed counters and file rows. */
export function readWorkerToolProgress(msg: Record<string, unknown>): WorkerToolProgress | null {
  if (typeof msg.toolName !== 'string' || !msg.toolName || typeof msg.stage !== 'string' || !msg.stage) return null
  const filesFound = Array.isArray(msg.filesFound) ? msg.filesFound.filter(
    (row): row is { path: string; score: number; why: string } => !!row && typeof row === 'object'
      && typeof row.path === 'string' && typeof row.score === 'number' && Number.isFinite(row.score)
      && typeof row.why === 'string',
  ) : undefined
  return {
    toolName: msg.toolName,
    stage: msg.stage,
    detail: typeof msg.detail === 'string' ? msg.detail : undefined,
    sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
    filesProcessed: count(msg.filesProcessed),
    filesTotal: count(msg.filesTotal),
    filesFound,
  }
}
