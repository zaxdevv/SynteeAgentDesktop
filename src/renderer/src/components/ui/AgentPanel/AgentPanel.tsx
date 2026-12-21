import { useState, useEffect, useMemo, memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import AppIcon from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import ToolChain from '../ToolChain/ToolChain'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import type { ToolStep } from '../../../../../shared/types'
import { normalizeMathDelimiters } from '@shared/mathNormalize'
import { useUIStore } from '../../../store/ui.store'
import { sanitizeVisibleText, visibleArgs } from './visibleAgentData'
import '../MessageBubble/MessageBubble.css'
import './AgentPanel.css'

interface AgentStep {
  id: string
  type: 'tool_call' | 'tool_result' | 'thought'
  toolName?: string
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  imageUrl?: string
  diff?: string
}

interface AgentRecord {
  id: string
  parentId: string | null
  chatId: string
  task: string
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled'
  model: string
  steps: AgentStep[]
  result: string
  summary: string
  createdAt: number
  finishedAt?: number
  error?: string
  role?: string
  statusText?: string
}

interface AgentPanelProps {
  focusAgentId?: string | null
  currentChatId?: string | null
  /** Видим ли таб агентов — если false, приостанавливаем подписку IPC */
  isVisible?: boolean
}

const STATUS_LABEL = {
  pending: 'Ожидает', running: 'Работает', done: 'Готово',
  error: 'Ошибка', cancelled: 'Отменён',
}

const REMARK_PLUGINS = [remarkGfm, remarkMath] as const
const REHYPE_PLUGINS = [[rehypeKatex, { errorColor: 'var(--danger, #e5484d)' }]] as const

const MemoizedResult = memo(function MemoizedResult({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS as never}
      rehypePlugins={REHYPE_PLUGINS as never}
    >
      {normalizeMathDelimiters(text)}
    </ReactMarkdown>
  )
})

function isLive(agent: AgentRecord) {
  return agent.status === 'running' || agent.status === 'pending'
}

function elapsed(a: AgentRecord) {
  const ms = (a.finishedAt ?? Date.now()) - a.createdAt
  return ms < 60000 ? (ms / 1000).toFixed(1) + 'с' : (ms / 60000).toFixed(1) + 'м'
}

