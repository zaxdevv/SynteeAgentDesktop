import { useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import type { ExtensionScope, Project, SkillState } from '@shared/types'
import { buildSkillTree, type SkillTreeFolder, type SkillWithState } from '@shared/skillsTree'
import { useExtensionsStore } from '../../../store/extensions.store'
import AppIcon from '../AppIcon/AppIcon'
import ExtListToolbar from './ExtListToolbar'
import ScopeSelector, { scopeLabel } from './ScopeSelector'
import './SkillsInstalledList.css'
import './SkillsInstalledList.enhanced.css'

type Filter = 'all' | 'enabled' | 'disabled' | 'builtin' | 'user' | 'project'
const EXPANSION_KEY = 'syntee.skills.tree.expanded.v1'

const SOURCE_LABELS = {
  builtin: 'Встроенный источник',
  user: 'Личный источник',
  project: 'Источник проекта',
} as const

function readExpanded(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(EXPANSION_KEY) ?? '{}') ?? {} } catch { return {} }
}

function SkillCheck({ checked, mixed, disabled, label, onChange }: {
  checked: boolean; mixed?: boolean; disabled: boolean; label: string; onChange: () => void
}) {
  return (
    <button type="button" role="checkbox" aria-checked={mixed ? 'mixed' : checked}
      aria-label={label} title={label} disabled={disabled} onClick={onChange}
      className={`skill-tree-check${checked || mixed ? ' skill-tree-check--on' : ''}`}>
      {(checked || mixed) && <AppIcon name={mixed ? 'minus' : 'check'} size="xs" />}
    </button>
  )
}

