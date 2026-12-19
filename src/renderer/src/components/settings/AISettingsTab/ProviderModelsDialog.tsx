import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { ModelMeta, Provider } from '../../../../../shared/types'
import DialogShell from './DialogShell'
import AppIcon from '../../ui/AppIcon/AppIcon'
import { GATEWAY_PROVIDER_ID, useGatewayModelsStore } from '../../../store/gatewayModels.store'

type Props = { provider: Provider; onClose: () => void; onChanged: () => Promise<void>; refreshOnOpen?: boolean }
export default function ProviderModelsDialog({ provider, onClose, onChanged, refreshOnOpen }: Props) {
  const [models, setModels] = useState<ModelMeta[]>([]),
    [query, setQuery] = useState(''),
    [newId, setNewId] = useState(''),
    [newName, setNewName] = useState(''),
    [editing, setEditing] = useState<ModelMeta | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [refresh, setRefresh] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const started = useRef(false)
  const hosted = provider.id === GATEWAY_PROVIDER_ID
  const hostedModels = useGatewayModelsStore(s => hosted ? s.models : undefined)
  const custom = provider.isCustom
  const filtered = useMemo(
    () =>
      models.filter(
        (m) =>
          m.name.toLowerCase().includes(query.toLowerCase()) ||
          m.id.toLowerCase().includes(query.toLowerCase())
      ),
    [models, query]
  )
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 42,
    overscan: 6
  })
  const load = useCallback(async () => {
    const all = (await window.syntee.models.getAll()) as ModelMeta[]
    setModels(all.filter((m) => m.providerId === provider.id))
  }, [provider.id])
  useEffect(() => {
    void load().catch((e) =>
      setError(e instanceof Error ? e.message : 'Не удалось загрузить модели')
    )
  }, [load, hostedModels])
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [query])
  const refreshModels = useCallback(async () => {
    setBusy(true)
    setRefresh('Обновление…')
    setError('')
    try {
      let count: number
      if (hosted) {
        await useGatewayModelsStore.getState().load()
        const catalog = useGatewayModelsStore.getState()
        if (catalog.error) throw new Error(catalog.error)
        count = catalog.models.length
      } else {
        const result = (await window.syntee.providers.fetchModels(provider.id)) as {
          ok: boolean
          count?: number
          error?: string
        }
        if (!result?.ok) throw new Error(result?.error || 'Не удалось обновить модели')
        count = result.count ?? 0
      }
      await load()
      await onChanged()
      setRefresh(`Получено моделей — ${count}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка обновления')
      setRefresh('')
    } finally {
      setBusy(false)
    }
  }, [provider.id, hosted, load, onChanged])
  useEffect(() => {
    if (refreshOnOpen && !started.current) {
      started.current = true
      void refreshModels()
    }
  }, [refreshOnOpen, refreshModels])
  const cancelEdit = () => {
    setEditing(null)
    setNewName('')
    setNewId('')
    setError('')
  }
  const save = async (reset = false) => {
    const id = editing?.id ?? newId.trim()
    if (!id || !custom || busy) return
    if (!editing && models.some(model => model.id === id)) {
      setError('Эта модель уже есть. Измените название с помощью карандаша.')
      setQuery(id)
      return
    }
    setBusy(true)
    setError('')
    setRefresh('')
    try {
      if (editing) {
        await window.syntee.models.setAlias(provider.id, id, reset ? '' : newName.trim())
      } else await window.syntee.models.saveCustom({
        id,
        providerId: provider.id,
        name: id,
        contextWindow: 0,
        capabilities: [],
        description: '',
        speed: 'medium'
      } as ModelMeta, newName.trim())
      cancelEdit()
      setQuery('')
      await load()
      await onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить модель')
    } finally {
      setBusy(false)
    }
  }
  const remove = async (model: ModelMeta) => {
    if (!custom || !model.isCustom || busy) return
    setBusy(true)
    setRefresh('')
    setError('')
    try {
      await window.syntee.models.deleteCustom(model.id, provider.id)
      await load()
      await onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось удалить модель')
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogShell title={`Модели · ${provider.name}`} onClose={onClose}>
      <div className="provider-dialog-content">
        <div className="provider-models-toolbar">
          <input
            className="provider-form-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск моделей"
          />
          <span>
            {filtered.length} / {models.length}
          </span>
          <button className="provider-btn" disabled={busy || !!editing} onClick={refreshModels}>
            {refresh === 'Обновление…' ? refresh : 'Обновить'}
          </button>
        </div>
        {refresh && !busy && <p role="status" className="provider-dialog-result">{refresh}</p>}
        {error && (
          <p className="provider-dialog-error" role="alert">
            {error}
          </p>
        )}
        <div className="provider-models-virtual" ref={scrollRef}
          style={{ height: `min(48vh, ${Math.min(420, Math.max(100, models.length * 42 + 2))}px)` }}>
          {filtered.length ? (
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
              {virtualizer.getVirtualItems().map((item) => {
                const model = filtered[item.index]
                return (
                  <div
                    key={`${model.providerId}:${model.id}`}
                    className="provider-model-row"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      transform: `translateY(${item.start}px)`,
                      height: item.size,
                      width: '100%'
                    }}
                  >
                    <span className="provider-model-name" title={model.id}>
                      {model.name} {model.id !== model.name && <small>{model.id}</small>}
                    </span>
                    {custom && (
                      <button className="provider-model-edit" title="Изменить название" disabled={busy}
                        aria-label={`Изменить название ${model.name}`}
                        onClick={() => {
                          setEditing(model)
                          setNewName(model.name)
                          setRefresh('')
                          setError('')
                        }}>
                        <AppIcon name="edit" size="sm" />
                      </button>
                    )}
                    {custom && model.isCustom && (
                      <button
                        className="provider-model-remove"
                        disabled={busy || !!editing}
                        onClick={() => void remove(model)}
                        aria-label={`Удалить ${model.name}`}
                      >
                        ×
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="provider-dialog-empty">
              {busy ? 'Загрузка…' : models.length ? 'Совпадений не найдено.' : 'Моделей пока нет. Обновите список.'}
            </p>
          )}
        </div>
        {custom && (
          <>
            {editing && <p className="provider-dialog-hint provider-edit-id">ID для API · {editing.id}</p>}
            <form className="provider-model-add" onSubmit={e => { e.preventDefault(); void save() }}
              onKeyDown={e => {
                if (editing && e.key === 'Escape') { e.stopPropagation(); cancelEdit() }
              }}>
              {!editing && (
                <input className="provider-form-input" value={newId} onChange={e => setNewId(e.target.value)}
                  aria-label="ID новой модели" placeholder="ID новой модели" spellCheck={false} maxLength={1024} />
              )}
              <input key={editing?.id ?? ''} autoFocus={!!editing} className="provider-form-input" value={newName}
                aria-label="Своё название" placeholder={editing ? 'Название в Syntee' : 'Название · необязательно'}
                maxLength={120} onChange={e => setNewName(e.target.value)} onFocus={e => editing && e.target.select()} />
              {editing?.displayAlias && (
                <button type="button" className="provider-btn" disabled={busy} onClick={() => void save(true)}>Сбросить</button>
              )}
              <button type="submit" className="provider-btn provider-btn--save"
                disabled={busy || (editing ? !newName.trim() : !newId.trim())}>
                {editing ? 'Сохранить' : 'Добавить'}
              </button>
              {editing && <button type="button" className="provider-btn" disabled={busy} onClick={cancelEdit}>Отмена</button>}
            </form>
          </>
        )}
      </div>
    </DialogShell>
  )
}
