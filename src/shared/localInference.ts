export function localInferenceUrl(baseUrl: string): URL | undefined {
  try {
    const url = new URL(baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return undefined
    return url
  } catch {
    return undefined
  }
}

export const DEFAULT_LOCAL_SUBAGENT_CONTEXT = 126_000
export const LOCAL_SUBAGENT_CONTEXT_OPTIONS = [2048, 4096, 8192, 16384, 32768, 65536, 98304, DEFAULT_LOCAL_SUBAGENT_CONTEXT]
export const LOCAL_REPORT_INSTRUCTION = 'Finish now with a concise handoff: completed work, evidence and file references, checks, blockers, and remaining work. Do not start new work.'

export function localSubagentBudget(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2048 && value <= DEFAULT_LOCAL_SUBAGENT_CONTEXT
    ? value : DEFAULT_LOCAL_SUBAGENT_CONTEXT
}

export function localReportReserve(budget: number): number {
  return Math.min(20_000, Math.floor(budget / 4))
}

export interface LocalInferenceSettings {
  workspaceReads?: boolean
  temperature?: number
  maxOutputTokens?: number
  cachePrompt?: boolean
  flashAttention?: boolean
  kvCacheOnGpu?: boolean
  evalBatchSize?: number
  kvCacheTypeK?: 'f16' | 'q8_0' | 'q4_0'
  kvCacheTypeV?: 'f16' | 'q8_0' | 'q4_0'
}

export function localSampling(settings?: LocalInferenceSettings) {
  const temperature = settings?.temperature
  const maxTokens = settings?.maxOutputTokens
  return {
    temperature: typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2 ? temperature : 0.3,
    maxTokens: typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens >= 128 && maxTokens <= 4096 ? maxTokens : 512,
  }
}