function pluralSteps(n: number): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return `${n} шаг`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} шага`
  return `${n} шагов`
}

// Клик открывает именно этот запуск. Список нужен только при обычном
// открытии вкладки или по кнопке «Все запуски», не как fallback для get().
function useAgentRecords(currentChatId: string, agentId: string | null, isVisible: boolean) {
  const [agents, setAgents] = useState<AgentRecord[] | null>(null)
  useEffect(() => {
    if (!isVisible) return
    let disposed = false
    let cleared = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const records = new Map<string, AgentRecord>()
    const matches = (a: AgentRecord) => a.chatId === currentChatId && (!agentId || a.id === agentId)
    const publish = () => {
      timer = undefined
      if (!disposed) setAgents([...records.values()])
    }

    // Подписка до IPC: запоздалый снимок не затирает шаги и финальный статус.
    const offUpdate = window.syntee.on('agent:update', (a: AgentRecord) => {
      if (disposed || !matches(a)) return
      const previous = records.get(a.id)
      if (previous && !isLive(previous) && isLive(a)) return
      records.set(a.id, a)
      if (!timer) timer = setTimeout(publish, 120)
    })
    const offClear = window.syntee.on('agent:overviewCleared', ({ chatId }: { chatId: string }) => {
      if (chatId !== currentChatId || disposed) return
      cleared = true
      records.clear()
      clearTimeout(timer)
      publish()
    })

    const snapshot: Promise<AgentRecord[]> = agentId
      ? window.syntee.agent.get(agentId).then((a: AgentRecord | null) => a ? [a] : [])
      : window.syntee.agent.list()
    void snapshot.catch(() => []).then(rows => {
      if (disposed || cleared) return
      for (const a of rows) {
        if (matches(a) && !records.has(a.id)) records.set(a.id, a)
      }
      clearTimeout(timer)
      publish()
    })
    return () => {
      disposed = true
      clearTimeout(timer)
      offUpdate()
      offClear()
    }
  }, [currentChatId, agentId, isVisible])
  return agents
}

export default function AgentPanel({ currentChatId, isVisible = true }: AgentPanelProps) {
  // focusAgentId в Host не содержит chatId и остаётся прежним после возврата
  // к списку. Источник выбора — пара из UI, а не последний фокус хоста.
  const detail = useUIStore(s => s.selectedAgentRun)
  const selectRun = useUIStore(s => s.selectAgentRun)
  const otherChat = detail && detail.chatId && detail.chatId !== currentChatId
  const agentId = detail && !otherChat ? detail.agentId : null

  return (
    <div className="agent-panel agent-panel--tab-content">
      {currentChatId ? (
        <AgentRuns
          key={JSON.stringify([currentChatId, agentId])}
          currentChatId={currentChatId}
          agentId={agentId}
          isVisible={isVisible}
          onSelect={id => selectRun(id ? { chatId: currentChatId, agentId: id } : null)}
        />
      ) : (
        <div className="agent-panel__empty">
          <AppIcon name="git-branch" size="lg" tone="muted" />
          <p>Откройте чат</p>
          <p className="agent-panel__empty-hint">Агенты привязаны к активному чату</p>
        </div>
      )}
    </div>
  )
}

// Контейнер прокрутки меняется только при переходе к другому чату/запуску.
// Ни события соседних агентов, ни обновление результата не двигают scrollTop.
function AgentRuns({ currentChatId, agentId, isVisible, onSelect }: {
  currentChatId: string
  agentId: string | null
  isVisible: boolean
  onSelect: (id: string | null) => void
}) {
  const agents = useAgentRecords(currentChatId, agentId, isVisible)
  if (agentId) {
    const agent = agents?.[0]
    return (
      <>
        <div className="agent-run-detail__toolbar">
          <button type="button" className="agent-run-detail__back" onClick={() => onSelect(null)}>
            <AppIcon name="chevronLeft" size="xs" />Все запуски
          </button>
          {agent && isLive(agent) && (
            <button type="button" className="agent-stream-card__cancel" onClick={() => void window.syntee.agent.cancel(agent.id)}>
              <AppIcon name="x" size="xs" />Остановить
            </button>
          )}
        </div>
        <div className="agent-panel__stream">
          {agent ? <AgentRunDetail agent={agent} /> : (
            <div className="agent-panel__empty">{agents ? 'Запуск недоступен в этом чате' : 'Загрузка запуска…'}</div>
          )}
        </div>
      </>
    )
  }

  if (!agents?.length) {
    return (
      <div className="agent-panel__empty">
        <AppIcon name="git-branch" size="lg" tone="muted" />
        <p>{agents ? 'В этом чате нет агентов' : 'Загрузка запусков…'}</p>
        {agents && <p className="agent-panel__empty-hint">Агенты запускаются через spawn_agent в основном чате</p>}
      </div>
    )
  }

  const sorted = [...agents].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.createdAt - a.createdAt)
  const ids = new Set(sorted.map(a => a.id))
  const children = new Map<string | null, AgentRecord[]>()
  for (const a of sorted) {
    const parent = a.parentId && ids.has(a.parentId) ? a.parentId : null
    const siblings = children.get(parent) ?? []
    siblings.push(a)
    children.set(parent, siblings)
  }
  const renderRuns = (parent: string | null): React.ReactNode => children.get(parent)?.map(agent => (
    <div key={agent.id} className={parent ? 'agent-panel__child' : undefined}>
      <button type="button" className="agent-stream-card agent-stream-card--link" onClick={() => onSelect(agent.id)}>
        <AgentHeader agent={agent} link />
      </button>
      {renderRuns(agent.id)}
    </div>
  ))
  return <div className="agent-panel__stream">{renderRuns(null)}</div>
}

function AgentHeader({ agent, link }: { agent: AgentRecord; link?: boolean }) {
  const role = agent.role ? getSubagentRole(agent.role) : null
  const task = sanitizeVisibleText(agent.task).trim() || 'Субагент'
  return (
    <span className="agent-stream-card__header">
      <AgentOrb role={agent.role} status={agent.status} size={18} />
      <span className="agent-stream-card__task" title={task}>{task}</span>
      {role && <span className="agent-stream-card__role-badge" style={{ color: role.color }}>{role.nameEn}</span>}
      <span className={`agent-stream-card__badge agent-stream-card__badge--${agent.status}`}>
        {STATUS_LABEL[agent.status]}
      </span>
      {link && <AppIcon name="chevronRight" size="xs" tone="muted" />}
    </span>
  )
}

function AgentRunDetail({ agent }: { agent: AgentRecord }) {
  const actions = useMemo(() => (agent.steps ?? [])
    .filter((step): step is AgentStep & ToolStep => step.type !== 'thought' &&
      (step.type === 'tool_call' || step.type === 'tool_result'))
    .map(step => ({
      id: step.id, type: step.type, timestamp: step.timestamp, success: step.success,
      toolName: sanitizeVisibleText(step.toolName), toolArgs: visibleArgs(step.toolArgs),
      content: sanitizeVisibleText(step.content), diff: sanitizeVisibleText(step.diff),
      imageUrl: sanitizeVisibleText(step.imageUrl),
    })), [agent.steps])
  const result = sanitizeVisibleText(agent.result).trim()
  const summary = sanitizeVisibleText(agent.summary).trim()
  const error = sanitizeVisibleText(agent.error).trim()
  const live = isLive(agent)
  const statusText = live && sanitizeVisibleText(agent.statusText).trim()

  return (
    <article className={`agent-stream-card agent-run-detail${live ? ' agent-stream-card--live' : ''}`}>
      <AgentHeader agent={agent} />
      <div className="agent-stream-card__body">
        <div className="agent-stream-card__task-block">
          <div className="agent-stream-card__section-label">Задача</div>
          <div className="agent-stream-card__task-text selectable">{sanitizeVisibleText(agent.task)}</div>
        </div>
        <div className="agent-stream-card__meta">
          <span className="agent-stream-card__meta-model">{sanitizeVisibleText(agent.model)}</span>
          <span className="agent-stream-card__meta-dot">·</span>
          <span>{pluralSteps(actions.length)}</span>
          <span className="agent-stream-card__meta-dot">·</span>
          <span>{elapsed(agent)}</span>
          {statusText && <span className="agent-stream-card__status-text">{statusText}</span>}
        </div>
        {actions.length > 0 && (
          <section className="agent-run-detail__actions" aria-label="Действия агента">
            <ToolChain steps={actions} mode="detailed" isRunning={live} />
          </section>
        )}
        {live && !actions.length && !result && (
          <div className="agent-stream-card__waiting">
            <div className="agent-stream-card__shimmer-line" />
            <div className="agent-stream-card__shimmer-line agent-stream-card__shimmer-line--short" />
          </div>
        )}
        {(result || summary) && (
          <div className="agent-stream-card__result">
            <div className="agent-stream-card__result-label">
              Итог{live && <span className="agent-stream-card__result-streaming">пишет…</span>}
            </div>
            <div className="agent-stream-card__result-text selectable">
              <MemoizedResult text={result || summary} />
            </div>
          </div>
        )}
        {error && <div className="agent-stream-card__error">{error}</div>}
      </div>
    </article>
  )
}
