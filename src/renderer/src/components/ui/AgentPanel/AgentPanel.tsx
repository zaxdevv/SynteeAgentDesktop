import { useState, useEffect, useMemo, memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import AppIcon from '../AppIcon/AppIcon'
import AgentOrb from '../AgentOrb/AgentOrb'
import ToolChain from '../ToolChain/ToolChain'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import type { Message, ToolStep } from '../../../../../shared/types'
import { normalizeMathDelimiters } from '@shared/mathNormalize'
import { useChatStore } from '../../../store/chat.store'
import { initChatSend, enqueuePendingUserMsg } from '../../../hooks/chatRunRuntime'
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

function queueLabel(status: AgentRecord['status']): string {
  if (status === 'pending') return 'В очереди'
  if (status === 'running') return 'Выполняется'
  if (status === 'done') return 'Завершён'
  if (status === 'error') return 'Нужна проверка'
  return 'Остановлен'
}

function progressPercent(agent: AgentRecord): number | null {
  if (agent.status === 'done') return 100
  if (agent.status !== 'running') return null
  // Steps are the only progress signal exposed by AgentRecord. Keep this
  // intentionally indeterminate rather than inventing a completion estimate.
  return null
}

function roleLabel(agent: AgentRecord): string | null {
  if (!agent.role) return null
  const localized: Record<string, string> = {
    researcher: 'Исследователь',
    'deep-researcher': 'Глубокий поиск',
    editor: 'Редактор',
    implementer: 'Исполнитель',
    reviewer: 'Ревьюер',
  }
  return localized[agent.role] ?? getSubagentRole(agent.role).nameEn
}

function pluralSteps(n: number): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return `${n} шаг`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${n} шага`
  return `${n} шагов`
}

function AgentLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="agent-panel__load-error" role="alert">
      <AppIcon name="alertTriangle" size="md" tone="danger" />
      <strong>Не удалось загрузить запуски</strong>
      <span>{message}</span>
      <button type="button" className="agent-panel__retry" onClick={onRetry}>
        <AppIcon name="refreshCw" size="xs" />Повторить загрузку
      </button>
    </div>
  )
}

// Клик открывает именно этот запуск. Список нужен только при обычном
// открытии вкладки или по кнопке «Все запуски», не как fallback для get().
function useAgentRecords(currentChatId: string, agentId: string | null, isVisible: boolean, reloadToken = 0) {
  const [agents, setAgents] = useState<AgentRecord[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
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
      setLoadError(null)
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
    void snapshot.then(rows => {
      if (disposed || cleared) return
      setLoadError(null)
      for (const a of rows) {
        if (matches(a) && !records.has(a.id)) records.set(a.id, a)
      }
      clearTimeout(timer)
      publish()
    }).catch((error: unknown) => {
      if (disposed) return
      setAgents([])
      setLoadError(error instanceof Error ? error.message : 'Не удалось загрузить запуски агентов.')
    })
    return () => {
      disposed = true
      clearTimeout(timer)
      offUpdate()
      offClear()
    }
  }, [currentChatId, agentId, isVisible, reloadToken])
  return { agents, loadError }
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
  const [reloadToken, setReloadToken] = useState(0)
  const [actionError, setActionError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const { agents, loadError } = useAgentRecords(currentChatId, agentId, isVisible, reloadToken)
  const retryLoad = () => setReloadToken(value => value + 1)
  const stopAgent = async (id: string) => {
    setActionError(null)
    try {
      await window.syntee.agent.cancel(id)
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Не удалось остановить запуск.')
    }
  }
  const retryTask = async (agent: AgentRecord) => {
    const task = sanitizeVisibleText(agent.task).trim()
    if (!task) {
      setActionError('У запуска нет сохранённой задачи для повтора.')
      return
    }
    const prompt = [
      `Повтори задачу субагента${roleLabel(agent) ? ` (${roleLabel(agent)})` : ''}.`,
      'Попробуй снова запустить эту задачу как субагента, если это доступно.',
      `Исходная задача: ${task}`,
      agent.error ? `Предыдущая ошибка: ${sanitizeVisibleText(agent.error)}` : '',
    ].filter(Boolean).join('\n')
    const userMsg: Message = {
      id: crypto.randomUUID(), chatId: currentChatId, role: 'user', content: prompt,
      createdAt: Date.now(), isPinned: 0,
    }
    setActionError(null)
    setRetrying(true)
    try {
      const result = await window.syntee.chat.send({ chatId: currentChatId, content: prompt, userMsgId: userMsg.id }) as { queued?: boolean; assistantMsgId?: string }
      if (result.queued) {
        if (!result.assistantMsgId) throw new Error('Запрос поставлен в очередь без идентификатора запуска.')
        enqueuePendingUserMsg(result.assistantMsgId, userMsg)
      } else {
        useChatStore.getState().addMessage(userMsg)
        initChatSend(currentChatId)
      }
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : 'Не удалось повторно отправить задачу в чат.')
    } finally {
      setRetrying(false)
    }
  }
  if (agentId) {
    const agent = agents?.[0]
    return (
      <>
        <div className="agent-run-detail__toolbar">
          <button type="button" className="agent-run-detail__back" onClick={() => onSelect(null)}>
            <AppIcon name="chevronLeft" size="xs" />Все запуски
          </button>
          <div className="agent-run-detail__toolbar-actions">
            {agent && isLive(agent) && (
              <button type="button" className="agent-stream-card__cancel" onClick={() => void stopAgent(agent.id)}>
                <AppIcon name="x" size="xs" />Остановить
              </button>
            )}
            {agent && agent.status === 'error' && (
              <button type="button" className="agent-run-detail__retry" onClick={() => void retryTask(agent)} disabled={retrying}>
                <AppIcon name="refreshCw" size="xs" animation={retrying ? 'spin' : 'none'} />
                {retrying ? 'Отправляю…' : 'Повторить задачу'}
              </button>
            )}
          </div>
        </div>
        {actionError && <div className="agent-panel__action-error" role="alert">{actionError}</div>}
        <div className="agent-panel__stream">
          {loadError ? <AgentLoadError message={loadError} onRetry={retryLoad} /> : agent ? <AgentRunDetail agent={agent} /> : (
            <div className="agent-panel__empty">{agents ? 'Запуск недоступен в этом чате' : 'Загрузка запуска…'}</div>
          )}
        </div>
      </>
    )
  }

  if (!agents?.length) {
    return (
      <div className="agent-panel__empty">
        {loadError ? <AgentLoadError message={loadError} onRetry={retryLoad} /> : <>
          <AppIcon name="git-branch" size="lg" tone="muted" />
          <p>{agents ? 'В этом чате нет агентов' : 'Загрузка запусков…'}</p>
          {agents && <p className="agent-panel__empty-hint">Агенты запускаются через spawn_agent в основном чате</p>}
        </>}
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
  const pending = sorted.filter(agent => agent.status === 'pending').length
  const running = sorted.filter(agent => agent.status === 'running').length
  const errors = sorted.filter(agent => agent.status === 'error').length
  const renderRuns = (parent: string | null): React.ReactNode => children.get(parent)?.map(agent => (
    <div key={agent.id} className={parent ? 'agent-panel__child' : undefined}>
      <button type="button" className="agent-stream-card agent-stream-card--link" onClick={() => onSelect(agent.id)} aria-label={`Открыть запуск: ${sanitizeVisibleText(agent.task)}`}>
        <AgentHeader agent={agent} link />
      </button>
      {renderRuns(agent.id)}
    </div>
  ))
  return (
    <div className="agent-panel__layout">
      <header className="agent-panel__overview">
        <div>
          <p className="agent-panel__eyebrow">Mini-agents</p>
          <h2>Запуски в этом чате</h2>
        </div>
        <span className="agent-panel__total" aria-label={`${sorted.length} запусков`}>{sorted.length}</span>
        <div className="agent-panel__queue" aria-label="Состояние очереди агентов">
          {running > 0 && <span className="agent-panel__queue-item agent-panel__queue-item--running"><i />{running} работают</span>}
          {pending > 0 && <span className="agent-panel__queue-item">{pending} в очереди</span>}
          {errors > 0 && <span className="agent-panel__queue-item agent-panel__queue-item--error">{errors} с ошибкой</span>}
          {running === 0 && pending === 0 && errors === 0 && <span className="agent-panel__queue-item">Все завершены</span>}
        </div>
      </header>
      <div className="agent-panel__stream">{renderRuns(null)}</div>
    </div>
  )
}

function AgentHeader({ agent, link }: { agent: AgentRecord; link?: boolean }) {
  const role = agent.role ? getSubagentRole(agent.role) : null
  const roleName = roleLabel(agent)
  const task = sanitizeVisibleText(agent.task).trim() || 'Субагент'
  const statusText = sanitizeVisibleText(agent.statusText).trim()
  const progress = progressPercent(agent)
  const toolCount = (agent.steps ?? []).filter(step => step.type === 'tool_call').length
  return (
    <span className="agent-stream-card__header">
      <AgentOrb role={agent.role} status={agent.status} size={20} />
      <span className="agent-stream-card__identity">
        <span className="agent-stream-card__task" title={task}>{task}</span>
        <span className="agent-stream-card__subline">
          {roleName && <span className="agent-stream-card__role-badge" style={{ color: role?.color }}>{roleName}</span>}
          <span>{queueLabel(agent.status)}</span>
          <span aria-hidden="true">·</span>
          <span>{elapsed(agent)}</span>
          {statusText && <span className="agent-stream-card__status-text" title={statusText}>{statusText}</span>}
        </span>
      </span>
      <span className={`agent-stream-card__badge agent-stream-card__badge--${agent.status}`}>
        {STATUS_LABEL[agent.status]}
      </span>
      {progress !== null && <span className="agent-stream-card__progress" role="progressbar" aria-label="Прогресс запуска" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><span style={{ width: `${progress}%` }} /></span>}
      {agent.status === 'running' && progress === null && (
        <span className="agent-stream-card__progress-wrap" aria-label={`Выполняется, ${pluralSteps(toolCount)} в журнале`}>
          <span className="agent-stream-card__step-count">{toolCount} шаг.</span>
          <span className="agent-stream-card__progress agent-stream-card__progress--indeterminate" aria-hidden="true"><span /></span>
        </span>
      )}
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
  const actionCount = actions.filter(action => action.type === 'tool_call').length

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
              <span>{pluralSteps(actionCount)}</span>
          <span className="agent-stream-card__meta-dot">·</span>
          <span>{elapsed(agent)}</span>
          <span className="agent-stream-card__meta-state">{queueLabel(agent.status)}</span>
        </div>
        {(actions.length > 0 || live) && (
          <section className="agent-run-detail__log agent-run-detail__actions" aria-labelledby={`agent-log-${agent.id}`}>
            <div className="agent-run-detail__section-heading">
              <span id={`agent-log-${agent.id}`}>Журнал действий</span>
          <span>{pluralSteps(actionCount)}</span>
            </div>
            {actions.length > 0 ? <ToolChain steps={actions} mode="detailed" isRunning={live} /> : (
              <div className="agent-stream-card__waiting" role="status">
                <div className="agent-stream-card__shimmer-line" />
                <div className="agent-stream-card__shimmer-line agent-stream-card__shimmer-line--short" />
                <span>Подготавливает первый шаг…</span>
              </div>
            )}
          </section>
        )}
        {(result || summary) && (
          <section className="agent-stream-card__result" aria-labelledby={`agent-result-${agent.id}`}>
            <div className="agent-stream-card__result-label" id={`agent-result-${agent.id}`}>
              Результат{live && <span className="agent-stream-card__result-streaming">пишет…</span>}
            </div>
            <div className="agent-stream-card__result-text selectable">
              <MemoizedResult text={result || summary} />
            </div>
          </section>
        )}
        {error && <div className="agent-stream-card__error" role="alert"><strong>Что пошло не так</strong><span>{error}</span></div>}
      </div>
    </article>
  )
}
