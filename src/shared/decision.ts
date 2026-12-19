/** System One decisions are probability outputs, never chat completions. */
export interface DecisionSettings {
  enabled: boolean
  /** Empty selects the local server. Credentials stay in the provider store. */
  providerId: string
  baseUrl: string
  modelId: string
  timeoutMs: number
  rejectConfidence: number
}

export const NEMOTRON_DECISION_LOCAL_MODEL = 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
export const NEMOTRON_DECISION_HOSTED_MODEL = 'nvidia/nemotron-3.5-decision-8b'
export const DEFAULT_DECISION_SETTINGS: Readonly<DecisionSettings> = {
  enabled: false,
  providerId: '',
  baseUrl: 'http://127.0.0.1:8000/v1',
  modelId: NEMOTRON_DECISION_LOCAL_MODEL,
  timeoutMs: 1500,
  rejectConfidence: 0.9,
}

const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const bounded = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

export function normalizeDecisionSettings(value: unknown): DecisionSettings {
  const input = obj(value)
  const field = (name: string, fallback: string, max = 256) => {
    const text = input?.[name]
    return typeof text === 'string' && text.trim().length <= max ? text.trim() : fallback
  }
  return {
    enabled: input?.enabled === true,
    providerId: field('providerId', ''),
    baseUrl: field('baseUrl', DEFAULT_DECISION_SETTINGS.baseUrl, 2048),
    modelId: field('modelId', NEMOTRON_DECISION_LOCAL_MODEL) || NEMOTRON_DECISION_LOCAL_MODEL,
    timeoutMs: Math.round(bounded(input?.timeoutMs, 1500, 250, 5000)),
    rejectConfidence: bounded(input?.rejectConfidence, 0.9, 0.8, 0.99),
  }
}

export type DecisionState = 'disabled' | 'idle' | 'checking' | 'ready' | 'unavailable'
export interface DecisionStatus {
  state: DecisionState
  active: number
  checkedAt?: number
  latencyMs?: number
  detail?: string
  accepted: number
  rejected: number
  fallbacks: number
}

export function isLocalDecisionUrl(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
}

export function decisionUrl(baseUrl: string, localOnly = false): URL {
  let url: URL
  try { url = new URL(baseUrl) } catch { throw new Error('Проверьте адрес сервера решений.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Укажите HTTP(S) адрес без логина и пароля.')
  }
  if (localOnly && !isLocalDecisionUrl(url)) {
    throw new Error('Для внешнего сервера выберите сохранённого провайдера.')
  }
  url.hash = ''
  url.pathname = url.pathname.replace(/\/(?:systemone|decisions)\/?$/i, '')
    .replace(/\/(?:models|chat\/completions|completions|responses)\/?$/i, '').replace(/\/+$/, '')
  if (!url.pathname || url.pathname === '/') url.pathname = '/v1'
  url.pathname += '/systemone'
  return url
}
