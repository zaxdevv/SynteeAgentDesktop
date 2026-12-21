/**
 * Отложенное удаление чата с отменой.
 *
 * Хук владеет только локальным состоянием списка чатов и существующим
 * chat.delete IPC. Список/store обновляются только после успешного IPC.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Chat } from '../../../shared/types'
import { useToast } from '../components/ui/Toast/Toast'

export const CHAT_DELETE_UNDO_MS = 5000

export type PendingDeleteStatus = 'pending' | 'checking' | 'committing' | 'error'

export interface PendingDeletionEntry {
  chat: Chat
  status: PendingDeleteStatus
  errorMessage?: string
}

export interface UsePendingChatDeleteOptions {
  /** Вызывается только после успешного удаления в main. */
  onDeleted: (chat: Chat) => void
  /** Быстрая проверка активного/ожидающего запуска. */
  isChatRunning?: (chatId: string) => boolean
  /** Стабильный идентификатор текущего запуска, если он есть. */
  getActiveRunToken?: (chatId: string) => string | number | null
  /** Проверка связанных веток. Ошибка должна остановить удаление. */
  getCascadeWarning?: (chat: Chat) => string | null | Promise<string | null>
  delayMs?: number
}

/**
 * Выбирает соседний чат после удаления активного чата.
 * Сначала берётся ближайший доступный неархивный чат, затем любой оставшийся.
 */
