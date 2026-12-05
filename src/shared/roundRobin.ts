import type { Provider } from './types'

export function providerApiKeys(provider: Pick<Provider, 'apiKey' | 'apiKeys'>): string[] {
  const keys = [...new Set((provider.apiKeys ?? []).map(key => key.trim()).filter(Boolean))]
  const legacy = provider.apiKey?.trim()
  return keys.length ? keys : legacy ? [legacy] : []
}

/** Worker snapshots may predate settings edits. Only merge the cursor. */
export function mergeProviderRotation(current: Provider[], updated: Provider[]): Provider[] {
  let changed = false
  const byId = new Map(updated.map(provider => [provider.id, provider]))
  const merged = current.map(provider => {
    const previous = byId.get(provider.id)
    if (!previous || previous.baseUrl !== provider.baseUrl || previous.rrIndex === provider.rrIndex
      || !Number.isSafeInteger(previous.rrIndex)) return provider
    const keys = providerApiKeys(provider)
    const previousKeys = providerApiKeys(previous)
    if (keys.length < 2 || keys.length !== previousKeys.length || keys.some((key, index) => key !== previousKeys[index])) return provider
    changed = true
    return { ...provider, rrIndex: previous.rrIndex }
  })
  return changed ? merged : current
}

/**
 * Round-robin: возвращает следующий ключ провайдера и обновляет индекс.
 * Мутирует список на месте — вызывающий код сохраняет в store.
 * Если apiKeys пустой — возвращает apiKey (основной ключ).
 */
export function getNextApiKey(providers: Provider[], providerId: string): {
  key: string
  updatedProviders: Provider[]
} {
  const list = providers.map(p => ({ ...p }))
  const idx = list.findIndex(p => p.id === providerId)
  if (idx < 0) return { key: '', updatedProviders: list }

  const p = list[idx]
  const keys = providerApiKeys(p)

  // Нет доп. ключей — возвращаем основной
  if (keys.length === 0) return { key: '', updatedProviders: list }
  if (keys.length === 1) return { key: keys[0], updatedProviders: list }

  // Round-robin
  const index = p.rrIndex ?? 0
  const current = Number.isSafeInteger(index) && index >= 0 ? index % keys.length : 0
  list[idx] = { ...p, rrIndex: (current + 1) % keys.length }
  return { key: keys[current], updatedProviders: list }
}
