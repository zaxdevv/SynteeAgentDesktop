import { create } from 'zustand'

export interface ModelRef {
  providerId: string
  modelId: string
}

// IDs can contain separators (including ':' and '/'). Never key a model by id alone.
export function modelKey(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId])
}

const MODEL_KEY = 'modelPickerPinnedModels'
const PROVIDER_KEY = 'modelPickerPinnedProviders'

interface Favorites<T> {
  keys: ReadonlySet<string>
  state: 'idle' | 'loading' | 'ready' | 'saving' | 'error'
  error: string | null
  load: () => Promise<void>
  toggle: (item: T) => Promise<void>
}

// Independent locks: a slow/failed provider preference never blocks model pins.
// Only publish confirmed writes. After a failed write, re-read before allowing
// another toggle (the remote result of the previous operation may be unknown).
function makeFavorites<T>(
  label: string,
  read: () => Promise<Set<string>>,
  write: (item: T, previous: ReadonlySet<string>) => Promise<Set<string>>,
) {
  return create<Favorites<T>>((set, get) => {
    let loadPromise: Promise<void> | null = null
    let writeQueue = Promise.resolve()
    async function run(state: 'loading' | 'saving', work: () => Promise<Set<string>>) {
      set({ state, error: null })
      try {
        const keys = await work()
        set({ keys, state: 'ready' })
      } catch (error) {
        const action = state === 'saving' ? 'сохранить' : 'загрузить'
        const message = `Не удалось ${action} закрепления ${label}.`
        console.error('[ModelFavorites]', message, error)
        set({ state: 'error', error: message })
      }
    }
    function ensureLoaded(): Promise<void> {
      const { state } = get()
      if (state === 'ready' || state === 'saving') return Promise.resolve()
      if (loadPromise) return loadPromise
      const pending = run('loading', read)
      loadPromise = pending.finally(() => {
        if (loadPromise === tracked) loadPromise = null
      })
      const tracked = loadPromise
      return tracked
    }
    return {
      keys: new Set<string>(), state: 'idle', error: null,
      async load() {
        await ensureLoaded()
      },
      async toggle(item) {
        await get().load()
        writeQueue = writeQueue.then(async () => {
          // A write queued behind a failed write must re-read before applying its
          // own toggle; the failed write may have reached storage despite rejection.
          if (get().state !== 'ready') await ensureLoaded()
          const { keys, state } = get()
          if (state === 'ready') await run('saving', () => write(item, keys))
        })
        await writeQueue
      },
    }
  })
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function modelKeys(value: unknown): Set<string> {
  if (!Array.isArray(value)) throw new TypeError('Некорректный список моделей')
  const keys = new Set<string>()
  for (const item of value) {
    if (isId(item?.providerId) && isId(item?.modelId)) keys.add(modelKey(item.providerId, item.modelId))
  }
  return keys
}

// Read existing model pins until the first explicit edit. An empty saved
// list is intentional and must not bring the legacy favorites back.
export const useModelFavorites = makeFavorites<ModelRef>(
  'моделей',
  async () => {
    const value: unknown = await window.syntee.settings.get(MODEL_KEY)
    if (value !== undefined && value !== null) return modelKeys(value)
    return modelKeys(await window.syntee.models.getPinned())
  },
  async ({ modelId, providerId }, previous) => {
    const next = new Set(previous)
    const key = modelKey(providerId, modelId)
    if (!next.delete(key)) next.add(key)
    const refs = [...next].map(serialized => {
      const [savedProviderId, savedModelId] = JSON.parse(serialized) as [string, string]
      return { providerId: savedProviderId, modelId: savedModelId }
    })
    await window.syntee.settings.set(MODEL_KEY, refs)
    return next
  },
)

// Store IDs only, never provider records. Do not reconcile against the current
// catalog: a disabled/temporarily missing provider may return after a restart.
export const useProviderFavorites = makeFavorites<string>(
  'провайдеров',
  async () => {
    const value: unknown = await window.syntee.settings.get(PROVIDER_KEY) ?? []
    if (!Array.isArray(value)) throw new TypeError('Некорректный список провайдеров')
    return new Set(value.filter(isId))
  },
  async (id, previous) => {
    const next = new Set(previous)
    if (!next.delete(id)) next.add(id)
    await window.syntee.settings.set(PROVIDER_KEY, [...next])
    return next
  },
)
