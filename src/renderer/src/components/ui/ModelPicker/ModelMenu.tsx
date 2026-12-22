import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react'
import type { ModelRole } from '../../../../../shared/types'
import { GATEWAY_PROVIDER_ID, normalizeStatus, useGatewayModelsStore } from '../../../store/gatewayModels.store'
import { useAuthStore } from '../../../store/auth.store'
import { modelKey, useModelFavorites, useProviderFavorites, type ModelRef } from '../../../store/modelFavorites.store'
import { getBrandLogo, getProviderColor } from '../../../utils/modelFormat'
import { matchesCaps } from '../../../utils/modelFilters'
import AppIcon from '../AppIcon/AppIcon'
import BrandAvatar from '../BrandAvatar/BrandAvatar'
import ModelFilterBar, { CAP_NAMES } from '../ModelFilterBar/ModelFilterBar'
import {
  indexChoices, modelFacts, modelName, nextIndex, orderChoices, providerCategoryLabel, searchChoices, visibleRange,
  type Choice, type Filters, type PickerCatalog,
} from './modelChoices'

interface Props {
  id: string
  anchor: HTMLButtonElement
  chat: boolean
  catalog: PickerCatalog
  current: ModelRef
  missing: boolean
  loading: boolean
  error: boolean
  reload: () => void
  role?: ModelRole
  filters: Filters
  setFilters: Dispatch<SetStateAction<Filters>>
  close: (restoreFocus: boolean) => void
  onChange: (modelId: string, providerId: string) => void
}

function position(anchor: HTMLButtonElement, chat: boolean) {
  const rect = anchor.getBoundingClientRect()
  const width = Math.min(Math.max(396, rect.width), window.innerWidth - 16)
  const left = Math.max(8, Math.min(chat ? rect.right - width : rect.left, window.innerWidth - width - 8))
  const below = window.innerHeight - rect.bottom
  const up = below < 490 && rect.top > below
  const space = (up ? rect.top : below) - 12
  if (space < 260) return { width, left, top: 8, maxHeight: window.innerHeight - 16 }
  return { width, left, maxHeight: Math.min(540, space),
    ...(up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }) }
}

function Notice({ text, retry }: { text: string; retry?: () => void }) {
  return <div className="model-menu-notice" role={retry ? 'alert' : 'status'}>
    <span>{text}</span>
    {retry && <button type="button" onClick={retry}>Повторить</button>}
  </div>
}

const STATUS = { operational: 'Работает', degraded: 'Есть перебои', down: 'Недоступна', unknown: '' }

function ChoiceText({ row, recent, pinned }: { row: Choice; recent: boolean; pinned: boolean }) {
  const { provider } = row
  const model = row.kind === 'model' ? row.model : undefined
  const hosted = model?.providerId === GATEWAY_PROVIDER_ID
  const status = useGatewayModelsStore(s => hosted ? s.statusByModel[model.id] : undefined)
  const buckets = useGatewayModelsStore(s => hosted ? s.modelStatusBuckets.find(b => b.model === model.id)?.buckets : undefined)
  const title = model ? modelName(model) : provider.name || provider.id
  const source = provider.name && provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id
  const category = providerCategoryLabel(provider)
  const subtitle = row.kind === 'model'
    ? `${source} · ${row.model.id}`
    : `${category} · ${provider.id} · ${row.count} ${row.count === 1 ? 'модель' : 'моделей'}`
  const facts = model ? modelFacts(model) : []
  const caps = model?.capabilities.filter(cap => matchesCaps(model, [cap])).map(cap => CAP_NAMES[cap]).filter(Boolean) ?? []
  const health = STATUS[normalizeStatus(status)]
  const description = [title, subtitle, recent && 'Недавно использовалась', pinned && 'В избранном', health, ...facts, caps.join(', '), model?.description].filter(Boolean).join('\n')
  return (
    <span className="model-menu-content" title={description}>
      <span className="model-menu-heading">
        <strong>{title}</strong>
        {model && <small>{category}</small>}
        {pinned && <span role="img" aria-label="В избранном" title="В избранном"><AppIcon name="pin" size="xs" /></span>}
        {recent && <span role="img" aria-label="Недавно использовалась" title="Недавно использовалась"><AppIcon name="clock" size="xs" /></span>}
        {health && <small>{health}</small>}
        {buckets?.some(b => b.requests > 0) && <span className="model-menu-uptime" aria-label="Успешные запросы по часам">
          {buckets.slice(-12).map(b => <i key={b.timestamp} title={b.requests > 0 ? `${b.success} из ${b.requests}` : 'Нет запросов'}
            style={{ opacity: b.requests > 0 ? 0.25 + 0.75 * b.success / b.requests : 0.1 }} />)}
        </span>}
      </span>
      <span className="model-menu-subtitle">{subtitle}</span>
      {model && <span className="model-menu-facts">{[...facts, ...caps].join(' · ') || 'Характеристики не указаны'}</span>}
    </span>
  )
}

