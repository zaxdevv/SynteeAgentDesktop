import { useState, useEffect, memo, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon, { type IconName } from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import { getToolMeta } from '../../../../../shared/toolMeta'
import { sanitizeVisibleText, visibleArgs } from '../AgentPanel/visibleAgentData'
import './AgentCard.css'

export type AgentStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled'

export interface AgentCardData {
  id: string
  task: string
  status: AgentStatus
  model: string
  stepsCount: number
  currentStep?: string
  summary?: string
  error?: string
  createdAt: number
  finishedAt?: number
  role?: string
  steps?: Array<{ type: string; toolName?: string; toolArgs?: Record<string, unknown>; content: string; success?: boolean; timestamp: number }>
}

interface AgentCardProps {
  agent: AgentCardData
  onClick?: () => void
  /** Live-режим — принудительно развёрнут, крутит shimmer. */
  live?: boolean
}

// Short activity labels match the role names (subagent-roles.nameEn).
const FEED_LABELS: Record<string, string> = {
  search_code: 'Поиск в коде',
  find_files: 'Поиск файлов',
  search_web: 'Поиск в интернете',
  search_images: 'Поиск изображений',
  read_file: 'Чтение файла',
  read_files: 'Чтение файлов',
  edit_file: 'Правка файла',
  write_file: 'Создание файла',
  list_directory: 'Список файлов',
  get_diagnostics: 'Проверка проекта',
  execute_code: 'Запуск кода',
  fetch_page: 'Загрузка страницы',
  generate_image: 'Создание изображения',
  analyze_image: 'Анализ изображения',
  spawn_agent: 'Запуск субагента',
  get_agent_status: 'Статус агента',
  update_todo: 'Обновление плана',
  recall_memory: 'Поиск в памяти',
  save_memory: 'Сохранение памяти',
  update_working_memory: 'Обновление памяти',
  ask_user: 'Вопрос пользователю',
}

function humanize(name: string): string {
  const base = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name
  const spaced = base.replace(/_/g, ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function labelFor(name: string, done: boolean): string {
  if (name === 'run_command') return done ? 'Команда выполнена' : 'Выполняет команду'
  return FEED_LABELS[name] ?? humanize(name)
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function firstArg(args?: Record<string, unknown>): string {
  if (!args) return ''
  const v = Object.values(args)[0]
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function truncate(s: string, n: number): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > n ? clean.slice(0, n) + '…' : clean
}

// File-backed tools render their target as a chip.
function fileChips(name: string, args?: Record<string, unknown>): string[] | null {
  if (name === 'read_files') {
    const paths = args?.paths
    if (Array.isArray(paths)) return paths.filter((p): p is string => typeof p === 'string').map(basename)
    const fa = firstArg(args)
    return fa ? [basename(fa)] : null
  }
  if (name === 'read_file' || name === 'edit_file' || name === 'write_file') {
    const p = (args?.path ?? args?.file_path ?? args?.filePath) as string | undefined
    const target = typeof p === 'string' ? p : firstArg(args)
    return target ? [basename(target)] : null
  }
  return null
}

function previewFor(name: string, args?: Record<string, unknown>): { text: string; mono: boolean } {
  const fa = firstArg(args)
  if (name === 'run_command') return { text: String(args?.command ?? fa), mono: true }
  if (name === 'search_code' || name === 'find_files') {
    const pat = String(args?.pattern ?? args?.query ?? fa)
    const path = args?.path ? ` · ${String(args.path)}` : ''
    return { text: pat + path, mono: true }
  }
  if (name === 'list_directory') return { text: String(args?.path ?? fa), mono: true }
  return { text: fa, mono: false }
}

interface FeedItem {
  key: string
  name: string
  args?: Record<string, unknown>
  done: boolean
  failed: boolean
  running: boolean
}

// Pair tool_result back to its tool_call (sub-agents run tools sequentially,
// steps arrive in order) so each row knows whether it finished / failed / is
// still running. Only tool calls have visible rows.
function buildFeed(steps: AgentCardData['steps'], isLive: boolean): FeedItem[] {
  if (!steps?.length) return []
  const items: FeedItem[] = []
  const results = steps.filter(s => s.type === 'tool_result')
  const used = new Set<number>()
  steps.forEach((s, i) => {
    if (s.type === 'tool_call') {
      let done = false, failed = false
      for (let j = 0; j < results.length; j++) {
        if (used.has(j)) continue
        if (results[j].toolName === s.toolName) {
          used.add(j); done = true; failed = results[j].success === false
          break
        }
      }
      items.push({ key: `tc-${i}`, name: sanitizeVisibleText(s.toolName) || 'tool', args: visibleArgs(s.toolArgs), done, failed, running: false })
    }
  })
  const last = items[items.length - 1]
  if (isLive && last && !last.done) last.running = true
  return items
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${s % 60}s`
}

// Ticking "Subagent running for Xs" — only the status span re-renders each
// second, not the whole card / feed.
const LiveStatus = memo(function LiveStatus({ status, createdAt, finishedAt }: {
  status: AgentStatus
  createdAt: number
  finishedAt?: number
}) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (status !== 'running' && status !== 'pending') return
    const id = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(id)
  }, [status])
  const t = formatElapsed((finishedAt ?? Date.now()) - createdAt)
  if (status === 'running') return <span className="agent-c__status">Работает · {t}</span>
  if (status === 'pending') return <span className="agent-c__status">В очереди…</span>
  if (status === 'done') return <span className="agent-c__status">Завершён · {t}</span>
  if (status === 'error') return <span className="agent-c__status agent-c__status--error">Ошибка</span>
  return <span className="agent-c__status">Остановлен</span>
})

const FeedRow = memo(function FeedRow({ item }: { item: FeedItem }) {
  const meta = getToolMeta(item.name)
  const chips = fileChips(item.name, item.args)
  const preview = previewFor(item.name, item.args)
  return (
    <div className={`agent-c__frow${item.running ? ' agent-c__frow--running' : ''}${item.failed ? ' agent-c__frow--failed' : ''}`}>
      <div className="agent-c__frail">
        {item.running
          ? <span className="agent-c__fspin" />
          : <AppIcon name={meta.icon as IconName} size="xs" />}
      </div>
      <div className="agent-c__fbody">
        <span className="agent-c__flabel">{labelFor(item.name, item.done)}</span>
        <span className="agent-c__fsep">·</span>
        {chips ? (
          <span className="agent-c__fchips">
            {chips.map((c, i) => <span key={i} className="agent-c__chip" title={c}>{c}</span>)}
          </span>
        ) : preview.text ? (
          <span className={`agent-c__fpreview${preview.mono ? ' agent-c__fpreview--mono' : ''}`} title={preview.text}>
            {truncate(preview.text, 90)}
          </span>
        ) : null}
        {item.failed && <span className="agent-c__fbadge">error</span>}
      </div>
    </div>
  )
})

const AgentCard = memo(function AgentCard({ agent, onClick }: AgentCardProps) {
  const isLive = agent.status === 'running' || agent.status === 'pending'
  const [expanded, setExpanded] = useState(isLive)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState<string | null>(null)
  const roleName = agent.role ? getSubagentRole(agent.role).nameEn : 'Субагент'
  const localizedRoleNames: Record<string, string> = {
    researcher: 'Исследователь',
    'deep-researcher': 'Глубокий поиск',
    editor: 'Редактор',
    implementer: 'Исполнитель',
    reviewer: 'Ревьюер',
  }
  const displayRoleName = agent.role ? localizedRoleNames[agent.role] ?? roleName : roleName

  // Не схлопываем прочитанный пользователем поток по запоздалому done.
  const task = sanitizeVisibleText(agent.task)
  const summary = sanitizeVisibleText(agent.summary)
  const error = sanitizeVisibleText(agent.error)
  const toggle = () => setExpanded(v => !v)
  const stop = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (stopping || !isLive) return
    setStopping(true)
    setStopError(null)
    try {
      await window.syntee.agent.cancel(agent.id)
    } catch (reason: unknown) {
      const message = reason instanceof Error ? reason.message : 'Не удалось остановить запуск.'
      setStopError(message)
    } finally {
      setStopping(false)
    }
  }

  const feed = useMemo(() => buildFeed(agent.steps, isLive), [agent.steps, isLive])

  return (
    <div className={`agent-c agent-c--${agent.status}${isLive ? ' agent-c--live' : ''}`} role="group">
      <div className="agent-c__head">
        <button
          type="button"
          className="agent-c__toggle"
          aria-expanded={onClick ? undefined : expanded}
          aria-label={`${onClick ? 'Открыть запуск: ' : ''}${displayRoleName}: ${task}`}
          onClick={e => { e.stopPropagation(); (onClick ?? toggle)() }}
        >
          <AgentOrb role={agent.role} status={agent.status} size={18} />
          <span className="agent-c__name">{displayRoleName}</span>
          <span className="agent-c__dot">·</span>
          <span className="agent-c__task" title={task}>{task}</span>
          <span className="agent-c__dot">·</span>
          <LiveStatus status={agent.status} createdAt={agent.createdAt} finishedAt={agent.finishedAt} />
        </button>
        {isLive && (
          <button
            type="button"
            className="agent-c__stop"
            aria-label="Остановить запуск"
            title="Остановить запуск"
            disabled={stopping}
            onClick={stop}
          >
            <AppIcon name="x" size="xs" />
          </button>
        )}
        {onClick && (
          <button
            type="button"
            className="agent-c__open"
            aria-expanded={expanded}
            aria-label={expanded ? 'Скрыть журнал запуска' : 'Показать журнал запуска'}
            onClick={e => { e.stopPropagation(); toggle() }}
          >
            <AppIcon name="chevronDown" size="xs" className={`agent-c__chevron${expanded ? '' : ' agent-c__chevron--closed'}`} />
          </button>
        )}
      </div>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            className="agent-c__feed"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
          >
            <div className="agent-c__feed-inner">
              {feed.map(item => <FeedRow key={item.key} item={item} />)}

              {isLive && feed.length === 0 && (
                <div className="agent-c__waiting">
                  <span className="agent-c__fspin" />
                  <span>Анализирую задачу…</span>
                </div>
              )}

              {agent.status === 'error' && error && (
                <div className="agent-c__error" role="alert">{error}</div>
              )}
              {stopError && <div className="agent-c__error" role="alert">{stopError}</div>}

              {agent.status === 'done' && summary && (
                <section className="agent-c__result" aria-label="Результат запуска">
                  <span className="agent-c__result-label">Результат</span>
                  <span className="agent-c__result-text">{summary}</span>
                </section>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

export default AgentCard