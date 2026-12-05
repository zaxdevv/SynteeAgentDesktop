import type Store from 'electron-store'
import type { ModelAssignment, ModelMeta, Provider } from '../../shared/types'
import { localInferenceUrl } from '../../shared/localInference'
import { providerApiKeys } from '../../shared/roundRobin'

export const LM_STUDIO_ID = 'lm-studio'
const disabledSetting = 'lmStudioAutoConnectDisabled'
const preset: Provider = {
  id: LM_STUDIO_ID, type: 'lm-studio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1',
  apiKey: '', enabled: true, isCustom: false,
}

type CatalogResult = { ok: boolean; error: string | null; models: ModelMeta[]; count: number }
type NativeModel = { key: string; type: string; display_name?: string; max_context_length?: number;
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>; capabilities?: { vision?: boolean; trained_for_tool_use?: boolean } }

export function createLmStudioCatalog(store: Store, changed: () => void, request = globalThis.fetch) {
  let pending: Promise<CatalogResult> | undefined
  let connected = false
  let revision = 0
  const failure = (error: string): CatalogResult => ({ ok: false, error, models: [], count: 0 })
  const providers = () => store.get('providers', []) as Provider[]

  async function sync(version: number): Promise<CatalogResult> {
    const saved = providers().find(provider => provider.id === LM_STUDIO_ID)
    if (saved?.enabled === false || store.get(disabledSetting, false) === true) return failure('Автоподключение выключено.')
    const provider = saved ?? preset
    const base = localInferenceUrl(provider.baseUrl)
    if (!base) return failure('Укажите адрес LM Studio на этом ПК.')
    const key = providerApiKeys(provider)[0]
    const init: RequestInit = {
      redirect: 'error', signal: AbortSignal.timeout(1400),
      headers: key ? { Authorization: `Bearer ${key}` } : {},
    }
    let result: CatalogResult
    let defaultModel: string | undefined
    try {
      const nativeUrl = new URL('/api/v1/models', base)
      const catalogUrl = new URL(base)
      catalogUrl.pathname = base.pathname.replace(/\/$/, '') + '/models'
      const [native, compatible] = await Promise.allSettled([
        request(nativeUrl, init).then(async response => {
          if (!response.ok) { void response.body?.cancel().catch(() => {}); return undefined }
          const payload = await response.json() as { models?: NativeModel[] }
          return Array.isArray(payload.models) && payload.models.every(item => typeof item?.key === 'string' && typeof item.type === 'string')
            ? payload.models : undefined
        }),
        request(catalogUrl, init).then(async response => {
          if (!response.ok) {
            void response.body?.cancel().catch(() => {})
            throw new Error(response.status === 401 || response.status === 403 ? 'LM Studio требует API-токен.' : `LM Studio вернул HTTP ${response.status}.`)
          }
          const payload = await response.json() as { data?: Array<{ id?: unknown }> }
          if (!Array.isArray(payload.data)) throw new Error('LM Studio не вернул список моделей.')
          return [...new Set(payload.data.flatMap(item => typeof item?.id === 'string' && item.id.trim() ? [item.id] : []))]
        }),
      ])
      if (compatible.status === 'rejected') throw compatible.reason
      const details = native.status === 'fulfilled' ? native.value : undefined
      if (!saved && !details) throw new Error('LM Studio не распознан на стандартном порту.')
      const byId = new Map<string, { model: NativeModel; contextWindow?: number }>()
      for (const model of details ?? []) {
        byId.set(model.key, { model, contextWindow: model.max_context_length })
        for (const instance of model.loaded_instances ?? []) {
          byId.set(instance.id, { model, contextWindow: instance.config?.context_length ?? model.max_context_length })
        }
      }
      const models: ModelMeta[] = compatible.value.sort().map(id => {
        const info = byId.get(id)
        const capabilities: ModelMeta['capabilities'] = []
        if (info?.model.type === 'embedding') capabilities.push('embedding')
        if (info?.model.capabilities?.vision) capabilities.push('vision')
        if (info?.model.capabilities?.trained_for_tool_use) capabilities.push('tools')
        return {
          id, providerId: LM_STUDIO_ID, name: info?.model.display_name || id,
          contextWindow: info?.contextWindow || 0, capabilities, description: '',
          inputPrice: 0, outputPrice: 0, speed: 'medium',
        }
      })
      const textModels = models.filter(model => byId.get(model.id)?.model.type === 'llm')
      if (textModels.length === 1) defaultModel = textModels[0].id
      result = { ok: true, error: null, models, count: models.length }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      result = failure(message.startsWith('LM Studio') ? message : 'Сервер LM Studio недоступен.')
    }
    if (version !== revision) return failure('Настройки подключения изменились.')
    let notify = connected !== result.ok
    connected = result.ok
    if (result.ok) {
      if (!saved) {
        store.set('providers', [...providers(), preset])
        notify = true
      }
      if (defaultModel) {
        const assignments = store.get('modelAssignments', []) as ModelAssignment[]
        if (!assignments.some(item => item.role === 'local-subagent')) {
          store.set('modelAssignments', [...assignments, { role: 'local-subagent', modelId: defaultModel, providerId: LM_STUDIO_ID }])
          notify = true
        }
      }
      const cached = store.get('cachedModels', []) as ModelMeta[]
      const previous = cached.filter(model => model.providerId === LM_STUDIO_ID)
      if (JSON.stringify(previous) !== JSON.stringify(result.models)) {
        store.set('cachedModels', [...cached.filter(model => model.providerId !== LM_STUDIO_ID), ...result.models])
        notify = true
      }
    }
    if (notify) changed()
    return result
  }

  function refresh(): Promise<CatalogResult> {
    if (pending) return pending
    pending = sync(revision).finally(() => { pending = undefined })
    return pending
  }

  return {
    refresh,
    isConnected: () => connected,
    configure(enabled: boolean) {
      revision++
      store.set(disabledSetting, !enabled)
      if (!enabled && connected) { connected = false; changed() }
      if (enabled) void Promise.resolve(pending).then(refresh)
    },
  }
}
