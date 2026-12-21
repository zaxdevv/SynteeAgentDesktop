import { useState, useEffect, useMemo, useRef } from 'react'
import { IPC_EVENTS } from '@shared/constants'
import {
  contextBudget, contextPct, contextPercent, contextStatus, estimateDraftTokens,
  type ContextUsageBreakdown, type ContextUsagePayload, type ContextUsageScope, type ContextUsageSource,
} from '@shared/contextUsage'

/**
 * Контекст-информация для ContextRing.
 *
 * Источник — push-события `context:usage` из main. Арифметика (pct/status)
 * и форма payload живут в `@shared/contextUsage`: раньше каждый эмиттер считал
 * процент и пороги сам, а renderer дублировал их ещё раз другими числами
 * (warning > 80 / critical > 95 против 60/85 в main) — кольцо и панель
 * показывали разное состояние для одного и того же значения.
 */
export interface ContextInfo {
  /** Токенов в ОДНОМ запросе (не сумма за ход) + текущий черновик. */
  estimated: number
  limit: number
  inputLimit?: number
  percent: number
  source: ContextUsageSource
  scope?: ContextUsageScope
  breakdown: ContextUsageBreakdown
  sessionCostCents: number | null
  sessionRequests: number
  sessionReportedRequests: number
  sessionUnpricedRequests: number
  lastRequestCostCents: number | null
  lastRequestCostReported: boolean
  sessionIncludesAuxiliary: boolean
  accountingStartedAt?: number | null
  // Поля для ContextRing (легаси-имена, читаются панелью)
  total: number
  modelId: string
  warning: boolean
  critical: boolean
  systemPrompt: number
  history: number
  historyMessages: number
  toolCallsTokens: number
  toolCallsCount: number
  currentInput: number
  reserved: number
  pricing: { inputPerM: number; outputPerM: number } | null
  estimatedCostCents: number | null
  compressed?: boolean
}

interface UseContextCounterOptions {
  chatId: string
  currentInput: string
  modelId: string
  providerId?: string
  incognito?: boolean
  enabled?: boolean
  messageCount?: number
  /** Draft tokens are only included in the idle next-request projection. */
  isRunning?: boolean
}

/** Стоимость приходит отдельным потоком (`context:cost`) — не путать с контекстом. */
type CostFields = Pick<ContextUsagePayload,
  'sessionCostCents' | 'sessionRequests' | 'sessionUnpricedRequests'
  | 'sessionReportedRequests' | 'lastRequestCostCents' | 'lastRequestCostReported'
  | 'sessionIncludesAuxiliary' | 'accountingStartedAt'>

const COST_KEYS = [
  'sessionCostCents', 'sessionRequests', 'sessionReportedRequests', 'sessionUnpricedRequests',
  'lastRequestCostCents', 'lastRequestCostReported', 'sessionIncludesAuxiliary', 'accountingStartedAt',
] as const

interface CounterSnapshot {
  chatId: string
  requestKey: string
  push: ContextUsagePayload | null
  cost: Partial<CostFields>
  pricing: ContextUsagePayload['pricing']
}

function mergeCosts(previous: Partial<CostFields>, update: Partial<ContextUsagePayload>): Partial<CostFields> {
  // Ledger snapshots contain cumulative per-chat counters. Never let a late or
  // legacy worker-local zero-request snapshot rewind the main-process ledger.
  if (typeof previous.sessionRequests === 'number' && typeof update.sessionRequests === 'number'
    && update.sessionRequests < previous.sessionRequests) return previous
  const fields = Object.fromEntries(COST_KEYS.filter(key => update[key] !== undefined).map(key => [key, update[key]]))
  return { ...previous, ...fields }
}

interface RunClock {
  chatId: string
  route: string
  propRunning: boolean
  running: boolean
  msgId?: string
  requestRoute?: string
  terminalStatus?: 'done' | 'error' | 'cancelled'
  timestamp: number
  compressed: boolean
  previousRoute?: string
}

