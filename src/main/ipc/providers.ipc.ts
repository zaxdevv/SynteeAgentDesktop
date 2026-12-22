import { BrowserWindow, ipcMain } from 'electron'
import type Store from 'electron-store'
import type { Provider, ModelMeta, ModelAssignment, ModelParams } from '../../shared/types'
import { BUILTIN_MODELS } from '../../shared/data/builtinModels'
import { getCatalogModel, getExactCatalogModel, inferSpeed, getCatalogStatus, type CatalogModelInfo } from '../../core/tokens/modelCatalog'
import { getGatewayModelsCache, GATEWAY_PROVIDER_ID } from '../../core/tokens/gatewayModelsCache'
import { isOpencodeProvider } from '../../shared/constants'
import { listProviderModels } from '../services/providerModels'
import { parseChatBody } from '../../shared/modelEndpoint'
import type { ListedModel } from '../services/modelList'
import { fetchCodexModels } from '../services/codexAuth'
import { getGatewayApiUrl } from '../services/gatewayClient'
import { hasTokens } from '../services/tokenStore'
import { clearGatewayCatalog, fetchGatewayModels } from './gateway.ipc'
import { createLmStudioCatalog, LM_STUDIO_ID } from '../services/lmStudioCatalog'
import {
  ensureSynteeGatewayProvider,
  removeSynteeGatewayProvider,
  restoreSynteeGatewayProvider,
  isSynteeGatewayRemoved,
} from '../services/synteeGatewayProviderState'

// ── Кэш моделей Syntee-Gateway ─────────────────────────────────────────────
// Переехал в core/tokens/gatewayModelsCache.ts: его теперь читает и core-код
// (contextManager.getModelContextWindow / usageTracker.getModelPriceInfo —
// gateway-моделям contextWindow и цены отдаёт сам gateway, каталог models.dev
// провайдера не знает). Обновляется через gateway:fetchModels (renderer тянет
// после входа и при polling); models:getAll берёт кэш синхронно, без сети.

// ── Кэш enrichment для models:getAll ────────────────────────────────────────
// getCatalogModel() в худшем случае (проксирующие провайдеры) сканирует весь
// кэш models.dev (globalSearch), что дорого при большом списке custom/cached
// моделей. Кэшируем результат по паре providerId:modelId в памяти процесса
// и сбрасываем кэш, когда каталог сам обновился (см. lastFetch ниже) —
// иначе после refreshCatalog() (раз в 24ч) enrichment остался бы старым.
const enrichCache = new Map<string, CatalogModelInfo | null>()
let enrichCacheBuiltAtFetch: number | null = null

function getCatalogModelCached(providerId: string, modelId: string): CatalogModelInfo | null {
  const { lastFetch } = getCatalogStatus()
  if (lastFetch !== enrichCacheBuiltAtFetch) {
    enrichCache.clear()
    enrichCacheBuiltAtFetch = lastFetch
  }
  const key = `${providerId}:${modelId}`
  if (enrichCache.has(key)) return enrichCache.get(key) ?? null
  const result = getCatalogModel(providerId, modelId)
  if (enrichCache.size >= 20_000) enrichCache.delete(enrichCache.keys().next().value!)
  enrichCache.set(key, result)
  return result
}

/** Merge media metadata without implying endpoint/adapter transport support.
 * Explicit modalities correct stale capability unions; old caches retain tags. */
export function mergeModelMediaMetadata(model: ModelMeta, catalog: CatalogModelInfo | null): ModelMeta {
  const inputModalities = model.inputModalities ?? catalog?.inputModalities
  const outputModalities = model.outputModalities ?? catalog?.outputModalities
  const caps = new Set([...model.capabilities, ...(catalog?.capabilities ?? [])])
  const set = (cap: ModelMeta['capabilities'][number], enabled: boolean): void => {
    if (enabled) caps.add(cap)
    else caps.delete(cap)
  }
  if (inputModalities !== undefined) {
    set('vision', inputModalities.includes('image'))
    set('video', inputModalities.includes('video'))
    set('audio_input', inputModalities.includes('audio'))
    set('stt', inputModalities.includes('audio'))
  } else if (caps.has('stt')) caps.add('audio_input')
  if (outputModalities !== undefined) {
    set('audio_output', outputModalities.includes('audio'))
    set('tts', outputModalities.includes('audio'))
    set('image_gen', outputModalities.includes('image'))
  } else if (caps.has('tts')) caps.add('audio_output')
  return { ...model, inputModalities, outputModalities, capabilities: [...caps] }
}

