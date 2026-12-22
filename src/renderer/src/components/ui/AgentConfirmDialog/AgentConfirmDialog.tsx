import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import { getToolMeta } from '../../../../../shared/toolMeta'
import { playConfirmSound } from '../../../utils/sounds'
import AgentPermissionCard, { type AgentPermissionLevel } from '../AgentPermissionCard/AgentPermissionCard'
import './AgentConfirmDialog.css'

interface ConfirmRequest {
  reqId: string
  toolName: string
  args: Record<string, unknown>
  dangerLevel?: string  // safe | warn | dangerous | blocked — из commandSafety (§1.4)
  dangerReason?: string
  previewDiff?: string  // diff-превью для файловых тулов (§4.1)
}

export default function AgentConfirmDialog() {
  const [queue, setQueue] = useState<ConfirmRequest[]>([])
  // §allowlist — «Всегда разрешать»: чекбокс + scope. Скрывается для
  // dangerous-действий (их allowlist не покрывает) и сбрасывается на новом запросе.
  const currentRequestId = useRef<string | undefined>(undefined)
  const denyButtonRef = useRef<HTMLButtonElement | null>(null)
  const [always, setAlways] = useState(false)
  const [toolWide, setToolWide] = useState(false)
  const [allowScope, setAllowScope] = useState<'session' | 'project' | 'global'>('session')

  useEffect(() => {
    const handler = (data: Parameters<Parameters<typeof window.syntee.agent.onConfirm>[0]>[0]) => {
      const args = data.args && typeof data.args === 'object' && !Array.isArray(data.args)
        ? Object.fromEntries(Object.entries(data.args))
        : {}
      setQueue(q => [...q, { ...data, args }])
      playConfirmSound()
    }
    const wrapper = window.syntee.agent.onConfirm(handler)
    // Notification overlay уже обработал ответ — закрыть диалог
    const offDismiss = window.syntee.agent.onConfirmDismiss((reqId) => {
      if (currentRequestId.current === reqId) {
        setAlways(false)
        setToolWide(false)
        setAllowScope('session')
      }
      setQueue(q => q.filter(r => r.reqId !== reqId))
    })
    return () => {
      if (wrapper) window.syntee.agent.offConfirm?.(wrapper as never)
      offDismiss()
    }
  }, [])

  const respond = useCallback((reqId: string, approved: boolean, alwaysScope?: 'session' | 'project' | 'global', matchTool = false) => {
    const request = queue.find(item => item.reqId === reqId)
    const requestCanApprove = request?.dangerLevel === 'safe' || request?.dangerLevel === 'warn' || request?.dangerLevel === 'dangerous'
    const finalApproved = approved && requestCanApprove
    window.syntee.agent.confirmResponse(reqId, finalApproved, finalApproved ? alwaysScope : undefined, finalApproved && alwaysScope ? matchTool : false)
    setAlways(false)
    setToolWide(false)
    setAllowScope('session')
    setQueue(q => q.filter(r => r.reqId !== reqId))
  }, [queue])

  const current = queue[0]
  useEffect(() => {
    currentRequestId.current = current?.reqId
    if (current) denyButtonRef.current?.focus()
  }, [current])
  const meta = current ? getToolMeta(current.toolName) : null
  // Неизвестный или повреждённый уровень опасности трактуем как blocked.
  // Это сохраняет default-deny при изменении IPC-контракта или старом клиенте.
  const level: AgentPermissionLevel = current?.dangerLevel === 'safe' || current?.dangerLevel === 'warn' || current?.dangerLevel === 'dangerous'
    ? current.dangerLevel
    : 'blocked'
  const isDanger = level === 'dangerous' || level === 'blocked'
  const isWarn = level === 'warn'
  // Dangerous/blocked нельзя разрешить «навсегда» — blocked нельзя разрешить вообще.
  const canAlways = level === 'safe' || level === 'warn'
  const canApprove = level !== 'blocked'

  // Escape отклоняет запрос; Enter/Space активируют только кнопку в фокусе,
  // поэтому глобальное нажатие Enter не может случайно подтвердить действие.
  useEffect(() => {
    if (!current) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        respond(current.reqId, false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [current, always, allowScope, toolWide, canAlways, canApprove, respond])

  return createPortal(
    <AnimatePresence>
      {current && meta && (
        <motion.div
          className={`agent-confirm-overlay agent-confirm-overlay--${level}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
        >
          <motion.div
            className={`agent-confirm-dialog agent-confirm-dialog--${level}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="agent-confirm-title"
            aria-describedby="agent-confirm-details"
            tabIndex={-1}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{
              duration: 0.26,
              ease: [0.16, 1, 0.3, 1],
              exit: { duration: 0.16, ease: 'easeIn' },
            }}
          >
            {/* Тематическая полоса-градиент сверху — цвет уровня опасности */}
            <div className="agent-confirm-dialog-glow" />

            <div className={`agent-confirm-icon ${isDanger ? 'agent-confirm-icon--danger' : isWarn ? 'agent-confirm-icon--warn' : 'agent-confirm-icon--safe'}`}>
              <AppIcon name={meta.icon as 'zap'} size="md" />
              {isDanger && <div className="agent-confirm-icon-pulse" />}
            </div>

            <div className="agent-confirm-body" id="agent-confirm-details">
              <div className="agent-confirm-title" id="agent-confirm-title">
                {level === 'blocked' ? '⚠ Действие заблокировано' : isDanger ? '⚠ Опасное действие' : isWarn ? 'Требует подтверждения' : 'Агент хочет выполнить действие'}
              </div>
              <div className="agent-confirm-tool" title={current.toolName}>{current.toolName}</div>
              {level === 'blocked' && (
                <div className="agent-confirm-reason">Это действие нельзя подтвердить из интерфейса. Выберите «Отклонить».</div>
              )}

              <AgentPermissionCard
                toolName={current.toolName}
                args={current.args}
                dangerLevel={level}
                dangerReason={current.dangerReason}
                previewDiff={current.previewDiff}
              />

              {queue.length > 1 && (
                <div className="agent-confirm-queue">
                  <span className="agent-confirm-queue-dot" />
                  Ещё {queue.length - 1} {queue.length - 1 === 1 ? 'действие' : 'действий'} в очереди
                </div>
              )}
            </div>

            {/* §allowlist — «Всегда разрешать» (кроме dangerous) */}
            {canAlways && (
              <div className="agent-confirm-always">
                <label className="agent-confirm-always-label">
                  <input
                    type="checkbox"
                    checked={always}
                    onChange={e => setAlways(e.target.checked)}
                  />
                  Запомнить разрешение
                </label>
                {always && (
                  <>
                    <label className="agent-confirm-always-label">
                      <input type="checkbox" checked={toolWide} onChange={e => setToolWide(e.target.checked)} />
                      Разрешать все вызовы этого инструмента
                    </label>
                    <select
                      className="agent-confirm-always-scope"
                      value={allowScope}
                      onChange={e => setAllowScope(e.target.value as 'session' | 'project' | 'global')}
                    >
                      <option value="session">до конца чата</option>
                      <option value="project">для этого проекта</option>
                      <option value="global">всегда</option>
                    </select>
                  </>
                )}
              </div>
            )}

            <div className="agent-confirm-actions">
              <motion.button
                ref={denyButtonRef}
                className="agent-confirm-btn agent-confirm-btn--deny"
                onClick={() => respond(current.reqId, false)}
                whileHover={{ y: -1 }}
                whileTap={{ scale: 0.96 }}
                title="Esc"
              >
                <AppIcon name="x" size="sm" />
                Отклонить
                <span className="agent-confirm-key">Esc</span>
              </motion.button>
              {canApprove && (
                <motion.button
                  className="agent-confirm-btn agent-confirm-btn--allow"
                  onClick={() => respond(current.reqId, true, always && canAlways ? allowScope : undefined, always && canAlways && toolWide)}
                  whileHover={{ y: -1 }}
                  whileTap={{ scale: 0.96 }}
                >
                  <AppIcon name="check" size="sm" />
                  Разрешить
                </motion.button>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  )
}