export function useContextCounter({
  chatId, currentInput, modelId, providerId, incognito, messageCount, enabled = true, isRunning = false,
}: UseContextCounterOptions) {
  const active = enabled && !!chatId && !incognito
  const route = JSON.stringify([modelId, providerId ?? ''])
  const requestKey = JSON.stringify([chatId, route, active])
  const selectedRoute = useRef(route)
  const [snapshot, setSnapshot] = useState<CounterSnapshot | null>(null)
  const clock = useRef<RunClock | null>(null)

  // Invalidate even A → B → A without an intervening push. Keep the ledger,
  // not the old route's tariff, when only the model or the run state changes.
  if (snapshot && snapshot.requestKey !== requestKey) {
    setSnapshot({ chatId, requestKey, push: null, pricing: null,
      cost: active && snapshot.chatId === chatId ? snapshot.cost : {} })
  }

  useEffect(() => {
    if (!active) { clock.current = null; return }
    const last = clock.current
    if (selectedRoute.current !== route && !last?.running) selectedRoute.current = route
    if (!last || last.chatId !== chatId) {
      clock.current = { chatId, route, running: isRunning, propRunning: isRunning, timestamp: 0, compressed: false }
    } else {
      if (last.route !== route) {
        last.previousRoute = last.running ? last.route : undefined
        last.route = route
      }
      if (last.propRunning !== isRunning) {
        last.propRunning = isRunning
        last.running = isRunning
        if (!isRunning) last.previousRoute = undefined
      }
    }
    const run = clock.current!
    let disposed = false
    let pending: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(pending)
      // Coalesce the terminal event, the last message and the typing flag.
      // Main skips calculations while the stopped run still holds its slot.
      pending = setTimeout(() => {
        if (disposed || run.running) return
        void window.syntee.context.calculate(chatId).catch(error => {
          if (!disposed) console.warn('[контекст] Не удалось обновить оценку', error)
        })
      }, 80)
    }
    const invalidate = () => setSnapshot(prev => prev?.requestKey === requestKey ? { ...prev, push: null } : prev)
    const invalidateUsage = () => setSnapshot(prev => prev?.requestKey === requestKey
      ? { ...prev, push: null, pricing: null } : prev)
    const offUsage = window.syntee.on(IPC_EVENTS.CONTEXT_USAGE, (data: ContextUsagePayload) => {
      if (disposed || data?.chatId !== chatId || !Number.isFinite(data.limit) || data.limit <= 0
        || !Number.isFinite(data.estimated) || data.estimated < 0 || (data.ts != null && data.ts < run.timestamp)) return
      const preview = data.projection ?? (data.source === 'estimate' && data.scope !== 'request')
      const sameModel = (!data.modelId || data.modelId === modelId)
        && (!providerId || !data.providerId || data.providerId === providerId)
      if (!run.running) {
        if (!preview || !sameModel || data.source === 'real' || data.scope === 'request') return
        // The immediate manual compression estimate lacks a route. Wait for
        // the route-specific calculation rather than borrowing a model limit.
        if (data.compressed && !data.modelId && data.projection === true) {
          run.compressed = true
          invalidate()
          refresh()
          return
        }
        clearTimeout(pending)
      } else {
        // A live request can use an orchestration phase model. An idle
        // calculation, or the route just deselected, cannot replace it.
        if (data.projection === true || (!sameModel && data.scope === 'next_request')) return
        if (run.terminalStatus === 'cancelled' && !preview) return
      }
      run.timestamp = data.ts ?? run.timestamp
      if (data.compressed) run.compressed = true
      const push = { ...data, compressed: run.compressed, projection: !run.running && preview }
      setSnapshot(previous => {
        const samePrice = previous?.requestKey === requestKey && previous.push?.modelId === push.modelId
          && previous.push?.providerId === push.providerId
        return { chatId, requestKey, push,
          cost: mergeCosts(previous?.chatId === chatId ? previous.cost : {}, data),
          pricing: data.pricing !== undefined ? data.pricing : samePrice ? previous.pricing : null }
      })
    })
    const offRun = window.syntee.on(IPC_EVENTS.CHAT_RUN_STATUS, (event: {
      chatId: string; status: string; msgId?: string; ts?: number
    }) => {
      if (disposed || event?.chatId !== chatId || (event.ts != null && event.ts < run.timestamp)) return
      if (event.status === 'running' || event.status === 'compacting') {
        run.running = true
        run.msgId = event.msgId
        run.requestRoute = selectedRoute.current
        run.terminalStatus = undefined
        if (event.status === 'running') { run.compressed = false; invalidateUsage() }
        clearTimeout(pending)
      } else if (['done', 'error', 'cancelled'].includes(event.status)) {
        if (run.running && run.msgId && event.msgId && run.msgId !== event.msgId) return
        run.running = false
        run.msgId = undefined
        run.terminalStatus = event.status as 'done' | 'error' | 'cancelled'
        if (event.status === 'cancelled') invalidateUsage()
        refresh()
      } else return
      run.timestamp = event.ts ?? run.timestamp
      invalidate()
    })
    const offCompact = window.syntee.on(IPC_EVENTS.CHAT_COMPACTED, (event: { chatId: string; ts?: number }) => {
      if (disposed || event?.chatId !== chatId || (event.ts != null && event.ts < run.timestamp)) return
      run.timestamp = event.ts ?? run.timestamp
      run.compressed = true
      invalidate()
      if (!run.running) refresh()
    })
    const offCost = window.syntee.on('context:cost', (event: Partial<ContextUsagePayload>) => {
      if (disposed || event?.chatId !== chatId) return
      setSnapshot(previous => ({
        chatId, requestKey,
        push: previous?.requestKey === requestKey ? previous.push : null,
        pricing: previous?.requestKey === requestKey ? previous.pricing : null,
        cost: mergeCosts(previous?.chatId === chatId ? previous.cost : {}, event),
      }))
    })
    if (!run.running) refresh()
    return () => {
      disposed = true
      clearTimeout(pending)
      offUsage(); offCost(); offRun(); offCompact()
    }
  }, [active, chatId, requestKey, route, modelId, providerId, isRunning, messageCount])

  // The text mirror is already throttled. Derive instead of storing a second
  // debounced copy that can survive clearing the composer or switching chats.
  return useMemo(() => {
    if (!active || snapshot?.requestKey !== requestKey || !snapshot.push) return null
    return buildContextInfo({ ...snapshot.push, ...snapshot.cost },
      estimateDraftTokens(currentInput), modelId, isRunning, snapshot.pricing)
  }, [active, snapshot, requestKey, currentInput, modelId, isRunning])
}