export default function ModelMenu({ id, anchor, chat, catalog, current, missing, loading, error, reload,
  filters, setFilters, role, onChange, close }: Props) {
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState(() => position(anchor, chat))
  const [view, setView] = useState<Choice['kind']>('model')
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [cursor, setCursor] = useState<string | null>(null)
  const [recent, setRecent] = useState<ModelRef[]>([])
  const [historyError, setHistoryError] = useState(false)
  const models = useModelFavorites()
  const providers = useProviderFavorites()
  const { load: loadModelPins } = models
  const { load: loadProviderPins } = providers
  const authUser = useAuthStore(s => s.user)
  const gateway = useGatewayModelsStore(s => s.models)
  const gatewayLoading = useGatewayModelsStore(s => s.loading)
  const gatewayError = useGatewayModelsStore(s => s.error)
  const loadGateway = useGatewayModelsStore(s => s.load)
  const hasGateway = catalog.sources.has(GATEWAY_PROVIDER_ID)
  const showGateway = !!authUser && hasGateway && (!scope || scope === GATEWAY_PROVIDER_ID)
  const isModel = view === 'model'
  const filtered = !!filters.caps.length || filters.price !== 'any'
  const focusSearch = useCallback(() => input.current?.focus({ preventScroll: true }), [])

  useLayoutEffect(() => {
    focusSearch()
    const outside = (event: Event) => {
      const target = event.target as Node
      if (!panel.current?.contains(target) && !anchor.contains(target)) close(false)
    }
    const reposition = (event: Event) => {
      if (!panel.current?.contains(event.target as Node)) setLayout(position(anchor, chat))
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('scroll', reposition, true)
    const resize = () => setLayout(position(anchor, chat))
    window.addEventListener('resize', resize)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', resize)
    }
  }, [anchor, chat, close, focusSearch])

  useEffect(() => {
    void loadModelPins()
    void loadProviderPins()
    if (!chat) return
    let active = true
    window.syntee.models.getRecent().then((refs: ModelRef[]) => {
      if (active) setRecent(refs.slice(0, 5).filter(ref => ref?.providerId && ref?.modelId))
    }).catch((err: unknown) => {
      console.error('[ModelPicker] Не удалось загрузить недавние модели', err)
      if (active) setHistoryError(true)
    })
    return () => { active = false }
  }, [chat, loadModelPins, loadProviderPins])

  const indexed = useMemo(() => indexChoices(catalog, new Set(gateway.filter(m => m.type === 'group').map(m => m.id)), role),
    [catalog, gateway, role])
  const choices = useMemo(() => orderChoices(indexed, providers.keys, models.keys), [indexed, providers.keys, models.keys])
  const filterModels = useMemo(() => choices.models.filter(r => !scope || r.provider.id === scope).map(r => r.model), [choices, scope])
  const rows = useMemo(() => searchChoices(choices, view, query, scope, filters, recent, models.keys),
    [choices, view, query, scope, filters, recent, models.keys])
  const currentKey = modelKey(current.providerId, current.modelId)
  const rowHeight = isModel ? 68 : 50
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(540)
  const active = useMemo(() => cursor === null ? -1 : rows.findIndex(row => row.key === cursor), [rows, cursor])
  const { start, end } = visibleRange(rows.length, rowHeight, scrollTop, height)
  const busy = loading || (showGateway && gatewayLoading && !rows.length)
  const blocked = loading || error

  useLayoutEffect(() => {
    const el = list.current!
    const measure = () => setHeight(el.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Track an identity, not an offset. If a pin reorders the list, Enter still
  // points at that pair. A disappeared row leaves no implicit selection.
  useLayoutEffect(() => {
    const el = list.current!
    if (active < 0) el.scrollTop = 0
    else if (active * rowHeight < el.scrollTop) el.scrollTop = active * rowHeight
    else if ((active + 1) * rowHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = (active + 1) * rowHeight - el.clientHeight
    }
    setScrollTop(el.scrollTop)
  }, [active, rows, rowHeight, height, blocked])

  function switchView(kind: Choice['kind'], source: string | null = null) {
    setView(kind)
    setScope(source)
    setQuery('')
    setCursor(null)
    focusSearch()
  }
  function choose(row: Choice) {
    if (blocked) return
    if (row.kind === 'provider') {
      switchView('model', row.provider.id)
      return
    }
    onChange(row.model.id, row.provider.id)
    if (chat) void window.syntee.models.addRecent(row.model.id, row.provider.id).catch((err: unknown) => {
      console.error('[ModelPicker] Не удалось обновить недавние модели', err)
    })
    close(true)
  }
  function pin(row: Choice) {
    if (blocked) return
    setCursor(row.key)
    focusSearch()
    if (row.kind === 'provider') void providers.toggle(row.provider.id)
    else void models.toggle({ providerId: row.provider.id, modelId: row.model.id })
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      close(true)
      return
    }
    if (event.target !== input.current || blocked) return
    const next = nextIndex(event.key, active, rows.length, Math.max(1, Math.floor(height / rowHeight)))
    if (next !== undefined) {
      event.preventDefault()
      setCursor(rows[next].key)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const row = rows[active] ?? (cursor === null && query.trim() ? rows[0] : undefined)
      if (!row || event.repeat) return
      if (event.ctrlKey) pin(row)
      else choose(row)
    }
  }
  const canReset = query.trim() || (isModel && (scope || filtered))
  const scopedName = scope ? catalog.sources.get(scope)?.name || scope : ''
  const gridId = `${id}-grid`
  const label = isModel ? 'Модели' : 'Провайдеры'
  const empty = scope && !catalog.sources.has(scope) ? 'Провайдер недоступен'
    : query.trim() ? 'Ничего не найдено' : !isModel ? 'Нет доступных провайдеров'
      : filtered ? 'Нет моделей с такими фильтрами' : 'Нет доступных моделей'
  return (
    <div id={id} ref={panel} className="model-menu" style={layout} role="dialog" aria-label="Выбор модели и провайдера"
      onKeyDown={onKeyDown} onMouseDown={event => event.stopPropagation()}>
      <div className="model-menu-top" role="group" aria-label="Показать">
        <button type="button" aria-pressed={isModel} onClick={() => switchView('model')}>Модели</button>
        <button type="button" aria-pressed={!isModel} onClick={() => switchView('provider')}>Провайдеры</button>
        <span role="status">{!blocked && `Найдено: ${rows.length}`}</span>
      </div>
      <div className="model-menu-search">
        <AppIcon name="search" size="sm" />
        <input ref={input} role="combobox" aria-expanded="true" aria-haspopup="grid" aria-controls={gridId}
          aria-label={`Поиск: ${label}`} aria-describedby={`${id}-keys`} value={query} autoComplete="off"
          aria-activedescendant={!blocked && active >= start && active < end ? `${id}-${active}` : undefined}
          placeholder={isModel ? 'Модель, ID или провайдер' : 'Название или ID провайдера'}
          onChange={e => { setQuery(e.target.value); setCursor(null) }} />
        {query && <button type="button" aria-label="Очистить поиск" onClick={() => { setQuery(''); setCursor(null); focusSearch() }}>
          <AppIcon name="x" size="sm" />
        </button>}
        {isModel && <button type="button" aria-expanded={expanded} aria-label="Фильтры: возможности и цена"
          className="model-filter-toggle" onClick={() => setExpanded(v => !v)}>
          <AppIcon name="filter" size="sm" />{filtered && <span className="model-filter-toggle-dot" />}
        </button>}
      </div>
      <div className="model-menu-extra">
        {isModel && expanded && <ModelFilterBar models={filterModels} expanded activeCaps={filters.caps} priceFilter={filters.price}
          onCapsChange={caps => { setCursor(null); setFilters(f => ({ ...f, caps })) }}
          onPriceChange={price => { setCursor(null); setFilters(f => ({ ...f, price })) }}
          resultCount={rows.length} totalCount={filterModels.length} />}
        {scope && <button className="model-menu-scope" type="button" onClick={() => switchView('model')} title="Все провайдеры">
          <span>Провайдер: {scopedName}</span><AppIcon name="x" size="xs" />
        </button>}
        {missing && <Notice text={`Текущий выбор недоступен: ${current.providerId} · ${current.modelId}`} />}
        {models.error && <Notice text={models.error} retry={models.load} />}
        {providers.error && <Notice text={providers.error} retry={providers.load} />}
        {historyError && <Notice text="Недавние модели не загружены" />}
        {(models.state === 'loading' || providers.state === 'loading') && <Notice text="Загрузка избранного…" />}
        {showGateway && !blocked && (gatewayLoading ? <Notice text="Загрузка Syntee Gateway…" />
          : gatewayError || !gateway.length ? <Notice text={gatewayError ? 'Не удалось обновить Syntee Gateway' : 'В Syntee Gateway нет моделей'}
              retry={() => void loadGateway()} /> : null)}
      </div>
      {loading && <Notice text="Загрузка каталога…" />}
      {error && <Notice text="Не удалось загрузить каталог" retry={reload} />}
      {!busy && !error && !rows.length && <div className="model-menu-empty" role="status">
        {empty}
        {canReset && <button type="button" onClick={() => {
          if (isModel) setFilters({ caps: [], price: 'any' })
          switchView(view)
        }}>Сбросить поиск и фильтры</button>}
      </div>}
      <div className="model-menu-list" ref={list} id={gridId} role="grid" aria-label={label} aria-busy={busy}
        aria-rowcount={blocked ? 0 : rows.length} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}>
        {!blocked && <div role="presentation" style={{ height: rows.length * rowHeight, position: 'relative' }}>
          {rows.slice(start, end).map((row, offset) => {
            const index = start + offset
            const { provider } = row
            const model = row.kind === 'model' ? row.model : undefined
            const selected = model ? currentKey === row.key : current.providerId === provider.id
            const pinned = model ? models.keys.has(row.key) : providers.keys.has(provider.id)
            const action = `${pinned ? 'Открепить' : 'Закрепить'} ${model ? 'модель' : 'провайдера'}`
            const ready = (model ? models : providers).state === 'ready'
            const isRecent = !!model && recent.some(r => r.modelId === model.id && r.providerId === provider.id)
            return <div key={row.key} className="model-menu-row" role="row" aria-rowindex={index + 1}
              data-active={active === index} aria-selected={selected} style={{ height: rowHeight, top: index * rowHeight }}>
              <div role="gridcell" id={`${id}-${index}`} className="model-menu-main">
                <button type="button" tabIndex={-1} onClick={() => choose(row)}>
                  <BrandAvatar logo={getBrandLogo(provider.type, model?.id ?? '', model?.name ?? '', provider.iconUrl)}
                    size={18} fallbackColor={getProviderColor(provider.id)} />
                  <ChoiceText row={row} recent={isRecent} pinned={pinned} />
                  {selected && <AppIcon name="check" size="sm" />}
                  {!model && <AppIcon name="chevronRight" size="xs" />}
                </button>
              </div>
              <div role="gridcell">
                <button type="button" className="model-menu-pin" title={`${action} (Ctrl+Enter)`} aria-pressed={pinned}
                  aria-label={`${action}: ${model ? modelName(model) : provider.name} · ${provider.id}`}
                  tabIndex={active === index ? 0 : -1} disabled={!ready} onClick={() => pin(row)}>
                  <AppIcon name="pin" size="sm" />
                </button>
              </div>
            </div>
          })}
        </div>}
      </div>
      <div className="model-menu-hint" id={`${id}-keys`}>
        <span>↑↓ список</span><span>Enter {isModel ? 'выбрать' : 'открыть'}</span><span>Ctrl+Enter закрепить / открепить</span><span>Esc закрыть</span>
      </div>
    </div>
  )
}
