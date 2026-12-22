import { useState, useRef, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import type { ContextInfo } from '../../../hooks/useContextCounter'
import AppIcon from '../AppIcon/AppIcon'
import ContextManager from '../ContextManager/ContextManager'
import { useAuthStore } from '../../../store/auth.store'
import { useSettingsStore } from '../../../store/settings.store'
import { DEFAULT_CONTEXT_SETTINGS, type ContextSettings } from '../../../../../shared/contextSettings'
import { chatColumnRight } from '../../../utils/popupAnchor'
import './ContextRing.css'

interface ContextRingProps {
  info: ContextInfo | null
  compactSessionStats?: { count: number; totalTokensSaved: number }
  chatId?: string
  goal?: import('../../../../../shared/types/goal').ChatGoal | null
  onGoalChange?: (goal: import('../../../../../shared/types/goal').ChatGoal | null) => void
}



function formatNum(n: number): string {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function formatCost(cents: number): string {
  if (cents === 0) return '$0.000'
  if (cents < 0.1) return '<$0.001'
  if (cents < 100) return `$${(cents / 100).toFixed(3)}`
  return `$${(cents / 100).toFixed(2)}`
}

const PANEL_WIDTH = 360

export default function ContextRing({ info, compactSessionStats, chatId, goal }: ContextRingProps) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [managerChatId, setManagerChatId] = useState<string | null>(null)
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null)
  const [panelPos, setPanelPos] = useState({ bottom: 0, left: 0 })
  const panelId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const ringRef = useRef<HTMLButtonElement>(null)
  const closePanel = () => {
    setPanelOpen(false)
    ringRef.current?.focus()
  }
  const accountId = useAuthStore(state => state.user?.id)
  const [accountCost, setAccountCost] = useState<{ id: string; cents: number | null } | null>(null)
  const [accountLoading, setAccountLoading] = useState(false)
  const lastAccountFetch = useRef<{ id: string; at: number } | null>(null)

  useEffect(() => {
    if (!panelOpen || !accountId) return
    const previous = lastAccountFetch.current
    if (previous?.id === accountId && Date.now() - previous.at < 30_000) return
    let active = true
    setAccountLoading(true)
    window.syntee.billing.summary({ hours: 24 }).then((summary: { total_cost?: number } | null) => {
      if (!active) return
      const cost = summary?.total_cost
      const cents = typeof cost === 'number' && Number.isFinite(cost * 100) && cost >= 0 ? cost * 100 : null
      setAccountCost({ id: accountId, cents })
      if (cents != null) lastAccountFetch.current = { id: accountId, at: Date.now() }
    }).catch(() => {
      if (active) setAccountCost({ id: accountId, cents: null })
    }).finally(() => { if (active) setAccountLoading(false) })
    return () => { active = false }
  }, [panelOpen, accountId])

  const SIZE = 28
  const STROKE = 3
  const R = (SIZE - STROKE) / 2
  const CIRC = 2 * Math.PI * R
  const percent = info?.percent ?? 0
  const hasRecordedRequests = (info?.sessionRequests ?? 0) > 0
  const requestCost = hasRecordedRequests ? info?.lastRequestCostCents : info?.estimatedCostCents
  const allCostsReported = hasRecordedRequests && info?.sessionReportedRequests === info?.sessionRequests
  const accountCostCents = accountCost?.id === accountId ? accountCost?.cents : null
  const contextSettings = useSettingsStore(state => state.settings.contextSettings as Partial<ContextSettings> | undefined)
  const rollingEnabled = contextSettings?.rollingEnabled ?? DEFAULT_CONTEXT_SETTINGS.rollingEnabled
  const rollingTriggerPct = contextSettings?.rollingTriggerPct ?? DEFAULT_CONTEXT_SETTINGS.rollingTriggerPct
  const rollingTriggerTokens = info ? Math.floor(info.limit * rollingTriggerPct / 100) : 0
  const breakdownParts = info ? [
    { label: 'История сообщений', tokens: info.breakdown?.history ?? 0 },
    { label: 'Системный промпт', tokens: info.breakdown?.system ?? 0 },
    { label: 'Схемы инструментов', tokens: info.breakdown?.tools ?? 0 },
    { label: 'Результаты инструментов', tokens: info.breakdown?.toolResults ?? 0 },
    { label: 'Текущий ввод', tokens: info.breakdown?.current ?? 0 },
    { label: 'Служебная часть запроса', tokens: info.breakdown?.protocol ?? 0 },
  ] : []
  const breakdownTotal = breakdownParts.reduce((sum, part) => sum + Math.max(0, part.tokens), 0)
  const unassignedTokens = info ? Math.max(0, info.total - breakdownTotal) : 0
  const inputLimit = info?.inputLimit ?? Math.max(0, (info?.limit ?? 0) - (info?.reserved ?? 0))
  const offset = CIRC - (Math.min(100, percent) / 100) * CIRC

  const color = info?.critical
    ? 'var(--color-danger, #ef4444)'
    : info?.warning
      ? 'var(--color-warning, #f59e0b)'
      : 'var(--accent)'

  const openPanel = () => {
    if (!ringRef.current) return
    const rect = ringRef.current.getBoundingClientRect()
    const bottom = window.innerHeight - rect.top + 8
    let left = rect.left - 20
    // не выезжаем за правый край колонки чата (а не окна — колонка
    // центрирована, справа от неё пустота)
    const colRight = chatColumnRight(ringRef.current)
    if (left + PANEL_WIDTH > colRight) {
      left = colRight - PANEL_WIDTH
    }
    // не уходим за левый край
    if (left < 8) left = 8
    setPanelPos({ bottom, left })
    setPanelOpen(true)
  }

  const handleMouseEnter = () => {
    if (panelOpen || !ringRef.current) return
    const rect = ringRef.current.getBoundingClientRect()
    setTooltipPos({ x: rect.left + rect.width / 2, y: rect.top })
  }

  const handleMouseLeave = () => setTooltipPos(null)

  useEffect(() => {
    if (!panelOpen) return
    panelRef.current?.focus({ preventScroll: true })
    const outside = (e: Event) => {
      if (ringRef.current?.contains(e.target as Node)) return
      if (!panelRef.current?.contains(e.target as Node)) setPanelOpen(false)
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [panelOpen])

  return (
    <>
      <button
        ref={ringRef}
        className={`ctx-ring-btn${info?.warning ? ' ctx-ring-warn' : ''}${info?.critical ? ' ctx-ring-crit' : ''}`}
        onClick={() => { setTooltipPos(null); if (!info && chatId) { setManagerChatId(chatId); return }; if (panelOpen) setPanelOpen(false); else openPanel() }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        type="button"
        title={!info ? 'Данные о контексте ещё не получены' : undefined}
        aria-label={info ? `Контекст: ${info.source === 'real' ? '' : 'около '}${Math.round(percent)}%` : 'Данные о контексте ещё не получены. Управлять контекстом'}
        aria-haspopup="dialog"
        aria-expanded={panelOpen && !!info}
        aria-controls={panelOpen && info ? panelId : undefined}
        onKeyDown={event => { if (event.key === 'Escape') { setPanelOpen(false); setTooltipPos(null) } }}
      >
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
          <circle cx={SIZE/2} cy={SIZE/2} r={R} fill="none" stroke="var(--border)" strokeWidth={STROKE} />
          <circle
            cx={SIZE/2} cy={SIZE/2} r={R} fill="none"
            stroke={color} strokeWidth={STROKE} strokeLinecap="round"
            strokeDasharray={CIRC} strokeDashoffset={offset}
            transform={`rotate(-90 ${SIZE/2} ${SIZE/2})`}
            style={{ transition: 'stroke-dashoffset 0.6s ease, stroke 0.3s ease' }}
          />
          <text x={SIZE/2} y={SIZE/2+4} textAnchor="middle" fontSize="7" fill={color} fontFamily="inherit">
            {info ? `${Math.round(percent)}%` : '…'}
          </text>
        </svg>
      </button>

      {/* Тултип через портал — fixed, не перекрывается инпутом */}
      {tooltipPos && info && createPortal(
        <div
          className="ctx-tooltip"
          style={{ left: tooltipPos.x, top: tooltipPos.y - 40 }}
        >
          {info.source === 'real' ? '✓ ' : '≈ '}
          {formatNum(info.total)} / {formatNum(info.limit)} ток.
          <span className="ctx-tooltip-pct"> {percent.toFixed(1)}%</span>
        </div>,
        document.body
      )}

      {/* Панель через портал — с проверкой правого и левого края */}
      {createPortal(
        <AnimatePresence>
          {panelOpen && info && (
            <motion.div
              id={panelId}
              ref={panelRef}
              onKeyDown={event => {
                if (event.key !== 'Escape') return
                event.stopPropagation()
                closePanel()
              }}
              className="ctx-panel"
              role="dialog"
              aria-label="Сведения о контексте"
              tabIndex={-1}
              style={{ bottom: panelPos.bottom, left: panelPos.left, maxHeight: `calc(100vh - ${panelPos.bottom + 8}px)` }}
              initial={{ opacity: 0, y: 12, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              <div className="ctx-panel-header">
                <span className="ctx-panel-title">{info.scope === 'next_request' ? 'Следующий запрос' : 'Контекст запроса'}</span>
                <span className="ctx-panel-model" title={info.modelId}>{info.modelId}</span>
                <button type="button" className="ctx-panel-close" aria-label="Закрыть сведения о контексте" onClick={closePanel}>✕</button>
              </div>

              <div className="ctx-bar-wrap" role="meter" aria-label="Заполнение окна модели" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)}>
                <div
                  className={`ctx-bar-fill${info.warning ? ' warn' : ''}${info.critical ? ' crit' : ''}`}
                  style={{ width: `${Math.min(100, percent)}%` }}
                />
              </div>
              <div className="ctx-bar-label">
                <strong>{info.source === 'real' ? 'По данным API' : 'Оценка по тексту'}</strong>
                <span>{formatNum(info.total)} из {formatNum(info.limit)} токенов · {percent.toFixed(1)}%{info.compressed ? ' · история уже сжата' : ''}</span>
              </div>

              <section className="ctx-usage-section" aria-label="Состав запроса и лимиты">
                <h3 className="ctx-section-title">Что занимает контекст</h3>
                <p className="ctx-section-note">
                  {info.source === 'real'
                    ? 'Общий объём сообщает API; распределение по строкам оценочное.'
                    : 'Все значения — оценка; токенизатор модели может считать иначе.'}
                </p>
                <div className="ctx-rows">
                  {breakdownParts.filter(part => part.tokens > 0).map(part => (
                    <div className="ctx-row" key={part.label}>
                      <span className="ctx-row-label">{part.label}</span>
                      <span className="ctx-row-val">≈ {formatNum(part.tokens)} ток.</span>
                    </div>
                  ))}
                  {unassignedTokens > 0 && (
                    <div className="ctx-row">
                      <span className="ctx-row-label">Объём без разбивки</span>
                      <span className="ctx-row-val">{info.source === 'estimate' ? '≈ ' : ''}{formatNum(unassignedTokens)} ток.</span>
                    </div>
                  )}
                  <div className="ctx-row ctx-row-total">
                    <span className="ctx-row-label">Вход в запрос</span>
                    <span className="ctx-row-val">{formatNum(info.total)} ток.</span>
                  </div>
                </div>
                {((info.breakdown?.cacheReadTokens ?? 0) > 0 || (info.breakdown?.cacheWriteTokens ?? 0) > 0) && (
                  <p className="ctx-section-note ctx-cache-note">
                    Кэш — часть входа, не добавляется к итогу: чтение {formatNum(info.breakdown?.cacheReadTokens ?? 0)}, запись {formatNum(info.breakdown?.cacheWriteTokens ?? 0)} ток.
                  </p>
                )}
              </section>

              <section className="ctx-usage-section ctx-limits-section" aria-label="Лимиты и сжатие">
                <h3 className="ctx-section-title">Лимиты и сжатие</h3>
                <div className="ctx-rows">
                  <div className="ctx-row">
                    <span className="ctx-row-label">Окно модели</span>
                    <span className="ctx-row-val">{formatNum(info.limit)} ток.</span>
                  </div>
                  <div className="ctx-row">
                    <span className="ctx-row-label">Лимит входа после резерва</span>
                    <span className="ctx-row-val">{formatNum(inputLimit)} ток.</span>
                  </div>
                  <div className="ctx-row">
                    <span className="ctx-row-label">Запас окна для ответа</span>
                    <span className="ctx-row-val">{formatNum(info.reserved)} ток.</span>
                  </div>
                  <div className="ctx-row">
                    <span className="ctx-row-label">Остаток для входа</span>
                    <span className="ctx-row-val">
                      {inputLimit - info.total >= 0
                        ? `${formatNum(inputLimit - info.total)} ток.`
                        : `выше лимита на ${formatNum(info.total - inputLimit)} ток.`}
                    </span>
                  </div>
                </div>
                <p className="ctx-section-note ctx-compression-note">
                  {rollingEnabled
                    ? `При отправке проверяется история: порог — ${rollingTriggerPct}% окна модели (около ${formatNum(rollingTriggerTokens)} токенов). Старые сообщения могут войти в резюме, а большие результаты инструментов — быть сокращены, если это уменьшит контекст.`
                    : 'Автосжатие истории выключено; заполнение само по себе не запустит его.'}
                </p>
              </section>

              {goal && (
                <section className="ctx-goal-card">
                  <strong>🎯 {goal.objective}</strong>
                  <small>Ходов оценено: {goal.turnsEvaluated} · ~{goal.tokensSpent} токенов · раундов: {goal.steps}{goal.maxSteps > 0 ? `/${goal.maxSteps}` : ''}</small>
                  <small>Статус: {goal.status}{goal.lastReason ? ` · ${goal.lastReason}` : ''}</small>
                  <small>Управление целью — в карточке над полем ввода. Условие проверяет отдельная модель после каждого хода.</small>
                </section>
              )}
              {chatId && <button type="button" className="context-manager-launch" onClick={() => {
                setPanelOpen(false)
                setManagerChatId(chatId)
              }}>Управлять контекстом</button>}

              <div className="ctx-pricing">
                <div className="ctx-pricing-row">
                  <span className="ctx-pricing-label">{hasRecordedRequests ? 'Последний вызов API' : 'Следующий вызов'}{requestCost != null && !info.lastRequestCostReported ? ' ≈' : ''}</span>
                  <span className="ctx-pricing-val">{requestCost != null ? formatCost(requestCost) : '—'}</span>
                </div>
                {info.pricing ? (
                  <>
                    <div className="ctx-pricing-rates">
                      {formatCost(info.pricing.inputPerM)}/M вх. · {formatCost(info.pricing.outputPerM)}/M вых.
                    </div>
                  </>
                ) : (
                  <span className="ctx-pricing-nodata">Нет данных о ценах</span>
                )}
                {info.sessionRequests > 0 && <>
                  <div className="ctx-pricing-row">
                    <span className="ctx-pricing-label">Чат · {info.sessionRequests} выз. API{info.sessionCostCents != null && !allCostsReported ? ' ≈' : ''}</span>
                    <span className="ctx-pricing-val">{info.sessionCostCents != null ? formatCost(info.sessionCostCents) : '—'}</span>
                  </div>
                  <div className="ctx-pricing-rates">
                    {info.sessionIncludesAuxiliary ? 'Текстовые API, субагенты и фоновая обработка.' : 'Учтённые запросы.'}
                    {info.accountingStartedAt ? ` Учёт с ${new Date(info.accountingStartedAt).toLocaleDateString()}.` : ''}
                  </div>
                  {info.sessionReportedRequests > 0 && <div className="ctx-pricing-rates">Цена от провайдера · {info.sessionReportedRequests} выз.</div>}
                  {info.sessionUnpricedRequests > 0 && <div className="ctx-pricing-incomplete">{info.sessionUnpricedRequests} выз. без тарифа или полного отчёта. Сумма неполная.</div>}
                </>}
                <div className="ctx-pricing-rates">≈ означает расчёт по токенам и тарифам. Медиа могут оплачиваться отдельно.</div>
                {accountId && <div className="ctx-pricing-row ctx-pricing-account" title="Все запросы аккаунта Syntee за последние 24 часа, включая другие чаты и устройства.">
                  <span className="ctx-pricing-label">Аккаунт · 24 ч · сервер</span>
                  <span className="ctx-pricing-val">{accountLoading ? '…' : accountCostCents != null ? formatCost(accountCostCents) : '—'}</span>
                </div>}

              </div>

              {compactSessionStats && compactSessionStats.count > 0 && (
                <p className="ctx-compact-stats">
                  <AppIcon name="layers" size="xs" tone="accent" />
                  <span>В этом чате выполнено сжатий: <strong>{compactSessionStats.count}</strong>; экономия оценочная — около <strong>{formatNum(compactSessionStats.totalTokensSaved)}</strong> токенов.</span>
                </p>
              )}

              {info.warning && (
                <p className={`ctx-alert${info.critical ? ' ctx-alert-crit' : ''}`} role="status">
                  {info.total > inputLimit
                    ? `Вход превышает допустимый лимит на ${formatNum(info.total - inputLimit)} токенов.`
                    : info.critical
                      ? 'Окно модели почти заполнено. Порог автосжатия задаётся отдельно в настройках.'
                      : 'Контекст заметно вырос; учитывайте текущую оценку перед продолжением.'}
                </p>
              )}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
      <AnimatePresence onExitComplete={() => ringRef.current?.focus()}>
        {managerChatId && managerChatId === chatId && <ContextManager
          key={managerChatId}
          chatId={managerChatId}
          onClose={() => setManagerChatId(null)}
          returnFocus={() => ringRef.current?.focus()}
        />}
      </AnimatePresence>
    </>
  )
}