function buildContextInfo(
  push: ContextUsagePayload,
  inputTokens: number,
  modelId: string,
  isRunning = false,
  fallbackPricing: ContextUsagePayload['pricing'] = null,
): ContextInfo {
  const base = push.breakdown ?? { history: 0, system: 0, tools: 0, current: 0 }
  const projection = push.projection ?? (push.source === 'estimate' && push.scope === 'next_request')
  const addLive = projection && !base.current && !isRunning
  const currentInputTokens = addLive ? Math.round(inputTokens * (push.draftScale ?? 1)) : 0
  const breakdown = currentInputTokens ? { ...base, current: currentInputTokens } : base
  const total = push.estimated + currentInputTokens
  // Same denominator as the provider and the main-process status. Reserve
  // is free headroom, not a second charge or a smaller model window.
  const percent = contextPercent(total, push.limit)
  const status = contextStatus(contextPct(total, push.limit))
  const { reserved } = contextBudget(push.limit)
  return {
    estimated: total,
    limit: push.limit,
    inputLimit: contextBudget(push.limit).inputLimit,
    percent,
    source: push.source,
    scope: push.scope,
    breakdown,
    sessionCostCents: push.sessionCostCents ?? null,
    sessionRequests: push.sessionRequests ?? 0,
    sessionReportedRequests: push.sessionReportedRequests ?? 0,
    sessionUnpricedRequests: push.sessionUnpricedRequests ?? 0,
    lastRequestCostCents: push.lastRequestCostCents ?? null,
    lastRequestCostReported: push.lastRequestCostReported ?? false,
    sessionIncludesAuxiliary: push.sessionIncludesAuxiliary ?? false,
    accountingStartedAt: push.accountingStartedAt,
    // Legacy поля для ContextRing
    total,
    modelId: push.modelId ?? modelId,
    warning: status !== 'ok',
    critical: status === 'critical',
    systemPrompt: breakdown.system,
    history: base.history + base.current,
    historyMessages: push.historyMessages ?? 0,
    toolCallsTokens: breakdown.tools,
    toolCallsCount: push.toolCallsCount ?? 0,
    currentInput: currentInputTokens,
    reserved,
    pricing: push.pricing ?? fallbackPricing ?? null,
    estimatedCostCents: push.estimatedCostCents ?? null,
    compressed: push.compressed,
  }
}
