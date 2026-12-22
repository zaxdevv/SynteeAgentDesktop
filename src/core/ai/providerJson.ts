import type { JsonCapability, Provider } from '../../shared/types'

/** Opt in at the call site. A user pasting JSON is not a request for structured output. */
export type JsonOutput = 'object' | 'persistence'

const verdictSchema = {
  type: 'object', additionalProperties: false, required: ['status', 'detail'],
  properties: { status: { type: 'string', enum: ['met', 'not_met'] }, detail: { type: 'string' } },
}

function officialOpenAI(provider: Provider | undefined): boolean {
  return provider?.type === 'openai' && /^https:\/\/api\.openai\.com\/v1\/?$/i.test(provider.baseUrl)
}

export function jsonCapability(provider: Provider | undefined, model: string): JsonCapability {
  if (provider?.type === 'custom') return provider.jsonCapability ?? 'unknown'
  if (!officialOpenAI(provider)) return 'unknown'
  if (/^(?:gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:-mini|-nano)?|o3(?:-mini)?|o4-mini)$/.test(model)) return 'strict_schema'
  if (/^(?:gpt-4-turbo|gpt-3\.5-turbo)$/.test(model)) return 'object'
  return 'unknown'
}

/** Chat Completions only. Other protocols must not inherit OpenAI's response_format. */
export function chatJsonFields(provider: Provider | undefined, model: string, output?: JsonOutput) {
  if (!output) return {}
  const mode = jsonCapability(provider, model)
  if (output === 'persistence' && (mode === 'strict_schema' || mode === 'schema')) {
    return { response_format: { type: 'json_schema' as const, json_schema: {
      name: 'persistence_verdict', schema: verdictSchema, ...(mode === 'strict_schema' ? { strict: true } : {}),
    } } }
  }
  if (mode === 'object' || mode === 'schema' || mode === 'strict_schema') {
    return { response_format: { type: 'json_object' as const } }
  }
  return {}
}

/** Native reasoning models do not accept the legacy max_tokens and non-default sampling pair. */
export function chatSampling(provider: Provider | undefined, model: string, maxTokens: number, temperature?: number) {
  if (officialOpenAI(provider) && /^(?:gpt-5|o[134])(?:[-.]|$)/i.test(model)) return { max_completion_tokens: maxTokens }
  return { max_tokens: maxTokens, ...(temperature === undefined ? {} : { temperature }) }
}

/** Only classify a named pre-generation format rejection. Never echo the prompt or raw API body. */
export function jsonRejection(error: unknown, model: string, fields: ReturnType<typeof chatJsonFields>): Error | undefined {
  const e = error as { status?: number; message?: string; param?: string; error?: { param?: string } } | undefined
  if (!fields.response_format || (e?.status !== 400 && e?.status !== 422)) return
  const param = e.param ?? e.error?.param
  if (!/\b(?:response_format|json_schema|json_object)\b/i.test(param || e.message || '')) return
  return new Error(`Провайдер отклонил формат JSON (${fields.response_format.type}, HTTP ${e.status}, модель ${model}). `
    + 'Проверьте поддержку формата у модели или выберите «По инструкции» в настройках провайдера. Сырой ответ не сохранён.')
}

/** A tool callback must never receive fabricated arguments after a parse error. */
export function parseToolObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') throw new Error('Провайдер вернул аргументы инструмента не в формате JSON.')
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Error('Неполный или некорректный JSON аргументов инструмента.') }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Аргументы инструмента должны быть объектом JSON.')
  return value as Record<string, unknown>
}
