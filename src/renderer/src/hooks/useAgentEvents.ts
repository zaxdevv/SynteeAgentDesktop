import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { PersistenceCheckpointStatus } from '../../../shared/assistants'
import { getBuf, liveSet, isAuxWindow } from './chatRunRuntime'

export interface PersistenceCheckpointSnapshot {
  value: PersistenceCheckpointStatus | null
  enabled: boolean
  unavailable: boolean
}

type PersistenceEntry = {
  value: PersistenceCheckpointSnapshot
  listeners: Set<() => void>
  timer?: ReturnType<typeof setInterval>
  pending: boolean
  refresh?: () => void
  removeEvents?: Array<() => void>
}
const persistenceEntries = new Map<string, PersistenceEntry>()

function readPersistenceEntry(chatId: string): PersistenceEntry {
  let entry = persistenceEntries.get(chatId)
  if (!entry) {
    entry = { value: { value: null, enabled: false, unavailable: false }, listeners: new Set(), pending: false }
    persistenceEntries.set(chatId, entry)
  }
  return entry
}

function publishPersistence(entry: PersistenceEntry, snapshot: PersistenceCheckpointSnapshot) {
  const previous = entry.value
  const a = previous.value
  const b = snapshot.value
  const sameCheckpoint = a === b || (!!a && !!b
    && a.status === b.status && a.pass === b.pass && a.passLimit === b.passLimit
    && a.deadlineAt === b.deadlineAt && a.reason === b.reason
    && a.resume?.checkpointId === b.resume?.checkpointId
    && a.resume?.taskGeneration === b.resume?.taskGeneration)
  if (sameCheckpoint && previous.enabled === snapshot.enabled && previous.unavailable === snapshot.unavailable) return
  entry.value = snapshot
  entry.listeners.forEach(listener => listener())
}

/** Shares polling across the message and input strip; draft text never crosses IPC. */
export function usePersistenceCheckpoint(chatId: string | null, enabled: boolean): PersistenceCheckpointSnapshot | null {
  const subscribe = useCallback((listener: () => void) => {
    if (!chatId || !enabled || isAuxWindow()) return () => undefined
    const entry = readPersistenceEntry(chatId)
    entry.listeners.add(listener)
    if (!entry.refresh) {
      entry.refresh = async () => {
        if (entry.pending) return
        entry.pending = true
        try {
          const settings = await window.syntee.assistants.getSettings()
          const enabled = settings.enabled && settings.persistenceMode?.enabled === true
          if (!enabled) {
            publishPersistence(entry, { value: null, enabled: false, unavailable: false })
            return
          }
          const value = await window.syntee.assistants.getPersistenceCheckpoint(chatId)
          publishPersistence(entry, { value, enabled: true, unavailable: false })
        } catch {
          publishPersistence(entry, { value: null, enabled: true, unavailable: true })
        } finally {
          entry.pending = false
        }
      }
      entry.removeEvents = [
        window.syntee.on('chat:run:status', (event: { chatId: string }) => {
          if (event.chatId === chatId) void entry.refresh?.()
        }),
        window.syntee.on('agent:status', (event: { chatId: string }) => {
          if (event.chatId === chatId) void entry.refresh?.()
        }),
        window.syntee.on('chat:checkpoint:created', (event: { chatId: string }) => {
          if (event.chatId === chatId) void entry.refresh?.()
        }),
      ]
    }
    if (!entry.timer) {
      void entry.refresh()
      entry.timer = setInterval(() => { if (!document.hidden) void entry.refresh?.() }, 2500)
    }
    return () => {
      entry.listeners.delete(listener)
      if (entry.listeners.size === 0) {
        if (entry.timer) clearInterval(entry.timer)
        entry.timer = undefined
        entry.pending = false
        entry.removeEvents?.forEach(remove => remove())
        entry.removeEvents = undefined
        entry.refresh = undefined
        if (persistenceEntries.get(chatId) === entry) persistenceEntries.delete(chatId)
      }
    }
  }, [chatId, enabled])
  const snapshot = useCallback(() => chatId && enabled && !isAuxWindow()
    ? persistenceEntries.get(chatId)?.value ?? null : null, [chatId, enabled])
  const serverSnapshot = useCallback(() => null, [])
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot)
}

/**
 * События агента для live-панели: agent:todo (чек-лист плана),
 * agent:status (текущий статус), agent:retry (счётчик «повтор 3/5»).
 */
export function useAgentEvents() {
  useEffect(() => {
    if (isAuxWindow()) return

    // agent:todo — чек-лист плана
    const offTodo = window.syntee.on('agent:todo', (data: {
      items: Array<{ text: string; status: 'pending' | 'in_progress' | 'done' | 'skipped' }>
      msgId?: string; chatId?: string
    }) => {
      if (!data.chatId) return
      const buf = getBuf(data.chatId)
      if (buf.streamMsgId === 'streaming-pending' && data.msgId) {
        buf.streamMsgId = data.msgId
        liveSet(data.chatId, { msgId: data.msgId })
      }
      if (data.msgId && buf.streamMsgId && data.msgId !== buf.streamMsgId) return
      buf.todo = data.items
      liveSet(data.chatId, { todo: data.items })
    })

    // agent:status — текущий статус агента
    const offStatus = window.syntee.on('agent:status', (data: { msgId: string; chatId: string; text: string }) => {
      if (!data.chatId) return
      const buf = getBuf(data.chatId)
      buf.agentStatus = data.text
      liveSet(data.chatId, { agentStatus: data.text })
    })

    // agent:retry — структурированный ретрай для UI-счётчика «повтор 3/5».
    // Не затирается следующим onStatus (в отличие от agent_status) —
    // хранится отдельно в live-стейте как retry. Сбрасывается в null
    // при успехе (новый токен/шаг) в обработчиках CHAT_STREAM_TOKEN/step.
    const offRetry = window.syntee.on('agent:retry', (data: {
      msgId: string; chatId: string
      attempt: number; maxAttempts?: number; reason: string; waitSec?: number
    }) => {
      if (!data.chatId) return
      console.log('[chat-flow] agent:retry chatId=%s attempt=%d/%s reason=%s waitSec=%s',
        data.chatId, data.attempt, data.maxAttempts ?? '?', data.reason, data.waitSec ?? '?')
      const buf = getBuf(data.chatId)
      buf.retry = { attempt: data.attempt, maxAttempts: data.maxAttempts, reason: data.reason, waitSec: data.waitSec }
      // При rate_limit persist lastError как причину для индикатора
      if (data.reason === 'rate_limit') {
        buf.lastError = `Лимит запросов (повтор ${data.attempt}${data.maxAttempts ? `/${data.maxAttempts}` : ''})`
      } else {
        buf.lastError = `Ошибка сети (повтор ${data.attempt}${data.maxAttempts ? `/${data.maxAttempts}` : ''})`
      }
      liveSet(data.chatId, { retry: buf.retry, lastError: buf.lastError })
    })

    return () => {
      offTodo(); offStatus(); offRetry()
    }
  }, [])
}