const DEFAULT_PARAMS: ModelParams = {
  systemPrompt: '',
  streaming: true,
  anonymousUserAgent: false,
}

/**
 * Round-robin: возвращает следующий ключ провайдера и обновляет индекс в store.
 * Если apiKeys пустой или не задан — возвращает apiKey (основной).
 */
export function getNextApiKey(store: Store, providerId: string): string {
  const list = store.get('providers', []) as Provider[]
  const idx = list.findIndex(p => p.id === providerId)
  if (idx < 0) return ''
  const p = list[idx]
  const keys = (p.apiKeys || []).filter(k => k.trim())
  if (keys.length === 0) return p.apiKey || ''
  if (keys.length === 1) return keys[0]
  const current = (p.rrIndex ?? 0) % keys.length
  const key = keys[current]
  list[idx] = { ...p, rrIndex: (current + 1) % keys.length }
  store.set('providers', list)
  return key
}

const DEFAULT_ASSIGNMENTS: ModelAssignment[] = [
  { role: 'main',      modelId: 'claude-sonnet-4-6',  providerId: 'anthropic' },
  { role: 'fast',      modelId: 'mimo-v2.5-free',     providerId: 'opencode-free' },
  { role: 'vision',    modelId: 'gpt-4o',             providerId: 'openai' },
  { role: 'video',     modelId: '',                   providerId: '' },
  { role: 'audio',     modelId: '',                   providerId: '' },
  { role: 'stt',       modelId: '',                   providerId: '' },
  { role: 'tts',       modelId: '',                   providerId: '' },
  { role: 'embedding', modelId: '',                   providerId: '' },
  { role: 'memory',    modelId: 'inclusionai/ling-3.0-flash:free', providerId: 'openrouter' },
  { role: 'summary',   modelId: 'claude-haiku-4-5',   providerId: 'anthropic' },
]

// ── Fetch моделей провайдера ───────────────────────────────────────────────
// Вынесен из ipcMain.handle('providers:fetchModels') — теперь его вызывает и
// авто-обновление opencode-провайдеров (см. autoRefreshOpencodeModels).

type CatalogResult = { ok: boolean; error: string | null; models: ModelMeta[]; count: number }
const fetching = new Map<string, { provider: Provider; promise: Promise<CatalogResult> }>()
const failure = (error: string): CatalogResult => ({ ok: false, error, models: [], count: 0 })

function notifyModelsChanged() {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('providers:catalogChanged')
  }
}

function sameCatalog(a: Provider, b: Provider) {
  return a.baseUrl === b.baseUrl && a.type === b.type && a.enabled === b.enabled
    && a.modelsEndpoint === b.modelsEndpoint && a.apiKey === b.apiKey && a.anonymous === b.anonymous
    && JSON.stringify(a.apiKeys) === JSON.stringify(b.apiKeys)
    && JSON.stringify(a.modelsCatalog) === JSON.stringify(b.modelsCatalog)
    && JSON.stringify(a.modelsOverride) === JSON.stringify(b.modelsOverride)
}

function catalogMeta(providerId: string, row: ListedModel): ModelMeta {
  const { id } = row
  const exact = BUILTIN_MODELS.find(b => b.id === id && b.providerId === providerId)
  const known = exact ?? BUILTIN_MODELS.find(b => b.id === id)
  const cat = getCatalogModelCached(providerId, id)
  const priced = getExactCatalogModel(providerId, id)
  return mergeModelMediaMetadata({
    ...known, id, providerId,
    name: row.name ?? known?.name ?? cat?.displayName ?? id,
    contextWindow: row.contextWindow ?? known?.contextWindow ?? cat?.contextWindow ?? 0,
    inputPrice: exact?.inputPrice ?? (priced?.hasPricing ? priced.inputPricePerM / 100 : undefined),
    outputPrice: exact?.outputPrice ?? (priced?.hasPricing ? priced.outputPricePerM / 100 : undefined),
    speed: known?.speed ?? inferSpeed(id),
    capabilities: known?.capabilities ?? cat?.capabilities ?? [],
    description: known?.description ?? cat?.description ?? '',
  }, cat)
}

