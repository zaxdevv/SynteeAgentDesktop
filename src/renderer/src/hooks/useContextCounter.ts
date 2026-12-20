import { useState, useEffect, useMemo } from 'react'
import { IPC_EVENTS } from '@shared/constants'
import {
  contextPct, contextPercent, contextStatus, estimateDraftTokens,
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

export function useContextCounter({
  chatId, currentInput, modelId, providerId, enabled = true, isRunning = false,
}: UseContextCounterOptions) {
  const requestKey = JSON.stringify([chatId, modelId, providerId ?? ''])
  const [snapshot, setSnapshot] = useState<CounterSnapshot | null>(null)
  const [draft, setDraft] = useState<{ requestKey: string; tokens: number } | null>(null)

  // Store measured data separately from its live presentation. Changing chats,
  // providers, running state or drafts never needs a synchronous reset effect.
  useEffect(() => {
    if (!enabled || !chatId) return
    const offUsage = window.syntee.on(IPC_EVENTS.CONTEXT_USAGE, (data: ContextUsagePayload) => {
      if (data?.chatId !== chatId) return
      // A late estimate for a previously selected route must not replace the
      // new route's window/prices. While running, the active request is truth.
      if (!isRunning && ((data.modelId && data.modelId !== modelId)
        || (providerId && data.providerId && data.providerId !== providerId))) return
      setSnapshot(previous => ({
        chatId, requestKey, push: data,
        cost: mergeCosts(previous?.chatId === chatId ? previous.cost : {}, data),
        pricing: data.pricing !== undefined ? data.pricing
          : previous?.requestKey === requestKey ? previous.pricing : null,
      }))
    })
    const offCost = window.syntee.on('context:cost', (event: Partial<ContextUsagePayload>) => {
      if (event?.chatId !== chatId) return
      setSnapshot(previous => ({
        chatId,
        requestKey: previous?.chatId === chatId ? previous.requestKey : requestKey,
        push: previous?.chatId === chatId ? previous.push : null,
        pricing: previous?.chatId === chatId ? previous.pricing : null,
        cost: mergeCosts(previous?.chatId === chatId ? previous.cost : {}, event),
      }))
    })
    return () => { offUsage(); offCost() }
  }, [enabled, chatId, requestKey, modelId, providerId, isRunning])

  useEffect(() => {
    if (!enabled || !chatId) return
    void window.syntee.context.calculate(chatId).catch(() => { /* An active request supplies another measurement. */ })
  }, [chatId, enabled, modelId, providerId])

  // Draft estimation stays cheap and debounced. Tag the result with its route
  // so a pending timeout cannot leak the previous chat's draft into this one.
  useEffect(() => {
    if (!enabled || !chatId) return
    const timeout = setTimeout(() => setDraft({ requestKey, tokens: estimateDraftTokens(currentInput) }), 500)
    return () => clearTimeout(timeout)
  }, [chatId, requestKey, currentInput, enabled])

  return useMemo(() => {
    if (!enabled || snapshot?.requestKey !== requestKey || !snapshot.push) return null
    return buildContextInfo({ ...snapshot.push, ...snapshot.cost },
      draft?.requestKey === requestKey ? draft.tokens : 0, modelId, isRunning, snapshot.pricing)
  }, [enabled, snapshot, requestKey, draft, modelId, isRunning])
}

function buildContextInfo(
  push: ContextUsagePayload,
  inputTokens: number,
  modelId: string,
  isRunning = false,
  fallbackPricing: ContextUsagePayload['pricing'] = null,
): ContextInfo {
  const breakdown = push.breakdown ?? { history: 0, system: 0, tools: 0, current: 0 }
  const addLive = push.source === 'estimate' && push.scope !== 'request' && !isRunning
  const currentInputTokens = addLive ? inputTokens : 0
  const total = push.estimated + currentInputTokens
  const percent = contextPercent(total, push.limit)
  // Пороги — те же, что в main (shared/contextUsage), а не «>80/>95».
  const status = contextStatus(contextPct(total, push.limit))

  return {
    estimated: total,
    limit: push.limit,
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
    history: breakdown.history,
    historyMessages: push.historyMessages ?? 0,
    toolCallsTokens: breakdown.tools,
    toolCallsCount: push.toolCallsCount ?? 0,
    currentInput: currentInputTokens,
    reserved: 0,
    pricing: push.pricing ?? fallbackPricing ?? null,
    estimatedCostCents: push.estimatedCostCents ?? null,
    compressed: push.compressed,
  }
}