export default function SkillsInstalledList({ projectId, projects, onBrowseCatalog }: {
  projectId?: string; projects: Project[]; onBrowseCatalog: () => void
}) {
  const skills = useExtensionsStore(s => s.skills)
  const loading = useExtensionsStore(s => s.skillsLoading)
  const loadError = useExtensionsStore(s => s.skillsError)
  const setSkillState = useExtensionsStore(s => s.setSkillState)
  const setFolderState = useExtensionsStore(s => s.setSkillFolderState)
  const reload = useExtensionsStore(s => s.reloadSkills)
  const [expanded, setExpanded] = useState(readExpanded)
  const [detail, setDetail] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [activeItem, setActiveItem] = useState<string | null>(null)
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const tree = useMemo(() => buildSkillTree(skills), [skills])
  const q = search.trim().toLowerCase()
  const enabledCount = skills.filter(s => s.state.enabled).length
  const sourceCounts = useMemo(() => ({
    builtin: skills.filter(s => s.source === 'builtin').length,
    user: skills.filter(s => s.source === 'user').length,
    project: skills.filter(s => s.source === 'project').length,
  }), [skills])

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : 'Не удалось обновить скиллы') }
    finally { setBusy(false) }
  }
  const toggleFolder = (node: SkillTreeFolder) => {
    const value = !(expanded[node.key] ?? node.folderPath.split('/').length <= 1)
    const next = { ...expanded, [node.key]: value }
    setExpanded(next)
    try { localStorage.setItem(EXPANSION_KEY, JSON.stringify(next)) } catch { /* Storage unavailable. */ }
  }
  const changeFolder = (node: SkillTreeFolder, patch: Partial<SkillState>) => setFolderState({
    source: node.source, projectId: node.projectId, folderPath: node.folderPath, patch,
  })
  const visibleIds = useMemo(() => new Set(skills.filter(skill => {
    if (q && !`${skill.name} ${skill.description} ${skill.relativePath ?? ''} ${skill.filePath} ${SOURCE_LABELS[skill.source]}`.toLowerCase().includes(q)) return false
    if (filter === 'enabled') return skill.state.enabled
    if (filter === 'disabled') return !skill.state.enabled
    return filter === 'all' || skill.source === filter
  }).map(s => s.id)), [skills, q, filter])
  const folderOpen = (node: SkillTreeFolder) => !!q || filter !== 'all' || (expanded[node.key] ?? node.folderPath.split('/').length <= 1)
  const navigationItems = useMemo(() => {
    const items: string[] = []
    const visit = (node: SkillTreeFolder) => {
      if (!node.descendants.some(s => visibleIds.has(s.id))) return
      items.push(`folder:${node.key}`)
      const open = !!q || filter !== 'all' || (expanded[node.key] ?? node.folderPath.split('/').length <= 1)
      if (!open) return
      node.skills.filter(s => visibleIds.has(s.id)).forEach(s => items.push(`skill:${s.id}`))
      node.children.forEach(visit)
    }
    tree.forEach(visit)
    return items
  }, [tree, visibleIds, q, filter, expanded])
  const disabled = busy || loading
  const focusTreeItem = (itemKey: string) => {
    setActiveItem(itemKey)
    itemRefs.current[itemKey]?.focus()
  }
  const handleTreeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, itemKey: string, isFolder: boolean, isOpen: boolean, toggle: () => void) => {
    const index = navigationItems.indexOf(itemKey)
    if (index < 0 || navigationItems.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex = Math.max(0, Math.min(navigationItems.length - 1, index + direction))
      focusTreeItem(navigationItems[nextIndex])
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      focusTreeItem(navigationItems[event.key === 'Home' ? 0 : navigationItems.length - 1])
    } else if (isFolder && event.key === 'ArrowRight' && !isOpen) {
      event.preventDefault()
      toggle()
    } else if (event.key === 'ArrowLeft' && isFolder && isOpen) {
      event.preventDefault()
      toggle()
    } else if (event.key === 'ArrowLeft' && !isFolder) {
      event.preventDefault()
      const parentIndex = navigationItems.slice(0, index).map((key, itemIndex) => key.startsWith('folder:') ? itemIndex : -1).filter(itemIndex => itemIndex >= 0).pop()
      if (parentIndex !== undefined) focusTreeItem(navigationItems[parentIndex])
    } else if (event.key === 'ArrowRight' && isFolder && isOpen) {
      event.preventDefault()
      const childKey = navigationItems[index + 1]
      if (childKey && childKey !== itemKey) focusTreeItem(childKey)
    }
  }
  const openFolder = async (path?: string) => {
    if (path) {
      const error = await window.syntee.shell.openPath(path)
      if (error) throw new Error(error)
    }
  }
  const scopeText = (node: SkillTreeFolder) => {
    const scopes = node.descendants.map(s => JSON.stringify(s.state.scope))
    return scopes.every(s => s === scopes[0]) ? scopeLabel(node.descendants[0].state.scope) : 'разные области'
  }

  const renderSkill = (skill: SkillWithState, depth: number) => {
    const itemKey = `skill:${skill.id}`
    const relativePath = skill.relativePath ?? skill.filePath
    return (
      <div key={skill.id} className={`skill-tree-leaf${skill.state.enabled ? ' skill-tree-leaf--enabled' : ''}`} role="listitem" data-active={activeItem === itemKey || undefined}>
        <div className="skill-tree-row" style={{ '--skill-depth': depth } as CSSProperties}>
          <span className="skill-tree-spacer" />
          <SkillCheck checked={skill.state.enabled} disabled={disabled}
            label={`${skill.state.enabled ? 'Выключить' : 'Включить'} ${skill.name}`}
            onChange={() => { void run(() => setSkillState(skill.id, { ...skill.state, enabled: !skill.state.enabled }, skill.source)) }} />
          <AppIcon name="puzzle" size="sm" tone={skill.state.enabled ? 'accent' : 'muted'} />
          <button
            type="button"
            ref={element => { itemRefs.current[itemKey] = element }}
            id={itemKey}
            className="skill-tree-main"
            aria-expanded={detail === skill.id}
            aria-label={`${skill.name}. ${SOURCE_LABELS[skill.source]}. ${skill.state.enabled ? 'Включен' : 'Выключен'}`}
            onFocus={() => setActiveItem(itemKey)}
            onKeyDown={event => handleTreeKeyDown(event, itemKey, false, false, () => undefined)}
            onClick={() => setDetail(detail === skill.id ? null : skill.id)}
          >
            <span className="skill-tree-name">{skill.name}</span>
            <span className="skill-tree-description">{skill.description || 'Без описания'}</span>
            <span className="skill-tree-meta">
              <span>{SOURCE_LABELS[skill.source]}</span>
              <span className="skill-tree-meta-separator" aria-hidden="true">·</span>
              <span className="skill-tree-path-inline" title={skill.filePath}>{relativePath}</span>
              <span className={`skill-tree-state${skill.state.enabled ? ' skill-tree-state--enabled' : ''}`}>{skill.state.enabled ? 'Включен' : 'Выключен'}</span>
            </span>
          </button>
          <span className="skill-tree-scope">{scopeLabel(skill.state.scope)}</span>
          <button type="button" className="skill-tree-icon-btn" title="Подробнее" aria-label={`Подробнее о ${skill.name}`}
            onClick={() => setDetail(detail === skill.id ? null : skill.id)}>
            <AppIcon name={detail === skill.id ? 'chevronUp' : 'info'} size="xs" />
          </button>
        </div>
        {detail === skill.id && (
          <div className="skill-tree-details">
            <ScopeSelector scope={skill.state.scope} projects={projects} currentProjectId={projectId}
              disabled={disabled} onChange={(scope: ExtensionScope) => { void run(() => setSkillState(skill.id, { ...skill.state, scope }, skill.source)) }} />
            <div className="skill-tree-path" title={skill.filePath}>
              <span className="skill-tree-path-label">Полный путь</span>
              <span>{skill.filePath}</span>
            </div>
            <div className="ext-instructions-box">{skill.instructions}</div>
            <button type="button" className="ext-action-btn" disabled={disabled} onClick={() => { void run(() => window.syntee.shell.showItemInFolder(skill.filePath)) }}>
              <AppIcon name="folder" size="xs" /> Показать файл
            </button>
          </div>
        )}
      </div>
    )
  }

  const renderFolder = (node: SkillTreeFolder, depth: number): JSX.Element | null => {
    if (!node.descendants.some(s => visibleIds.has(s.id))) return null
    const count = node.descendants.filter(s => s.state.enabled).length
    const all = count === node.descendants.length
    const mixed = count > 0 && !all
    const open = folderOpen(node)
    const itemKey = `folder:${node.key}`
    const scope = node.descendants[0].state.scope
    return (
      <div className={`skill-tree-folder${depth === 0 ? ' skill-tree-root' : ''}`} key={node.key} role="listitem" data-active={activeItem === itemKey || undefined}>
        <div className="skill-tree-row skill-tree-row--folder" style={{ '--skill-depth': depth } as CSSProperties}>
          <button type="button" className="skill-tree-icon-btn" onClick={() => toggleFolder(node)} aria-expanded={open}
            aria-label={`${open ? 'Свернуть' : 'Раскрыть'} ${node.name}`}>
            <AppIcon name={open ? 'chevronDown' : 'chevronRight'} size="xs" />
          </button>
          <SkillCheck checked={all} mixed={mixed} disabled={disabled}
            label={`${all ? 'Выключить' : 'Включить'} все скиллы в ${node.name}`}
            onChange={() => { void run(() => changeFolder(node, { enabled: !all })) }} />
          <AppIcon name="folder" size="sm" tone={count ? 'accent' : 'muted'} />
          <button
            type="button"
            ref={element => { itemRefs.current[itemKey] = element }}
            id={itemKey}
            className="skill-tree-main"
            title={node.filePath}
            aria-label={`${node.name}. ${SOURCE_LABELS[node.source]}. ${count} из ${node.descendants.length} включено`}
            onFocus={() => setActiveItem(itemKey)}
            onKeyDown={event => handleTreeKeyDown(event, itemKey, true, open, () => toggleFolder(node))}
            onClick={() => toggleFolder(node)}
          >
            <span className="skill-tree-name">{node.name}</span>
            <span className="skill-tree-meta">
              <span>{SOURCE_LABELS[node.source]}</span>
              {node.filePath && <><span className="skill-tree-meta-separator" aria-hidden="true">·</span><span className="skill-tree-path-inline" title={node.filePath}>{node.filePath}</span></>}
            </span>
          </button>
          <span className={`skill-tree-count${count ? ' skill-tree-count--active' : ''}`} title="Включено / всего скиллов, включая вложенные папки">{count} / {node.descendants.length}</span>
          <span className="skill-tree-scope">{scopeText(node)}</span>
          <button type="button" className="skill-tree-icon-btn" title="Настройки всей папки" aria-label={`Настройки папки ${node.name}`}
            aria-expanded={detail === node.key} onClick={() => setDetail(detail === node.key ? null : node.key)}>
            <AppIcon name="settings" size="xs" />
          </button>
        </div>
        {detail === node.key && (
          <div className="skill-tree-details">
            <p className="skill-tree-hint">Настройки применяются ко всей папке, включая вложенные и новые скиллы. После этого отдельные скиллы можно переключать независимо.</p>
            {scopeText(node) === 'разные области' && <p className="skill-tree-hint">Сейчас области различаются. Выбор ниже установит одну область для всей папки.</p>}
            <ScopeSelector scope={scope} projects={projects} currentProjectId={projectId} disabled={disabled}
              onChange={scope => { void run(() => changeFolder(node, { scope })) }} />
            <div className="skill-tree-path">{node.filePath}</div>
            <button className="ext-action-btn" disabled={disabled || !node.filePath} onClick={() => { void run(() => openFolder(node.filePath)) }}>
              <AppIcon name="folder" size="xs" /> Открыть папку
            </button>
          </div>
        )}
        {open && <div className="skill-tree-children" role="list" aria-label={`Содержимое: ${node.name}`}>
          {node.skills.filter(s => visibleIds.has(s.id)).map(s => renderSkill(s, depth + 1))}
          {node.children.map(child => renderFolder(child, depth + 1))}
        </div>}
      </div>
    )
  }

  return (
    <>
      <div className="ext-catalog-cta skill-tree-toolbar">
        <div className="ext-catalog-cta-actions">
          <button className="ext-action-btn" disabled={disabled} onClick={() => { void run(() => reload(projectId)) }}>
            <AppIcon name="refreshCw" size="xs" animation={loading ? 'spin' : undefined} /> Обновить
          </button>
          <button className="ext-action-btn" disabled={disabled} onClick={() => { void run(async () => {
            const paths = await window.syntee.shell.getExtensionsPaths()
            await openFolder(paths.skillsUserDir)
          }) }}><AppIcon name="folder" size="xs" /> Папка скиллов</button>
          {skills.length > 0 && <button className="ext-action-btn" disabled={disabled} onClick={() => { void run(async () => {
            for (const root of tree) await changeFolder(root, { enabled: enabledCount !== skills.length })
          }) }}><AppIcon name="power" size="xs" />{enabledCount === skills.length ? 'Выключить все' : 'Включить все'}</button>}
        </div>
        <button className="ext-action-btn ext-action-btn--primary" onClick={onBrowseCatalog}><AppIcon name="plus" size="xs" /> Из каталога</button>
      </div>
      {(error || loadError) && <div className="skill-tree-error" role="alert">{error || loadError}</div>}
      <p className="skill-tree-hint">Галочка папки включает все скиллы внутри. Инструкции и связанные материалы агент читает по необходимости.</p>
      {skills.length > 0 && <div className="skill-tree-summary" aria-live="polite">
        <span>{visibleIds.size} из {skills.length} скиллов</span>
        <span className="skill-tree-summary-separator" aria-hidden="true">·</span>
        <span>{enabledCount} включено</span>
        <span className="skill-tree-summary-separator" aria-hidden="true">·</span>
        <span>личные {sourceCounts.user}, проектные {sourceCounts.project}, встроенные {sourceCounts.builtin}</span>
      </div>}
      {skills.length > 0 && <ExtListToolbar search={search} onSearch={setSearch} placeholder="Поиск по имени, описанию и пути…"
        filters={[
          { value: 'all', label: 'Все', count: skills.length },
          { value: 'enabled', label: 'Включены', count: enabledCount },
          { value: 'disabled', label: 'Отключены', count: skills.length - enabledCount },
          ...(['user', 'project', 'builtin'] as const).map(source => ({ value: source, label: source === 'user' ? 'Личные' : source === 'project' ? 'Проектные' : 'Встроенные', count: skills.filter(s => s.source === source).length })),
        ]} activeFilter={filter} onFilter={setFilter} />}
      {skills.length === 0 && <div className="ext-empty">
        <AppIcon name="puzzle" size="xl" tone="muted" />
        <p>{loading ? 'Поиск скиллов…' : 'Скиллы не найдены. Добавьте .md-файл или целую папку с пакетом в skills и нажмите «Обновить».'}</p>
        <p>Поддерживаются вложенные папки, SKILL.md и другие .md с name / description.</p>
      </div>}
      {skills.length > 0 && visibleIds.size === 0 && <div className="ext-empty" role="status">
        <AppIcon name="search" size="lg" tone="muted" />
        <p>По этому запросу и фильтру ничего не найдено.</p>
        <button type="button" className="ext-action-btn" onClick={() => { setSearch(''); setFilter('all') }}>Сбросить поиск и фильтр</button>
      </div>}
      {skills.length > 0 && visibleIds.size > 0 && <div className="skill-tree" role="list" aria-label="Папки и скиллы">{tree.map(root => renderFolder(root, 0))}</div>}
    </>
  )
}
