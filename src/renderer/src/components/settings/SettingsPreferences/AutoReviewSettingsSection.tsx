import { useState, useEffect } from 'react'
import { useToast } from '../../ui/Toast/Toast'
import Toggle from '../../ui/Toggle/Toggle'
import Stepper from '../../ui/Stepper/Stepper'
import { Field, Group } from '../SettingsPrimitives'
import type { AssistantsSettings } from '../../../../../shared/assistants'
import { AUTO_REVIEW_MAX_PASSES, normalizeAutoReviewSettings } from '../../../../../shared/assistants'

export default function AutoReviewSettingsSection() {
  const toast = useToast(state => state.add)
  const [settings, setSettings] = useState<AssistantsSettings | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    window.syntee.assistants.getSettings().then(next => {
      if (active) setSettings(next)
    }).catch(error => {
      console.error('[AutoReviewSettingsSection] load', error)
      toast('Не удалось загрузить настройки автопроверки', 'error')
    })
    return () => { active = false }
  }, [toast])

  async function update(enabled: boolean, maxPasses: number) {
    if (!settings || saving) return
    setSaving(true)
    try {
      const next = { enabled, maxPasses }
      const persisted = await window.syntee.assistants.updateSettings({ autoReview: next })
      setSettings(persisted)
    } catch (error) {
      console.error('[AutoReviewSettingsSection] save', error)
      toast('Не удалось сохранить автопроверку. Повторите попытку.', 'error')
    } finally {
      setSaving(false)
    }
  }

  const review = normalizeAutoReviewSettings(settings?.autoReview)
  const disabled = !settings || saving || !settings.enabled

  return (
    <>
      <Group id="settings-auto-review" icon="compass" title="Автопроверка"
        note={!settings ? 'Загрузка…' : !settings.enabled ? 'Нужны мини-агенты' : review.enabled ? 'Включена' : 'Выключена'}>
        <Field id="auto-review-enabled" label="Проверять результат перед ответом"
          description="Основная модель сверит ответ с задачей и результатами инструментов. Она может исправить текст и точечно поправить уже изменённые файлы. Это требует дополнительных токенов.">
          <Toggle aria-label="Автопроверка" value={review.enabled} disabled={disabled}
            onChange={enabled => void update(enabled, review.maxPasses)} />
        </Field>
        <Field id="auto-review-passes" label="Максимум проходов"
          description={`От 1 до ${AUTO_REVIEW_MAX_PASSES}. Сначала проверяется результат, затем исправления; проверка может закончиться раньше.`}>
          <Stepper value={review.maxPasses} min={1} max={AUTO_REVIEW_MAX_PASSES}
            disabled={disabled || !review.enabled}
            onChange={maxPasses => void update(review.enabled, maxPasses)} />
        </Field>
        {!settings?.enabled && <p className="settings-card-intro">Включите мини-агентов, чтобы управлять автопроверкой.</p>}
        <p className="settings-card-intro">Для обычных задач агента, без режима плана, активной цели и оркестрации. Проверка не повторяет команды и внешние действия. Её можно прервать кнопкой «Стоп».</p>
      </Group>
    </>
  )
}