function withAlias(model: ModelMeta, provider?: Provider): ModelMeta {
  const aliases = provider?.modelAliases
  const alias = aliases && Object.hasOwn(aliases, model.id) ? aliases[model.id] : undefined
  return alias ? { ...model, name: alias, displayAlias: alias } : model
}

async function fetchProviderModels(store: Store, providerId: string): Promise<CatalogResult> {
  const provider = (store.get('providers', []) as Provider[]).find(p => p.id === providerId)
  if (!provider) return failure('Провайдер не найден')
  const active = fetching.get(providerId)
  if (active && sameCatalog(active.provider, provider)) return active.promise
  const promise = refreshProviderModels(store, provider)
  fetching.set(providerId, { provider, promise })
  try { return await promise } finally {
    if (fetching.get(providerId)?.promise === promise) fetching.delete(providerId)
  }
}

async function refreshProviderModels(store: Store, provider: Provider): Promise<CatalogResult> {
  const providerId = provider.id
  try {
    if (providerId === GATEWAY_PROVIDER_ID) {
      const result = await fetchGatewayModels()
      const models = getGatewayModelsCache()
      return { ok: result.error === null, error: result.error, models, count: models.length }
    }

    let fetched: ModelMeta[]
    if (provider.type === 'openai-codex') {
      const result = await fetchCodexModels()
      if (result.error) return failure(result.error)
      fetched = result.models.map(m => mergeModelMediaMetadata(m, getCatalogModelCached(providerId, m.id)))
    } else {
      const rows = await listProviderModels(provider)
      fetched = rows.map(row => catalogMeta(providerId, row))
    }
    const ids = new Set(fetched.map(m => m.id))
    for (const id of provider.modelsOverride ?? []) {
      if (!ids.has(id)) fetched.push(catalogMeta(providerId, { id }))
      ids.add(id)
    }

    // Settings, credentials or provider may have changed while awaiting the server.
    const current = store.get('providers', []) as Provider[]
    const index = current.findIndex(p => p.id === providerId && sameCatalog(p, provider))
    if (index < 0 || fetching.get(providerId)?.provider !== provider) {
      return failure('Настройки изменились. Обновите список ещё раз.')
    }
    const cached = store.get('cachedModels', []) as ModelMeta[]
    store.set('cachedModels', [...cached.filter(m => m.providerId !== providerId), ...fetched])
    current[index] = { ...current[index], lastModelsFetch: Date.now() }
    store.set('providers', current)
    notifyModelsChanged()
    return { ok: true, error: null, models: fetched.map(model => withAlias(model, current[index])), count: fetched.length }
  } catch (e) {
    return failure(e instanceof Error ? e.message : 'Не удалось получить список моделей.')
  }
}

// ── Auto-refresh моделей OpenCode-провайдеров ──────────────────────────────
// Zen регулярно ротирует free-модели (за 09.2026 удалены north-mini-code-free,
// laguna-s-2.1-free, ling-3.0-flash-free; добавлены nemotron-3.5-lightning-free,
// ling-3.0-flash-fin-free, muse-spark-*-contributor-free). Чтобы список в
// пикере всегда был актуален, фетчим /models автоматически: на старте (если
// кэш старше 30 мин) и далее каждые 6 часов. Только opencode-провайдеры —
// ключевые провайдеры не трогаем (квоты, лишние запросы).

const AUTO_FETCH_INTERVAL_MS = 6 * 60 * 60 * 1000   // период фонового обновления
const AUTO_FETCH_MIN_STALE_MS = 30 * 60 * 1000      // на старте — только если кэш старше 30 мин

/** Известно мёртвые opencode-free модели → живые замены (миграция assignments). */
const DEAD_OPENCODE_MODEL_REPLACEMENTS: Record<string, string> = {
  'north-mini-code-free': 'mimo-v2.5-free',
  'laguna-s-2.1-free': 'ling-3.0-flash-fin-free',
  'ling-3.0-flash-free': 'ling-3.0-flash-fin-free',
}

