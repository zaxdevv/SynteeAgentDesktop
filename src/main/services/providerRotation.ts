import type Store from 'electron-store'
import type { Provider } from '../../shared/types'
import { mergeProviderRotation } from '../../shared/roundRobin'

export function persistProviderRotation(store: Store, updated: unknown): void {
  if (!Array.isArray(updated)) return
  const current = store.get('providers', []) as Provider[]
  const merged = mergeProviderRotation(current, updated as Provider[])
  if (merged !== current) store.set('providers', merged)
}
