import { useId, useState, useEffect } from 'react'
import {
  DELEGATED_CONCURRENCY_SETTING, DELEGATED_CONCURRENCY_MIN, DELEGATED_CONCURRENCY_MAX,
  DEFAULT_DELEGATED_CONCURRENCY, DELEGATED_PENDING_LIMIT, normalizeDelegatedConcurrency,
} from '../../../../../shared/delegatedChatsSettings'
import { useUIStore, AGENT_PANEL_WIDTH_DEFAULT, AGENT_PANEL_WIDTH_MIN } from '../../../store/ui.store'
import ResetButton from '../../ui/ResetButton/ResetButton'
import Stepper from '../../ui/Stepper/Stepper'
import Toggle from '../../ui/Toggle/Toggle'
import Select from '../../ui/Select/Select'
import { useToast } from '../../ui/Toast/Toast'
import { Field, Group, SectionTitle } from '../SettingsPrimitives'
import { getRightPanelWidthMax, type SettingsViewMode } from './settingsViewMode'
import './SettingsPreferences.css'

export function SettingsModeSwitch({ mode, onChange, disabled }: {
  mode: SettingsViewMode; onChange: (value: SettingsViewMode) => void; disabled: boolean
}) {
  const name = useId()
  return (
    <fieldset className="settings-mode" aria-label="Вид настроек" disabled={disabled}>
      {(['simple', 'detailed'] as const).map(value => (
        <label key={value} title={value === 'simple' ? 'Только основные настройки' : 'Все разделы и дополнительные параметры'}>
          <input type="radio" name={name} value={value} checked={mode === value} onChange={() => onChange(value)} />
          <span>{value === 'simple' ? 'Простой' : 'Подробный'}</span>
        </label>
      ))}
    </fieldset>
  )
}

const editor = { id: 'autosaveFiles', label: 'Автосохранение файлов', defaultValue: false,
  description: 'Редактор сохранит изменения на диск через 1,5 секунды после ввода, если нет конфликта. Иначе сохраняйте вручную (Ctrl+S).' }
const expanded = { id: 'agentPanelExpanded', label: 'Разворачивать правую панель', defaultValue: false,
  description: 'При открытии панель займёт всё окно. Выбранная ширина сохранится для обычного вида.' }
const memory = [
  { id: 'memoryEnabled', label: 'Память Syntee', description: 'Отключение не удаляет записи и не меняет выбор источников.' },
  { id: 'globalMemoryEnabled', label: 'Глобальная память', description: 'Учитывать сведения, общие для всех проектов.' },
  { id: 'projectMemoryEnabled', label: 'Память проектов', description: 'Учитывать решения и сведения текущего проекта.' },
  { id: 'chatMemoryEnabled', label: 'Память чатов', description: 'Учитывать записи отдельных чатов.' },
  { id: 'autoMemoryEnabled', label: 'Автосохранение в память', description: 'Автоматически выделять и сохранять сведения из переписки.' },
].map(item => ({ ...item, defaultValue: true }))

const imageDefaults = [
  { id: 'imageDefaultSize', label: 'Размер изображения', defaultValue: '1024x1024',
    options: ['1024x1024', '1024x1536', '1536x1024', '256x256', '512x512', '1792x1024', '1024x1792'] },
  { id: 'imageDefaultQuality', label: 'Качество изображения', defaultValue: 'standard',
    options: ['standard', 'hd', 'low', 'medium', 'high', 'auto'] },
]

const delegation = { id: DELEGATED_CONCURRENCY_SETTING, label: 'Одновременные дочерние чаты',
  keywords: ['делегирование', 'параллельность', 'очередь', 'manage_chats'] }

export const preferenceFields = [editor, expanded, { id: 'agentPanelWidth', label: 'Ширина правой панели', keywords: ['размер', 'боковая панель'] }, delegation, ...memory, ...imageDefaults]

