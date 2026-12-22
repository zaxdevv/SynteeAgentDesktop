import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ModelAssignment, ModelCapability, ModelMeta, ModelRole, Provider } from '../../../../../shared/types'
import { getBrandLogo, getProviderColor } from '../../../utils/modelFormat'
import { useAuthStore } from '../../../store/auth.store'
import { useGatewayModelsStore, GATEWAY_PROVIDER_ID } from '../../../store/gatewayModels.store'
import AppIcon from '../AppIcon/AppIcon'
import BrandAvatar from '../BrandAvatar/BrandAvatar'
import ModelMenu from './ModelMenu'
import { availableCatalog, currentChoice, modelName, providerCategoryLabel, type Filters } from './modelChoices'
import './ModelPicker.css'

interface ModelPickerProps {
  value: string
  providerId: string
  onChange: (modelId: string, providerId: string) => void
  filterCaps?: ModelCapability[]
  filterRole?: ModelRole
  placeholder?: string
  sharedModels?: ModelMeta[]
  sharedProviders?: Provider[]
  chat?: boolean
}

interface Snapshot {
  models: ModelMeta[]
  providers: Provider[]
  main?: ModelAssignment
  loading: boolean
  error: boolean
}

// Only the trigger needs data while closed. In particular, mounting a whole
// settings page of shared pickers must not load preferences or build N indexes.
function usePickerCatalog({ sharedModels, sharedProviders, chat, providerId }: ModelPickerProps) {
  const shared = !!sharedModels && !!sharedProviders
  const needsMain = !!chat && !providerId
  const hosted = useGatewayModelsStore(s => s.models)
  const signedIn = useAuthStore(s => !!s.user)
  const [snapshot, setSnapshot] = useState<Snapshot>({ models: [], providers: [], loading: !shared, error: false })
  const generation = useRef(0)
  const reload = useCallback(async () => {
    if (shared) return
    const request = ++generation.current
    setSnapshot(prev => ({ ...prev, loading: true, error: false }))
    try {
      const [models, providers, assignments] = await Promise.all([
        sharedModels ?? window.syntee.models.getAll() as Promise<ModelMeta[]>,
        sharedProviders ?? window.syntee.providers.getAll() as Promise<Provider[]>,
        needsMain ? window.syntee.models.getAssignments() as Promise<ModelAssignment[]> : [],
      ])
      if (request !== generation.current) return
      if (!Array.isArray(models) || !Array.isArray(providers)) throw new TypeError('Некорректный каталог моделей')
      setSnapshot({ models, providers, main: assignments.find(a => a.role === 'main'), loading: false, error: false })
    } catch (error) {
      if (request !== generation.current) return
      console.error('[ModelPicker] Не удалось обновить каталог', error)
      setSnapshot(prev => ({ ...prev, loading: false, error: true }))
    }
  }, [shared, sharedModels, sharedProviders, needsMain])

  useEffect(() => {
    if (shared) return
    // Subscribe before reading the cache. Ignore late replies after unmount,
    // catalog replacement or a more recent refresh.
    let cancelled = false
    window.queueMicrotask(() => { if (!cancelled) void reload() })
    const offCatalog = window.syntee.on('providers:catalogChanged', reload)
    const offLocal = window.syntee.on('providers:lmStudioChanged', reload)
    return () => {
      cancelled = true
      generation.current = generation.current + 1
      offCatalog()
      offLocal()
    }
  }, [shared, reload, hosted, signedIn])

  const models = sharedModels ?? snapshot.models
  const providers = sharedProviders ?? snapshot.providers
  const catalog = useMemo(() => availableCatalog(models, providers, signedIn ? hosted : null),
    [models, providers, signedIn, hosted])
  return { catalog, reload, main: needsMain ? snapshot.main : undefined,
    loading: !shared && snapshot.loading, error: !shared && snapshot.error }
}

export default function ModelPicker(props: ModelPickerProps) {
  // filterCaps seeds a removable filter, not a permanent constraint. Only
  // changing the defaults (not passing a new array) resets local edits.
  return <PickerControl key={props.filterCaps?.join(',') ?? ''} {...props} />
}

function PickerControl(props: ModelPickerProps) {
  const { value, providerId, onChange, filterCaps, filterRole, placeholder, chat } = props
  const trigger = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const menuId = useId()
  const open = anchor !== null
  const { catalog, main, loading, error, reload } = usePickerCatalog(props)
  const [filters, setFilters] = useState<Filters>({ caps: filterCaps ?? [], price: 'any' })

  const current = useMemo(() => currentChoice(catalog, value, providerId, main), [catalog, value, providerId, main])
  const { model, provider, modelId } = current
  const gatewayLoading = useGatewayModelsStore(s => s.loading)
  const missing = !!modelId && !model && !loading && !error && !(provider?.id === GATEWAY_PROVIDER_ID && gatewayLoading)
  const label = model ? modelName(model) : modelId || placeholder || 'Выберите модель'
  const providerLabel = provider ? `${provider.name || provider.id} (${providerCategoryLabel(provider)})` : current.providerId
  const title = [label, providerLabel, model && model.id !== label ? model.id : '', missing && 'Модель недоступна'].filter(Boolean).join(' · ')
  const close = useCallback((restoreFocus: boolean) => {
    setAnchor(null)
    if (restoreFocus) trigger.current?.focus({ preventScroll: true })
  }, [])
  const show = () => {
    // Provider saves are not guaranteed to emit catalogChanged. Read the local
    // snapshot on open, in addition to listening for removal and restore events.
    if (!loading) void reload()
    setAnchor(trigger.current)
  }

  return (
    <div className="model-picker">
      <button ref={trigger} type="button" className="model-picker-btn" title={title}
        aria-label={`Выбрать модель: ${title}`} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open ? menuId : undefined} onClick={() => open ? close(true) : show()}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            show()
          }
        }}>
        {provider && <BrandAvatar size={chat ? 14 : 18} fallbackColor={getProviderColor(provider.id)}
          logo={getBrandLogo(provider.type, modelId, model?.name ?? '', provider.iconUrl)} />}
        <span className="model-picker-label">{label}</span>
        {(missing || error) && <AppIcon name="alertCircle" size="xs" />}
        <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />
      </button>
      {open && anchor && createPortal(
        <ModelMenu id={menuId} anchor={anchor} chat={!!chat} catalog={catalog} current={current}
          loading={loading} error={error} reload={reload} missing={missing} role={filterRole}
          filters={filters} setFilters={setFilters} close={close} onChange={onChange} />,
        document.body,
      )}
    </div>
  )
}