export function chooseChatAfterDeletion(
  chatsBeforeDeletion: Chat[],
  deletedChatId: string,
  currentChatId: string | null | undefined,
): string | null {
  if (currentChatId !== deletedChatId) return currentChatId ?? null

  const deletedIndex = chatsBeforeDeletion.findIndex(chat => chat.id === deletedChatId)
  const nearbyChats: Chat[] = []
  if (deletedIndex >= 0) {
    // The next row takes the deleted row's place. If it is archived, try the
    // previous row at the same distance before looking farther away.
    for (let distance = 1; distance < chatsBeforeDeletion.length; distance += 1) {
      const next = chatsBeforeDeletion[deletedIndex + distance]
      const previous = chatsBeforeDeletion[deletedIndex - distance]
      if (next) nearbyChats.push(next)
      if (previous) nearbyChats.push(previous)
    }
  } else {
    nearbyChats.push(...chatsBeforeDeletion)
  }

  return nearbyChats.find(chat => chat.id !== deletedChatId && !chat.isArchived)?.id
    ?? nearbyChats.find(chat => chat.id !== deletedChatId)?.id
    ?? null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function usePendingChatDelete({
  onDeleted,
  isChatRunning,
  getActiveRunToken,
  getCascadeWarning,
  delayMs = CHAT_DELETE_UNDO_MS,
}: UsePendingChatDeleteOptions) {
  const toast = useToast.getState()
  const [pending, setPending] = useState<Map<string, PendingDeletionEntry>>(new Map())
  const [checking, setChecking] = useState<Set<string>>(new Set())
  const pendingRef = useRef(pending)
  const checkingRef = useRef(checking)
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const operationsRef = useRef(new Map<string, number>())
  const mountedRef = useRef(true)
  const commitRef = useRef<(chatId: string, operation: number) => void>(() => undefined)
  const onDeletedRef = useRef(onDeleted)
  const isChatRunningRef = useRef(isChatRunning)
  const getActiveRunTokenRef = useRef(getActiveRunToken)
  const getCascadeWarningRef = useRef(getCascadeWarning)
  const runConsentRef = useRef(new Map<string, string | number | null>())
  const cascadeConsentRef = useRef(new Map<string, string | null>())

  useEffect(() => { pendingRef.current = pending }, [pending])
  useEffect(() => { checkingRef.current = checking }, [checking])
  useEffect(() => { onDeletedRef.current = onDeleted }, [onDeleted])
  useEffect(() => { isChatRunningRef.current = isChatRunning }, [isChatRunning])
  useEffect(() => { getActiveRunTokenRef.current = getActiveRunToken }, [getActiveRunToken])
  useEffect(() => { getCascadeWarningRef.current = getCascadeWarning }, [getCascadeWarning])

  const replacePending = useCallback((chatId: string, entry: PendingDeletionEntry | null) => {
    const next = new Map(pendingRef.current)
    if (entry) next.set(chatId, entry)
    else next.delete(chatId)
    pendingRef.current = next
    setPending(next)
  }, [])

  const replaceChecking = useCallback((chatId: string, value: boolean) => {
    const next = new Set(checkingRef.current)
    if (value) next.add(chatId)
    else next.delete(chatId)
    checkingRef.current = next
    setChecking(next)
  }, [])

  const activeRunToken = useCallback((chatId: string): string | number | null => {
    if (getActiveRunTokenRef.current) return getActiveRunTokenRef.current(chatId)
    return isChatRunningRef.current?.(chatId) ? 'active' : null
  }, [])

  const cancelDelete = useCallback((chatId: string) => {
    const entry = pendingRef.current.get(chatId)
    if (entry?.status === 'committing') return

    const timer = timersRef.current.get(chatId)
    if (timer) clearTimeout(timer)
    timersRef.current.delete(chatId)
    operationsRef.current.set(chatId, (operationsRef.current.get(chatId) ?? 0) + 1)
    replaceChecking(chatId, false)
    replacePending(chatId, null)
    runConsentRef.current.delete(chatId)
    cascadeConsentRef.current.delete(chatId)
  }, [replaceChecking, replacePending])

  const failDelete = useCallback((chatId: string, message: string, type: 'error' | 'info' = 'error') => {
    const entry = pendingRef.current.get(chatId)
    if (entry) replacePending(chatId, { ...entry, status: 'error', errorMessage: message })
    toast.add(message, type)
  }, [replacePending, toast])

  const commitDelete = useCallback(async (chatId: string, operation: number): Promise<void> => {
    const entry = pendingRef.current.get(chatId)
    if (!entry || entry.status !== 'pending' || operationsRef.current.get(chatId) !== operation) return

    timersRef.current.delete(chatId)
    replacePending(chatId, { ...entry, status: 'checking' })

    try {
      const consentedRun = runConsentRef.current.get(chatId) ?? null
      const currentRun = activeRunToken(chatId)
      if (currentRun && currentRun !== consentedRun) {
        if (!window.confirm('Чат начал выполнять задачу. Удаление прервёт активный запуск. Продолжить?')) {
          if (operationsRef.current.get(chatId) === operation) failDelete(chatId, 'Удаление отменено: активный запуск не прерван.', 'info')
          return
        }
        runConsentRef.current.set(chatId, currentRun)
      }

      const latestCascadeWarning = await Promise.resolve(
        getCascadeWarningRef.current?.(entry.chat) ?? null,
      )
      if (operationsRef.current.get(chatId) !== operation || pendingRef.current.get(chatId)?.status !== 'checking') return

      const consentedCascade = cascadeConsentRef.current.get(chatId) ?? null
      if (latestCascadeWarning && latestCascadeWarning !== consentedCascade) {
        if (!window.confirm(latestCascadeWarning)) {
          failDelete(chatId, 'Удаление отменено: связанные ветки сохранены.', 'info')
          return
        }
        cascadeConsentRef.current.set(chatId, latestCascadeWarning)
      }

      const currentRunAfterChecks = activeRunToken(chatId)
      const consentedRunAfterChecks = runConsentRef.current.get(chatId) ?? null
      if (currentRunAfterChecks && currentRunAfterChecks !== consentedRunAfterChecks) {
        if (!window.confirm('Чат начал выполнять задачу. Удаление прервёт активный запуск. Продолжить?')) {
          failDelete(chatId, 'Удаление отменено: активный запуск не прерван.', 'info')
          return
        }
      }
      runConsentRef.current.set(chatId, currentRunAfterChecks)
      const current = pendingRef.current.get(chatId)
      if (operationsRef.current.get(chatId) !== operation || !current || current.status !== 'checking') return
      replacePending(chatId, { ...current, status: 'committing' })

      const result = await window.syntee.chat.delete(chatId)
      if (result && typeof result === 'object' && 'error' in result && result.error) {
        throw new Error(String(result.error))
      }
      if (operationsRef.current.get(chatId) !== operation) return

      replacePending(chatId, null)
      runConsentRef.current.delete(chatId)
      cascadeConsentRef.current.delete(chatId)
      operationsRef.current.delete(chatId)
      onDeletedRef.current(entry.chat)
    } catch (error) {
      if (operationsRef.current.get(chatId) === operation) {
        failDelete(chatId, `Ошибка удаления чата: ${errorMessage(error)}`)
      }
    }
  }, [activeRunToken, failDelete, replacePending])

  useEffect(() => {
    commitRef.current = (chatId, operation) => { void commitDelete(chatId, operation) }
  }, [commitDelete])

  const requestDelete = useCallback((chat: Chat): boolean => {
    if (!mountedRef.current || pendingRef.current.has(chat.id) || checkingRef.current.has(chat.id)) return false

    const operation = (operationsRef.current.get(chat.id) ?? 0) + 1
    operationsRef.current.set(chat.id, operation)
    const runToken = activeRunToken(chat.id)
    if (runToken && !window.confirm('Чат сейчас выполняет задачу. Удаление прервёт активный запуск. Продолжить?')) {
      operationsRef.current.delete(chat.id)
      return false
    }
    runConsentRef.current.set(chat.id, runToken)
    replaceChecking(chat.id, true)

    void Promise.resolve(getCascadeWarningRef.current?.(chat) ?? null)
      .then((cascadeWarning) => {
        if (!mountedRef.current || operationsRef.current.get(chat.id) !== operation || !checkingRef.current.has(chat.id)) return
        replaceChecking(chat.id, false)
        if (cascadeWarning && !window.confirm(cascadeWarning)) {
          operationsRef.current.delete(chat.id)
          runConsentRef.current.delete(chat.id)
          return
        }
        cascadeConsentRef.current.set(chat.id, cascadeWarning)
        replacePending(chat.id, { chat, status: 'pending' })
        const timer = setTimeout(() => commitRef.current(chat.id, operation), delayMs)
        timersRef.current.set(chat.id, timer)
      })
      .catch((error) => {
        if (!mountedRef.current || operationsRef.current.get(chat.id) !== operation || !checkingRef.current.has(chat.id)) return
        operationsRef.current.delete(chat.id)
        replaceChecking(chat.id, false)
        runConsentRef.current.delete(chat.id)
        toast.add(`Не удалось проверить связанные ветки: ${errorMessage(error)}`, 'error')
      })

    return true
  }, [activeRunToken, delayMs, replaceChecking, replacePending, toast])

  useEffect(() => {
    mountedRef.current = true
    const timers = timersRef.current
    const operations = operationsRef.current
    return () => {
      mountedRef.current = false
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      operations.clear()
      checkingRef.current = new Set()
      pendingRef.current = new Map()
    }
  }, [])

  const isPending = useCallback(
    (chatId: string) => pendingRef.current.has(chatId),
    [],
  )
  const isChecking = useCallback(
    (chatId: string) => checkingRef.current.has(chatId),
    [],
  )
  const isCommitting = useCallback(
    (chatId: string) => pendingRef.current.get(chatId)?.status === 'committing',
    [],
  )

  return {
    pending,
    checking,
    requestDelete,
    cancelDelete,
    isPending,
    isChecking,
    isCommitting,
    pendingCount: pending.size,
  }
}
