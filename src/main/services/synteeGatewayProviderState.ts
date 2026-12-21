import type { Provider } from '../../shared/types'

export const SYNTEE_GATEWAY_REMOVED_KEY = 'synteeGatewayRemoved'

type ProviderStore = {
  get<T>(key: string, defaultValue: T): T
  set(key: string, value: unknown): void
}

export function isSynteeGatewayRemoved(store: ProviderStore): boolean {
  return Boolean(store.get<unknown>(SYNTEE_GATEWAY_REMOVED_KEY, false))
}

export function ensureSynteeGatewayProvider(store: ProviderStore, providerId: string, baseUrl: string): void {
  const providers = store.get('providers', []) as Provider[]
  if (isSynteeGatewayRemoved(store)) return

  const index = providers.findIndex(provider => provider.id === providerId)
  if (index < 0) {
    providers.push({
      id: providerId,
      type: 'syntee-gateway',
      name: 'Syntee Gateway',
      baseUrl,
      apiKey: '',
      enabled: true,
      isCustom: false,
    } as Provider)
    store.set('providers', providers)
  } else if (providers[index].baseUrl !== baseUrl) {
    providers[index] = { ...providers[index], baseUrl }
    store.set('providers', providers)
  }
}

export function removeSynteeGatewayProvider(store: ProviderStore, providerId: string): void {
  store.set(SYNTEE_GATEWAY_REMOVED_KEY, true)
  const providers = store.get('providers', []) as Provider[]
  store.set('providers', providers.filter(provider => provider.id !== providerId))
}

export function restoreSynteeGatewayProvider(store: ProviderStore, providerId: string, baseUrl: string): void {
  const providers = store.get('providers', []) as Provider[]
  const existing = providers.find(provider => provider.id === providerId)
  store.set(SYNTEE_GATEWAY_REMOVED_KEY, false)

  if (existing) {
    store.set('providers', providers.map(provider => provider.id === providerId
      ? { ...provider, baseUrl, enabled: true }
      : provider))
    return
  }

  providers.push({
    id: providerId,
    type: 'syntee-gateway',
    name: 'Syntee Gateway',
    baseUrl,
    apiKey: '',
    enabled: true,
    isCustom: false,
  } as Provider)
  store.set('providers', providers)
}
