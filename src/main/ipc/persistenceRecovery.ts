import { join, resolve } from 'path'
import { getChatGoal, getChatModes, getChatWorkdirContext, getDB, getMessagesPage } from '../../core/db'
import { FilePersistenceCheckpointStore, normalizePersistenceSettings, persistenceResumeIssue, persistenceTaskFingerprint } from '../../core/agent/persistenceMode'
import type { PersistenceCheckpointStatus, PersistenceModeSettings } from '../../shared/assistants'
import type { Message } from '../../shared/types'
import { activeRunMeta, activeRuns, chatQueues, compactRuns } from './chatShared'

const persistenceRecoveryReservations = new Set<string>()

export function persistenceChatBusy(chatId: string, includeRecoveryReservation = true): boolean {
  return (includeRecoveryReservation && persistenceRecoveryReservations.has(chatId))
    || activeRuns.has(chatId) || activeRunMeta.has(chatId) || compactRuns.has(chatId) || !!chatQueues.get(chatId)?.length
}

export function reservePersistenceRecovery(chatId: string): boolean {
  if (persistenceRecoveryReservations.has(chatId)) return false
  persistenceRecoveryReservations.add(chatId)
  return true
}

export function releasePersistenceRecovery(chatId: string): void {
  persistenceRecoveryReservations.delete(chatId)
}

function latestUserMessage(chatId: string): Message | undefined {
  const messages = getMessagesPage(chatId, 12).messages
  let latest: Message | undefined
  let latestIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') {
      if (message.chatId !== chatId || message.hiddenFromContext || message.attachments?.length
        || message.replyTo?.length || message.slashCommand) return undefined
      latest = message
      latestIndex = index
      break
    }
  }
  if (!latest) return undefined
  // A hold-Enter steer changes the in-flight task without creating another user row.
  // Its content is not part of the durable task fingerprint, so never resume that task.
  if (messages.slice(latestIndex + 1).some(message => message.role === 'assistant'
    && Array.isArray(message.toolSteps) && message.toolSteps.some(step => step?.type === 'steer'))) return undefined
  return latest
}

function recoveryModeIssue(chatId: string, workdir: string | undefined): string | null {
  const chat = getDB().prepare('SELECT mode, is_incognito FROM chats WHERE id = ?').get(chatId) as
    { mode: string; is_incognito: number } | undefined
  const modes = getChatModes(chatId)
  const goal = getChatGoal(chatId)
  if (!chat || chat.is_incognito || chat.mode !== 'code' || modes.askMode || modes.planningMode
    || modes.imageMode || goal?.status === 'running' || goal?.status === 'paused') {
    return 'Возобновление доступно только в обычном режиме агента.'
  }
  const currentWorkdir = getChatWorkdirContext(chatId).workdir
  const normalizeWorkdir = (value: string | undefined): string | undefined => {
    if (!value) return undefined
    try { return resolve(value).toLowerCase().replace(/[\\/]+$/, '') } catch { return value.toLowerCase().replace(/[\\/]+$/, '') }
  }
  return normalizeWorkdir(currentWorkdir) === normalizeWorkdir(workdir) ? null
    : 'Рабочая папка изменилась. Проверьте состояние вручную.'
}

export async function assertPersistenceTaskCurrent(
  userData: string, task: Message, request: { checkpointId: string; taskGeneration: string }, settings?: PersistenceModeSettings,
): Promise<void> {
  if (task.id !== request.taskGeneration) throw new Error('Исходная задача изменилась. Действия не повторялись.')
  const storage = new FilePersistenceCheckpointStore(join(userData, 'persistence-checkpoints'), request.taskGeneration)
  const checkpoint = await storage.load(task.chatId)
  const current = latestUserMessage(task.chatId)
  if (current?.id !== task.id || current.content !== task.content) {
    throw new Error('Исходная задача изменилась. Действия не повторялись.')
  }
  if (!checkpoint || checkpoint.id !== request.checkpointId
    || persistenceTaskFingerprint(current.content) !== checkpoint.taskFingerprint) {
    throw new Error('Checkpoint устарел или больше не соответствует исходной задаче.')
  }
  const issue = recoveryModeIssue(task.chatId, checkpoint.workdir)
  if (issue) throw new Error(issue)
  if (storage.resumeClaimed(task.chatId) || persistenceResumeIssue(checkpoint, settings)) {
    throw new Error('Checkpoint устарел, использован или больше недоступен.')
  }
}

/** The renderer cannot supply task content or choose an old generation. */
export async function getPersistenceRecovery(
  userData: string, chatId: string, settings?: PersistenceModeSettings, ignoreRecoveryReservation = false,
) {
  const latest = latestUserMessage(chatId)
  if (!latest) return null
  const storage = new FilePersistenceCheckpointStore(join(userData, 'persistence-checkpoints'), latest.id)
  const checkpoint = await storage.load(chatId)
  // Recheck after the read: a new task or an edited message invalidates the candidate.
  const current = latestUserMessage(chatId)
  if (!checkpoint || !current || current.id !== checkpoint.taskGeneration
    || persistenceTaskFingerprint(current.content) !== checkpoint.taskFingerprint) return null
  const reason = persistenceChatBusy(chatId, !ignoreRecoveryReservation) ? 'В чате уже идёт работа.'
    : recoveryModeIssue(chatId, checkpoint.workdir) ?? (storage.resumeClaimed(chatId)
      ? 'Попытка возобновления уже использована.' : persistenceResumeIssue(checkpoint, settings))
  const limits = normalizePersistenceSettings(settings)
  const info: PersistenceCheckpointStatus = {
    status: checkpoint.status, pass: checkpoint.pass,
    passLimit: Math.min(checkpoint.passLimit, limits.maxPasses),
    deadlineAt: Math.min(checkpoint.deadlineAt, checkpoint.startedAt + limits.maxDurationMs),
    reason, resume: reason ? null : { checkpointId: checkpoint.id, taskGeneration: checkpoint.taskGeneration },
  }
  return { userMessage: current, info }
}
