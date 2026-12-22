import type { ModelAssignment, ModelCapability, ModelMeta, ModelRole, Provider } from '../../../../../shared/types'
import { modelKey, type ModelRef } from '../../../store/modelFavorites.store'
import { GATEWAY_PROVIDER_ID, type GatewayModel } from '../../../store/gatewayModels.store'
import { matchesCaps, matchesModelRole, matchesPriceFilter, type PriceFilter } from '../../../utils/modelFilters'

export function availableCatalog(models: ModelMeta[], providers: Provider[], hosted: GatewayModel[] | null) {
  const sources = new Map<string, Provider>()
  for (const p of providers) {
    if (!p.id || p.enabled === false || (p.id === GATEWAY_PROVIDER_ID && !hosted)) continue
    sources.set(p.id, p)
  }
  const hostedIds = new Set(hosted?.map(m => m.id))
  // Cached/custom models can outlive their provider. Never route them elsewhere.
  const available = models.filter(m => m.id && sources.has(m.providerId)
    && (m.providerId !== GATEWAY_PROVIDER_ID || hostedIds.has(m.id)))
  return { sources, models: available }
}

export type PickerCatalog = ReturnType<typeof availableCatalog>

export function currentChoice(catalog: PickerCatalog, value: string, providerId: string, main?: ModelAssignment) {
  // A legacy caller may omit the provider. An unrelated assignment is not a fallback.
  const modelId = value || (!providerId && main?.modelId) || ''
  const sourceId = providerId || (main?.modelId === modelId && main.providerId) || ''
  const model = catalog.models.find(m => m.id === modelId && m.providerId === sourceId)
  return { modelId, providerId: sourceId, model, provider: catalog.sources.get(sourceId) }
}

export function modelName(model: ModelMeta): string {
  return model.displayAlias || model.name || model.id
}

export type ProviderCategory = 'gateway' | 'local' | 'api'

/** Keep the source visible without guessing from a custom provider's display name. */
export function providerCategory(provider: Provider): ProviderCategory {
  if (provider.id === GATEWAY_PROVIDER_ID || provider.type === 'syntee-gateway') return 'gateway'
  if (['ollama', 'lm-studio', 'llama-cpp'].includes(provider.type)
    || /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(provider.baseUrl)) return 'local'
  return 'api'
}

export function providerCategoryLabel(provider: Provider): string {
  switch (providerCategory(provider)) {
    case 'gateway': return 'Syntee Gateway'
    case 'local': return 'Локально'
    case 'api': return 'API'
  }
}

interface SourceChoice {
  kind: 'provider'
  key: string
  provider: Provider
  search: string
  count: number
}

interface ModelChoice {
  kind: 'model'
  key: string
  provider: Provider
  model: ModelMeta
  search: string
}

export type Choice = SourceChoice | ModelChoice

// Stable partition, not a sort by pin time, name or live status. Only gateway
// models can have the group's priority, even if a local ID matches a group ID.
function first<T>(items: T[], priority: (item: T) => boolean): T[] {
  const head: T[] = [], tail: T[] = []
  for (const item of items) (priority(item) ? head : tail).push(item)
  return head.concat(tail)
}

function normalize(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е')
}

export function indexChoices(catalog: PickerCatalog, groups: ReadonlySet<string>, role?: ModelRole) {
  const sources: SourceChoice[] = []
  const bySource = new Map<string, { source: SourceChoice; models: ModelChoice[] }>()
  const seen = new Set<string>()
  for (const provider of catalog.sources.values()) {
    const source: SourceChoice = {
      kind: 'provider', key: JSON.stringify([provider.id]), provider, count: 0,
      search: normalize(`${provider.name} ${provider.id} ${provider.type} ${providerCategoryLabel(provider)}`),
    }
    sources.push(source)
    bySource.set(provider.id, { source, models: [] })
  }
  for (const model of catalog.models) {
    const group = bySource.get(model.providerId)
    if (!group || (role && !matchesModelRole(model, role))) continue
    const key = modelKey(model.providerId, model.id)
    if (seen.has(key)) continue
    seen.add(key)
    const { source } = group
    group.models.push({
      kind: 'model', key, provider: source.provider, model,
      search: normalize(`${source.search} ${model.id} ${model.name} ${model.displayAlias ?? ''}`),
    })
    source.count++
  }
  const gateway = bySource.get(GATEWAY_PROVIDER_ID)
  if (gateway) gateway.models = first(gateway.models, row => groups.has(row.model.id))
  return { sources: first(sources, row => row.provider.id === GATEWAY_PROVIDER_ID), bySource }
}