/**
 * Миграция назначений: если роль указывает на удалённую с Zen модель —
 * заменяем на живую. С fetchedIds (фактический live-список) проверяем любое
 * отсутствие; без него — только статическую карту мёртвых.
 */
function migrateDeadOpencodeAssignments(store: Store, fetchedIds?: Set<string>): void {
  const assignments = store.get('modelAssignments', DEFAULT_ASSIGNMENTS) as ModelAssignment[]
  let changed = false
  for (const a of assignments) {
    if (a.providerId !== 'opencode-free' || !a.modelId) continue
    const isDead = fetchedIds
      ? !fetchedIds.has(a.modelId)
      : a.modelId in DEAD_OPENCODE_MODEL_REPLACEMENTS
    if (!isDead) continue
    // Приоритет замен: карта → mimo (проверенная быстрая) → первая из live-списка
    const replacement = DEAD_OPENCODE_MODEL_REPLACEMENTS[a.modelId]
      ?? (fetchedIds?.has('mimo-v2.5-free') ? 'mimo-v2.5-free' : undefined)
      ?? (fetchedIds ? [...fetchedIds][0] : undefined)
    if (replacement && replacement !== a.modelId) {
      changed = true
      a.modelId = replacement
    }
  }
  if (changed) store.set('modelAssignments', assignments)
}

/** Тихий фоновый фетч моделей всех включённых opencode-провайдеров. */
function autoRefreshOpencodeModels(store: Store, force = false): void {
  const list = store.get('providers', []) as Provider[]
  for (const p of list) {
    if (!p.enabled || !p.baseUrl) continue
    if (!isOpencodeProvider(p.id, p.type)) continue
    if (!force && p.lastModelsFetch && Date.now() - p.lastModelsFetch < AUTO_FETCH_MIN_STALE_MS) continue
    fetchProviderModels(store, p.id)
      .then(res => {
        // После успешного live-фетча — миграция назначений с мёртвых моделей
        if (res.ok && p.id === 'opencode-free') {
          migrateDeadOpencodeAssignments(store, new Set(res.models.map(m => m.id)))
        }
      })
      .catch(() => { /* тихий фоновой фетч — ошибки не критичны, ретрай через 6ч */ })
  }
}

