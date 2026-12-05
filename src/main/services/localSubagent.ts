import { estimateTokens } from '../../core/tokens/usageTracker'
import { LOCAL_REPORT_INSTRUCTION, localInferenceUrl, localReportReserve, localSampling, localSubagentBudget, type LocalInferenceSettings } from '../../shared/localInference'
import { providerApiKeys } from '../../shared/roundRobin'
import type { ModelAssignment, Provider } from '../../shared/types'

const instructions = 'Complete the specific text task using only the supplied information. Return a concise result. If evidence is insufficient, say what is missing.'

export async function effectiveLocalBudget(
  assignment: Pick<ModelAssignment, 'modelId'>, provider: Provider, configured: unknown, signal: AbortSignal,
): Promise<number> {
  const budget = localSubagentBudget(configured)
  const url = localInferenceUrl(provider.baseUrl)
  if (!url || (provider.type !== 'lm-studio' && provider.type !== 'llama-cpp')) return budget
  const lmStudio = provider.type === 'lm-studio'
  url.pathname = lmStudio ? '/api/v1/models' : '/props'
  if (!lmStudio) url.searchParams.set('model', assignment.modelId)
  const key = providerApiKeys(provider)[0]
  try {
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
      headers: key ? { Authorization: `Bearer ${key}` } : {},
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return budget
    }
    const data = await response.json() as {
      default_generation_settings?: { n_ctx?: number }
      models?: Array<{ key: string; max_context_length?: number; loaded_instances?: Array<{ id: string; config?: { context_length?: number } }> }>
    }
    const instance = data.models?.flatMap(model => model.loaded_instances ?? []).find(model => model.id === assignment.modelId)
    const model = data.models?.find(item => item.key === assignment.modelId)
    const detected = lmStudio
      ? instance?.config?.context_length ?? model?.loaded_instances?.[0]?.config?.context_length ?? model?.max_context_length
      : data.default_generation_settings?.n_ctx
    return typeof detected === 'number' && Number.isSafeInteger(detected) && detected >= 512 ? Math.min(detected, budget) : budget
  } catch {
    signal.throwIfAborted()
    return budget
  }
}

export async function loadLmStudioModel(
  assignment: ModelAssignment, provider: Provider, contextTokens: unknown, settings?: LocalInferenceSettings,
): Promise<{ model: string; contextLength?: number }> {
  const url = localInferenceUrl(provider.baseUrl)
  if (!url || provider.type !== 'lm-studio' || !provider.enabled) throw new Error('Выберите модель LM Studio и запустите её локальный сервер.')
  url.pathname = '/api/v1/models/load'
  const apiKey = providerApiKeys(provider)[0]
  const batch = settings?.evalBatchSize
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(180_000),
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model: assignment.modelId,
      context_length: localSubagentBudget(contextTokens),
      echo_load_config: true,
      ...(typeof settings?.flashAttention === 'boolean' ? { flash_attention: settings.flashAttention } : {}),
      ...(typeof settings?.kvCacheOnGpu === 'boolean' ? { offload_kv_cache_to_gpu: settings.kvCacheOnGpu } : {}),
      ...(typeof batch === 'number' && Number.isInteger(batch) && batch >= 32 && batch <= 4096 ? { eval_batch_size: batch } : {}),
    }),
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`LM Studio вернул HTTP ${response.status}. Проверьте доступность модели и настройки сервера.`)
  }
  const data = await response.json() as { status?: unknown; load_config?: { context_length?: number } }
  if (data.status !== 'loaded') throw new Error('LM Studio не подтвердил загрузку модели.')
  return { model: assignment.modelId, contextLength: data.load_config?.context_length }
}

export async function runLocalSubagent(
  assignment: ModelAssignment, provider: Provider, task: string, contextTokens: unknown, signal: AbortSignal,
  settings?: LocalInferenceSettings, roleInstructions?: string,
): Promise<string> {
  const url = localInferenceUrl(provider.baseUrl)
  if (!url || !provider.enabled) throw new Error('The local subagent requires an enabled server on this PC.')
  const budget = await effectiveLocalBudget(assignment, provider, contextTokens, signal)
  const sampling = localSampling(settings)
  const outputTokens = Math.min(sampling.maxTokens, Math.floor(budget / 4))
  const system = roleInstructions ? `${roleInstructions}\n\n${instructions} You have no tools or access to files.` : instructions
  const inputTokens = task.length > budget * 8 ? Infinity : estimateTokens(task) + estimateTokens(system) + 128
  const report = budget - inputTokens < localReportReserve(budget)
  const systemPrompt = report ? `${system}\n${LOCAL_REPORT_INSTRUCTION}` : system
  if (inputTokens + outputTokens + (report ? estimateTokens(LOCAL_REPORT_INSTRUCTION) + 4 : 0) > budget) {
    throw new Error(`The task exceeds the local context budget (${budget} tokens). Send a smaller, self-contained task.`)
  }
  url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions'
  const apiKey = providerApiKeys(provider)[0]
  const response = await fetch(url, {
    method: 'POST', signal, redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({
      model: assignment.modelId,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: task }],
      temperature: sampling.temperature,
      max_tokens: outputTokens,
      ...(provider.type === 'llama-cpp' && typeof settings?.cachePrompt === 'boolean' ? { cache_prompt: settings.cachePrompt } : {}),
      stream: false,
    }),
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Local inference server returned HTTP ${response.status}.`)
  }
  const data = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> }
  const content = data.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) throw new Error('The local model returned no text.')
  return content.trim().slice(0, 6000)
}