export function orderChoices(
  index: ReturnType<typeof indexChoices>, providerPins: ReadonlySet<string>, modelPins: ReadonlySet<string>,
) {
  const providers = first(index.sources, row => providerPins.has(row.provider.id))
  const models = first(providers.flatMap(p => index.bySource.get(p.provider.id)!.models), row => modelPins.has(row.key))
  return { providers, models }
}

export interface Filters {
  caps: ModelCapability[]
  price: PriceFilter
}

// A provider ID alone is not a price quote. Only confirm a free tariff
// when both prices are present, including for local endpoints.
function knownFree(m: ModelMeta): boolean {
  return m.inputPrice === 0 && m.outputPrice === 0
}

export function modelFacts(m: ModelMeta): string[] {
  const facts: string[] = []
  if (Number.isFinite(m.contextWindow) && m.contextWindow > 0) {
    facts.push(`Контекст: ${m.contextWindow.toLocaleString('ru-RU')} токенов`)
  }
  if (knownFree(m)) facts.push('Бесплатно')
  else {
    const prices: string[] = []
    const price = (label: string, value?: number) => {
      if (value !== undefined && Number.isFinite(value) && value >= 0) {
        prices.push(`${label} $${value.toString().replace('.', ',')}`)
      }
    }
    price('вход', m.inputPrice)
    price('выход', m.outputPrice)
    if (prices.length) facts.push(`${prices.join(' · ')} за 1 млн токенов`)
  }
  return facts
}

export function searchChoices(
  choices: ReturnType<typeof orderChoices>, view: Choice['kind'], query: string,
  scope: string | null, filters: Filters, recent: readonly ModelRef[], pins: ReadonlySet<string>,
): Choice[] {
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean)
  const matches = (row: Choice) => terms.every(t => row.search.includes(t))
  if (view === 'provider') return choices.providers.filter(matches)
  const { caps, price } = filters
  const results = choices.models.filter(row => {
    if (scope !== null && scope !== row.provider.id) return false
    if (!matches(row) || (caps.length && !matchesCaps(row.model, caps))) return false
    return price === 'free' ? knownFree(row.model) : matchesPriceFilter(row.model, price)
  })
  if (!recent.length || terms.length || scope !== null || caps.length || price !== 'any') return results
  // Promote the last five after favorites, without duplicate, unfiltered shortcuts.
  const last = new Map(recent.map((r, i) => [modelKey(r.providerId, r.modelId), i]))
  const favorites: ModelChoice[] = [], history: ModelChoice[] = [], others: ModelChoice[] = []
  for (const row of results) {
    if (pins.has(row.key)) favorites.push(row)
    else if (last.has(row.key)) history.push(row)
    else others.push(row)
  }
  history.sort((a, b) => last.get(a.key)! - last.get(b.key)!)
  return favorites.concat(history, others)
}

// Both lists have fixed-height rows; include a small buffer on either side.
// Clamp stale offsets immediately when filtering shortens a scrolled list.
export function visibleRange(length: number, rowHeight: number, offset: number, height: number) {
  const top = Math.max(0, Math.min(offset, length * rowHeight - height))
  return {
    start: Math.max(0, Math.floor(top / rowHeight) - 5),
    end: Math.min(length, Math.ceil((top + height) / rowHeight) + 5),
  }
}

export function nextIndex(key: string, current: number, length: number, page: number): number | undefined {
  if (!length) return undefined
  switch (key) {
    case 'Home': return 0
    case 'End': return length - 1
    case 'ArrowDown': return Math.min(current + 1, length - 1)
    case 'ArrowUp': return current < 0 ? length - 1 : Math.max(current - 1, 0)
    case 'PageDown': return Math.min(current + page, length - 1)
    case 'PageUp': return Math.max(current - page, 0)
    default: return undefined
  }
}