export function registerProviderIPC(store: Store): void {
  const lmStudio = createLmStudioCatalog(store, () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('providers:lmStudioChanged')
    }
  })
  ipcMain.handle('providers:lmStudioStatus', () => lmStudio.isConnected())
  setTimeout(() => void lmStudio.refresh(), 1200).unref()
  setInterval(() => void lmStudio.refresh(), 45_000).unref()

  // ── Auto-seed OpenCode Zen Free ────────────────────────────────────────────
  // Анонимный провайдер (без ключа) — готов «из коробки». Idempotent: если
  // уже есть в store (вкл. если юзер выключил) — не трогаем.
  {
    const list = store.get('providers', []) as Provider[]
    if (!list.find(p => p.id === 'opencode-free')) {
      list.push({
        id: 'opencode-free',
        type: 'opencode-free',
        name: 'OpenCode Zen Free',
        baseUrl: 'https://opencode.ai/zen/v1',
        apiKey: 'public',
        enabled: true,
        isCustom: false,
        anonymous: true,
      } as Provider)
      store.set('providers', list)
    }
  }

  // ── Auto-seed OpenRouter (disabled — юзер включает и вводит ключ сам) ──────
  // Появляется в списке провайдеров, но не активен пока юзер не добавит ключ.
  // Idempotent: если уже есть — не трогаем.
  {
    const list = store.get('providers', []) as Provider[]
    if (!list.find(p => p.id === 'openrouter')) {
      list.push({
        id: 'openrouter',
        type: 'openrouter',
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '',
        enabled: false,
        isCustom: false,
      } as Provider)
      store.set('providers', list)
    }
  }

  // Keep the built-in route on the same host as desktop authentication. The
  // explicit removal flag is separate from the provider record so credentials,
  // assignments and the user's other providers remain untouched.
  ensureSynteeGatewayProvider(store, GATEWAY_PROVIDER_ID, `${getGatewayApiUrl()}/v1`)

  // ── Миграция мёртвых opencode-моделей в назначениях ──────────────────────
  // north-mini-code-free / laguna-s-2.1-free / ling-3.0-flash-free удалены
  // с Zen — назначения на них падали «ошибкой сети». Заменяем на живые.
  migrateDeadOpencodeAssignments(store)

  // ── Round-robin helper (экспортируем для AIClient) ─────────────────────────
  // Возвращает следующий ключ для провайдера и сохраняет индекс в store
  // Вызывается из AIClient перед каждым запросом

  // ── Providers ─────────────────────────────────────────────────────────────

  ipcMain.handle('providers:getAll', () => store.get('providers', []) as Provider[])

  ipcMain.handle('providers:save', (_e, provider: Provider) => {
    if (provider.type === 'custom') parseChatBody(provider)
    if (provider.id === GATEWAY_PROVIDER_ID && isSynteeGatewayRemoved(store)) {
      throw new Error('Syntee Gateway удалён. Восстановите его во вкладке провайдеров.')
    }
    const list = store.get('providers', []) as Provider[]
    const idx = list.findIndex(p => p.id === provider.id)
    if (idx >= 0) {
      const previous = list[idx]
      const changed = !sameCatalog(previous, provider)
      if (changed) fetching.delete(provider.id)
      list[idx] = { ...provider, modelAliases: previous.modelAliases, lastModelsFetch: changed ? undefined : previous.lastModelsFetch }
    } else list.push(provider)
    store.set('providers', list)
    if (provider.id === LM_STUDIO_ID) lmStudio.configure(provider.enabled)
  })

  ipcMain.handle('providers:delete', (_e, id: string) => {
    if (id === GATEWAY_PROVIDER_ID) {
      removeSynteeGatewayProvider(store, GATEWAY_PROVIDER_ID)
      clearGatewayCatalog()
    }
    if (id === LM_STUDIO_ID) lmStudio.configure(false)
    fetching.delete(id)
    const list = (store.get('providers', []) as Provider[]).filter(p => p.id !== id)
    store.set('providers', list)
    // Удаляем все модели этого провайдера: кастомные и закэшированные.
    // Ранее cachedModels не фильтровались — модели удалённого провайдера
    // оставались в models:getAll и показывались в UI как «висячие».
    const custom = (store.get('customModels', []) as ModelMeta[]).filter(m => m.providerId !== id)
    store.set('customModels', custom)
    const cached = (store.get('cachedModels', []) as ModelMeta[]).filter(m => m.providerId !== id)
    store.set('cachedModels', cached)
    notifyModelsChanged()
  })

  ipcMain.handle('providers:restoreGateway', () => {
    restoreSynteeGatewayProvider(store, GATEWAY_PROVIDER_ID, `${getGatewayApiUrl()}/v1`)
    notifyModelsChanged()
  })

  ipcMain.handle('providers:testKey', async (_e, providerId: string, draft?: Provider) => {
    const list = store.get('providers', []) as Provider[]
    const provider = draft?.id === providerId ? draft : list.find(p => p.id === providerId)
    if (!provider) return { ok: false, error: 'Провайдер не найден' }
    try {
      const models = await listProviderModels(provider)
      return { ok: true, count: models.length }
    } catch (e: unknown) {
      return { ok: false, error: e instanceof Error ? e.message : 'Ошибка подключения.' }
    }
  })

  ipcMain.handle('providers:fetchModels', async (_e, providerId: string) => {
    if (providerId === GATEWAY_PROVIDER_ID && store.get('synteeGatewayRemoved', false) === true) {
      return { ok: false, models: [], count: 0, error: 'Syntee Gateway удалён.' }
    }
    if (providerId === LM_STUDIO_ID) return lmStudio.refresh()
    return fetchProviderModels(store, providerId)
  })

  // ── Models ─────────────────────────────────────────────────────────────────

  ipcMain.handle('models:getAll', () => {
    const providers = store.get('providers', []) as Provider[]
    const custom = store.get('customModels', []) as ModelMeta[]
    const cached = store.get('cachedModels', []) as ModelMeta[]

    // Если провайдеры ещё не настроены — показываем все встроенные
    // Если настроены — только для тех у которых есть ключ (enabled)
    const enabledIds = providers.filter(p => p.enabled).map(p => p.id)
  const builtin = enabledIds.length > 0
    ? BUILTIN_MODELS.filter(m => enabledIds.includes(m.providerId))
    : BUILTIN_MODELS

  // ── OpenCode: live-кэш авторитетнее builtin ──────────────────────────────
  // Zen ротирует free-модели; builtin — лишь pre-seed до первого фетча.
  // Если для opencode-провайдера есть закэшированный список (fetchModels /
  // авто-обновление), builtin-модели этого провайдера, которых нет в кэше,
  // скрываем — иначе в пикере висят мёртвые модели с ошибкой при выборе.
  const opencodeCachedIds = new Map<string, Set<string>>()
  for (const m of cached) {
    if (!isOpencodeProvider(m.providerId)) continue
    let s = opencodeCachedIds.get(m.providerId)
    if (!s) { s = new Set(); opencodeCachedIds.set(m.providerId, s) }
    s.add(m.id)
  }
  const builtinFresh = builtin.filter(m =>
    !isOpencodeProvider(m.providerId)
    || !opencodeCachedIds.has(m.providerId)
    || opencodeCachedIds.get(m.providerId)!.has(m.id),
  )

  const all = builtinFresh.filter(model => model.providerId !== GATEWAY_PROVIDER_ID)

    // Cached/custom модели. Дозаполняем статы из каталога models.dev «на лету»:
    // каталог мог расшириться после сохранения модели (новые capabilities,
    // цены, описания). Триггер — хоть один пробел в данных модели.
    const manual = new Map(custom.map(model => [JSON.stringify([model.providerId, model.id]), model]))
    const byId = new Map(providers.map(p => [p.id, p]))
    const modelKeys = new Set(all.map(model => JSON.stringify([model.providerId, model.id])))
    for (const m of [...cached, ...custom]) {
      if (m.providerId === GATEWAY_PROVIDER_ID) continue
      const key = JSON.stringify([m.providerId, m.id])
      if (modelKeys.has(key)) continue
      if (m.providerId === LM_STUDIO_ID && !enabledIds.includes(LM_STUDIO_ID)) continue
      modelKeys.add(key)
      if (m.providerId === LM_STUDIO_ID) {
        all.push(m)
        continue
      }
      const needsEnrich = m.capabilities.length === 0 || !m.description
        || m.inputPrice === undefined || m.contextWindow === 0
      if (needsEnrich) {
        const fromCatalog = getCatalogModelCached(m.providerId, m.id)
        const priced = getExactCatalogModel(m.providerId, m.id)
        if (fromCatalog) {
          all.push({
            ...m,
            name: m.name === m.id ? (fromCatalog.displayName ?? m.name) : m.name,
            contextWindow: m.contextWindow || fromCatalog.contextWindow,
            // Цена — только известная (hasPricing); своя цена приоритетнее.
            inputPrice: m.inputPrice ?? (priced?.hasPricing ? priced.inputPricePerM / 100 : undefined),
            outputPrice: m.outputPrice ?? (priced?.hasPricing ? priced.outputPricePerM / 100 : undefined),
            // Union capabilities: свои + свежие из каталога (без дублей).
            capabilities: [...new Set([...m.capabilities, ...(fromCatalog.capabilities ?? [])])],
            description: m.description || (fromCatalog.description ?? ''),
          })
          continue
        }
      }
      all.push(m)
    }

    for (const p of providers) {
      if (p.id === GATEWAY_PROVIDER_ID) continue
      for (const id of (p.modelsOverride || [])) {
        if (!all.find(x => x.id === id && x.providerId === p.id)) {
          const fromCatalog = getCatalogModelCached(p.id, id)
          const priced = getExactCatalogModel(p.id, id)
          all.push({
            id, providerId: p.id,
            name: fromCatalog?.displayName ?? id,
            contextWindow: fromCatalog?.contextWindow ?? 0,
            // Цена — только если models.dev реально отдал cost (hasPricing);
            // иначе undefined = «цена неизвестна» (не путаем с «бесплатно»).
            inputPrice: priced?.hasPricing ? priced.inputPricePerM / 100 : undefined,
            outputPrice: priced?.hasPricing ? priced.outputPricePerM / 100 : undefined,
            speed: inferSpeed(id),
            capabilities: fromCatalog?.capabilities ?? [],
            description: fromCatalog?.description ?? '',
          })
        }
      }
    }

    // ── Модели Syntee-Gateway (если юзер залогинен) ────────────────────────
    // Берём из кэша, который обновляется отдельным IPC-вызовом из renderer
    // (gateway:fetchModels → setGatewayModelsCache). Это позволяет держать
    // models:getAll синхронным и не блокировать UI на сетевой запрос.
    // Enrichment: gateway отдаёт max_tokens (часто output-лимит), каталог
    // models.dev знает честный contextWindow. Берём max(gateway, catalog) —
    // contextWindow не может быть меньше max_output. Capabilities всегда
    // объединяем (раньше — только при большем contextWindow у каталога,
    // из-за чего фильтры UI теряли vision/tools/reasoning у части моделей).
    const gatewayModels = providers.some(p => p.id === GATEWAY_PROVIDER_ID) && hasTokens()
      ? getGatewayModelsCache()
      : []
    for (const m of gatewayModels) {
      if (!all.find(x => x.id === m.id && x.providerId === m.providerId)) {
        const fromCatalog = getCatalogModelCached(m.providerId, m.id)
        if (fromCatalog) {
          all.push({
            ...m,
            contextWindow: Math.max(m.contextWindow ?? 0, fromCatalog.contextWindow),
            // Цена — только если каталог реально отдал cost; своя цена приоритетнее.
            inputPrice: m.inputPrice,
            outputPrice: m.outputPrice,
            capabilities: [...new Set([...m.capabilities, ...(fromCatalog.capabilities ?? [])])],
            description: m.description || (fromCatalog.description ?? ''),
          })
        } else {
          all.push(m)
        }
      }
    }

    // ── Reasoning-спеки из models.dev для всех моделей ─────────────────────
    // reasoning_options — единственный источник уровней мышления для
    // не-gateway моделей (builtin/cached/custom/override/gateway). Без этого
    // ReasoningSelector не видит реальные контролы модели.
    for (let i = 0; i < all.length; i++) {
      const cat = getCatalogModelCached(all[i].providerId, all[i].id)
      // Enrich every source (including builtins and fully populated old caches).
      const model = all[i]
      const saved = manual.get(JSON.stringify([model.providerId, model.id]))
      const provider = byId.get(model.providerId)
      // Old automatic custom caches may contain a different vendor's tariff.
      // A user-entered price or an exact route price remains authoritative.
      const exactPrice = provider?.isCustom ? getExactCatalogModel(model.providerId, model.id) : null
      const pricedModel = provider?.isCustom ? {
        ...model,
        inputPrice: exactPrice?.hasPricing ? exactPrice.inputPricePerM / 100 : undefined,
        outputPrice: exactPrice?.hasPricing ? exactPrice.outputPricePerM / 100 : undefined,
      } : model
      const merged = saved ? {
        ...pricedModel, isCustom: true, name: saved.name && saved.name !== model.id ? saved.name : model.name,
        inputPrice: saved.inputPrice ?? pricedModel.inputPrice,
        outputPrice: saved.outputPrice ?? pricedModel.outputPrice,
        contextWindow: saved.contextWindow || model.contextWindow,
      } : pricedModel
      all[i] = withAlias(mergeModelMediaMetadata(merged, cat), provider)
      if (!all[i].reasoningOptions && cat?.reasoningOptions) {
        all[i] = { ...all[i], reasoningOptions: cat.reasoningOptions }
      }
    }

    return all
  })

  function setAlias(providerId: string, id: string, name: string) {
    const providers = store.get('providers', []) as Provider[]
    const provider = providers.find(p => p.id === providerId && p.isCustom)
    if (!provider || !id) throw new Error('Провайдер или модель не найдены.')
    const aliases = new Map(Object.entries(provider.modelAliases ?? {}))
    const label = name.trim().slice(0, 120)
    if (label) aliases.set(id, label)
    else aliases.delete(id)
    provider.modelAliases = aliases.size ? Object.fromEntries(aliases) : undefined
    store.set('providers', providers)
  }

  ipcMain.handle('models:setAlias', (_e, providerId: string, id: string, name: string) => {
    setAlias(providerId, id, name)
    notifyModelsChanged()
  })

  ipcMain.handle('models:saveCustom', (_e, model: ModelMeta, alias?: string) => {
    if (alias?.trim()) setAlias(model.providerId, model.id, alias)
    const list = store.get('customModels', []) as ModelMeta[]
    const idx = list.findIndex(m => m.id === model.id && m.providerId === model.providerId)
    if (idx >= 0) list[idx] = { ...model, isCustom: true }
    else list.push({ ...model, isCustom: true })
    store.set('customModels', list)
    notifyModelsChanged()
  })

  ipcMain.handle('models:deleteCustom', (_e, modelId: string, providerId: string) => {
    const list = (store.get('customModels', []) as ModelMeta[])
      .filter(m => !(m.id === modelId && m.providerId === providerId))
    store.set('customModels', list)
    const provider = (store.get('providers', []) as Provider[]).find(p => p.id === providerId)
    if (provider?.isCustom && provider.modelAliases && Object.hasOwn(provider.modelAliases, modelId)) {
      setAlias(providerId, modelId, '')
    }
    notifyModelsChanged()
  })

  // ── Assignments ────────────────────────────────────────────────────────────

  ipcMain.handle('models:getAssignments', () => {
    return store.get('modelAssignments', DEFAULT_ASSIGNMENTS) as ModelAssignment[]
  })

  ipcMain.handle('models:setAssignment', (_e, assignment: ModelAssignment) => {
    const list = store.get('modelAssignments', DEFAULT_ASSIGNMENTS) as ModelAssignment[]
    const idx = list.findIndex(a => a.role === assignment.role)
    if (idx >= 0) list[idx] = assignment
    else list.push(assignment)
    store.set('modelAssignments', list)
  })

  // ── Params ─────────────────────────────────────────────────────────────────

  ipcMain.handle('models:getParams', () => {
    return store.get('modelParams', DEFAULT_PARAMS) as ModelParams
  })

  ipcMain.handle('models:setParams', (_e, params: Partial<ModelParams>) => {
    const current = store.get('modelParams', DEFAULT_PARAMS) as ModelParams
    store.set('modelParams', { ...current, ...params })
  })

  // ── Recent models (недавно использованные) ─────────────────────────────────

  ipcMain.handle('models:getRecent', (): { modelId: string; providerId: string; usedAt: number }[] => {
    return (store.get('recentModels', []) as { modelId: string; providerId: string; usedAt: number }[]).slice(0, 5)
  })

  ipcMain.handle('models:addRecent', (_e, modelId: string, providerId: string) => {
    const list = store.get('recentModels', []) as { modelId: string; providerId: string; usedAt: number }[]
    // Удаляем дубликаты
    const filtered = list.filter(r => !(r.modelId === modelId && r.providerId === providerId))
    // Добавляем в начало
    filtered.unshift({ modelId, providerId, usedAt: Date.now() })
    // Ограничиваем 5 элементами
    store.set('recentModels', filtered.slice(0, 5))
  })

  // ── Pinned models (закреплённые пользователем) ─────────────────────────────

  ipcMain.handle('models:getPinned', (): { modelId: string; providerId: string }[] => {
    return (store.get('pinnedModels', []) as { modelId: string; providerId: string }[])
  })

  ipcMain.handle('models:togglePin', (_e, modelId: string, providerId: string) => {
    const list = store.get('pinnedModels', []) as { modelId: string; providerId: string }[]
    const idx = list.findIndex(p => p.modelId === modelId && p.providerId === providerId)
    if (idx >= 0) {
      list.splice(idx, 1)
    } else {
      list.push({ modelId, providerId })
    }
    store.set('pinnedModels', list)
    return list
  })

  // ── Авто-обновление списка моделей opencode ────────────────────────────────
  // На старте (через 10с — не конкурируем с инициализацией) + каждые 6ч.
  // Держит пикер актуальным без ручного нажатия «Модели» в настройках.
  setTimeout(() => autoRefreshOpencodeModels(store), 10_000)
  setInterval(() => autoRefreshOpencodeModels(store, true), AUTO_FETCH_INTERVAL_MS)
}
