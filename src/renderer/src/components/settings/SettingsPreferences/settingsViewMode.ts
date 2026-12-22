export type SettingsViewMode = 'simple' | 'detailed'
export const SETTINGS_VIEW_MODE_KEY = 'settingsViewMode'

// Статус моделей и диагностика нужны в подробном виде. Подключения и
// автопроверка живут в разных вкладках и нужны в обоих режимах. Раздел
// мини-агентов остаётся доступен в простом режиме как путь к Persistence.
const basicSections = new Set(['general', 'profile', 'appearance', 'ai', 'assistants', 'autoReview', 'security', 'voice', 'notifications', 'preferences'])

export function resolveSettingsViewMode(value: unknown): SettingsViewMode {
  return value === 'detailed' ? 'detailed' : 'simple'
}

export async function persistSettingsViewMode(
  mode: SettingsViewMode,
  save: (key: string, value: SettingsViewMode) => Promise<void>,
): Promise<void> {
  await save(SETTINGS_VIEW_MODE_KEY, mode)
}

export function filterSettingsGroupsForMode<T extends { id: string }>(
  groups: { title: string; items: T[] }[], mode: SettingsViewMode,
) {
  if (mode === 'detailed') return groups
  return groups.map(group => ({ ...group, items: group.items.filter(item => basicSections.has(item.id)) }))
    .filter(group => group.items.length > 0)
}

export function filterSettingsFieldsForMode<T extends { section: string; detailedOnly?: boolean }>(
  fields: T[], mode: SettingsViewMode,
) {
  return mode === 'detailed' ? fields : fields.filter(field => basicSections.has(field.section) && !field.detailedOnly)
}

// Внешние ссылки приходят и из Spotlight, и из плагинов. Не записываем
// временный fallback в nav.store, пока загружаются настройки и плагины.
export function resolveVisibleSettingsSection(requested: string, visibleIds: ReadonlySet<string>, preserveUnknown = false): string {
  if (requested === 'providers' || requested === 'models') return 'ai'
  if (requested === 'auto-review') return 'autoReview'
  const id = requested === 'memory' ? 'preferences' : requested
  if (preserveUnknown && id !== 'general') return id
  return visibleIds.has(id) ? id : 'general'
}

export function searchText(value: string): string {
  return value.trim().toLowerCase().replace(/ё/g, 'е')
}

// Те же границы, что и у RightPanel.getMaxWidth. Пересчёт при изменении
// окна только для отображения: не затираем выбранную пользователем ширину.
export function getRightPanelWidthMax(windowWidth: number): number {
  if (windowWidth < 900) return Math.floor(windowWidth * 0.5)
  if (windowWidth < 1200) return Math.floor(windowWidth * 0.55)
  return Math.min(Math.floor(windowWidth * 0.6), 1600)
}