export default function SettingsPreferences({ settings, onSet }: {
  settings: Record<string, unknown>; onSet: (key: string, value: unknown) => Promise<void>
}) {
  const toast = useToast(state => state.add)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  const [imageSettings, setImageSettings] = useState<{ defaultSize: string; defaultQuality: string } | null>(null)
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => {
    let active = true
    window.syntee.image.getSettings().then(value => {
      if (active) setImageSettings({ defaultSize: value.defaultSize || '1024x1024', defaultQuality: value.defaultQuality || 'standard' })
    }).catch(error => {
      console.error('[SettingsPreferences] image settings load', error)
      toast('Не удалось загрузить настройки генерации изображений', 'error')
    })
    return () => { active = false }
  }, [toast])

  const concurrency = normalizeDelegatedConcurrency(settings[delegation.id])
  const rawWidth = settings.agentPanelWidth
  const width = typeof rawWidth === 'number' && Number.isFinite(rawWidth) ? Math.round(rawWidth) : AGENT_PANEL_WIDTH_DEFAULT
  const max = getRightPanelWidthMax(viewport)
  const constrained = max < AGENT_PANEL_WIDTH_MIN
  const effective = Math.min(max, Math.max(AGENT_PANEL_WIDTH_MIN, width))
  const widths = new Set([effective, max])
  for (let value = AGENT_PANEL_WIDTH_MIN; value < max; value += 20) widths.add(value)

  async function save(key: string, value: boolean | number) {
    try {
      await onSet(key, value)
      if (key === 'agentPanelWidth' && typeof value === 'number') useUIStore.getState().setAgentPanelWidth(value)
      if (key === 'agentPanelExpanded') useUIStore.getState().setAgentPanelExpanded(value === true)
    } catch (error) {
      console.error('[SettingsPreferences] save', key, error)
      toast('Не удалось сохранить параметр. Повторите попытку.', 'error')
    }
  }

  async function saveImage(key: 'defaultSize' | 'defaultQuality', value: string) {
    if (!imageSettings) return
    const next = { ...imageSettings, [key]: value }
    setImageSettings(next)
    try {
      await window.syntee.image.setSettings(next)
    } catch (error) {
      setImageSettings(imageSettings)
      console.error('[SettingsPreferences] image settings save', key, error)
      toast('Не удалось сохранить настройку генерации изображений', 'error')
    }
  }

  function option({ id, label, description, defaultValue }: typeof editor) {
    const value = settings[id] === undefined ? defaultValue : settings[id] === true
    return (
      <Field key={id} id={id} label={label} description={description}>
        <Toggle aria-label={label} value={value} onChange={next => void save(id, next)} />
        <ResetButton current={value} defaultValue={defaultValue} onReset={() => void save(id, defaultValue)}
          label={`Сбросить «${label}»: ${defaultValue ? 'включить' : 'выключить'}`} />
      </Field>
    )
  }

  return (
    <>
      <SectionTitle description="Сброс рядом с изменённым параметром возвращает только его исходное значение.">Рабочая область</SectionTitle>
      <Group id="workspace-editor" icon="filePen" title="Редактор">{option(editor)}</Group>
      <Group id="workspace-panel" icon="panelRight" title="Правая панель">
        {option(expanded)}
        <Field id="agentPanelWidth" label="Ширина правой панели"
          description={`При следующем открытии в обычном виде — до ${max} пикс. в этом окне.${width !== effective ? ` Сохранено: ${width} пикс.` : ''}`}>
          <Stepper value={effective} values={[...widths].sort((a, b) => a - b)} disabled={constrained}
            onChange={value => void save('agentPanelWidth', value)} suffix="пикс." />
          <ResetButton current={width} defaultValue={AGENT_PANEL_WIDTH_DEFAULT}
            onReset={() => void save('agentPanelWidth', AGENT_PANEL_WIDTH_DEFAULT)}
            label={`Вернуть ширину правой панели: ${AGENT_PANEL_WIDTH_DEFAULT} пикс.`} />
        </Field>
      </Group>
      <Group id="workspace-delegation" icon="users" title="Делегирование">
        <Field id={delegation.id} label={delegation.label}
          description={`От ${DELEGATED_CONCURRENCY_MIN} до ${DELEGATED_CONCURRENCY_MAX} одновременно. Остальные задачи ждут в очереди. Общий лимит — ${DELEGATED_PENDING_LIMIT} задачи, включая запущенные.`}>
          <Stepper value={concurrency} min={DELEGATED_CONCURRENCY_MIN} max={DELEGATED_CONCURRENCY_MAX}
            onChange={value => void save(delegation.id, value)} />
          <ResetButton current={concurrency} defaultValue={DEFAULT_DELEGATED_CONCURRENCY}
            onReset={() => void save(delegation.id, DEFAULT_DELEGATED_CONCURRENCY)}
            label={`Вернуть число одновременных чатов: ${DEFAULT_DELEGATED_CONCURRENCY}`} />
        </Field>
      </Group>
      <Group id="workspace-memory" icon="brain" title="Память">
        {settings.memoryEnabled === false && <p className="settings-card-intro">Память выключена. Выбор источников вступит в силу после включения.</p>}
        {memory.map(option)}
      </Group>
      <Group id="workspace-image" icon="image" title="Генерация изображений" note="значения по умолчанию">
        <p className="settings-card-intro">Будут подставлены при вызове генерации, если запрос не задаёт значение сам.</p>
        {imageSettings && imageDefaults.map(setting => {
          const key = setting.id === 'imageDefaultSize' ? 'defaultSize' : 'defaultQuality'
          const current = imageSettings[key]
          return <Field key={setting.id} id={setting.id} label={setting.label}>
            <Select value={current} onChange={value => { void saveImage(key, value) }}
              options={setting.options.map(value => ({ value, label: value }))} />
            <ResetButton current={current} defaultValue={setting.defaultValue}
              onReset={() => { void saveImage(key, setting.defaultValue) }} label={`Вернуть «${setting.label}» по умолчанию`} />
          </Field>
        })}
      </Group>
    </>
  )
}
