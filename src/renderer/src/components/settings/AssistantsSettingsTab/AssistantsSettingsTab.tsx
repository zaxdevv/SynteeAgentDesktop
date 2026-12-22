import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion'
import Toggle from '../../ui/Toggle/Toggle'
import Select from '../../ui/Select/Select'
import Stepper from '../../ui/Stepper/Stepper'
import AppIcon, { type IconName } from '../../ui/AppIcon/AppIcon'
import { SectionTitle, Group, Field } from '../SettingsPrimitives'
import { useToast } from '../../ui/Toast/Toast'
import { useChatStore } from '../../../store/chat.store'
import type { AssistantsSettings, AssistantLogEntry, AssistantRole, AgentStatsMap, AssistantHardwareAssessment, AssistantRuntimeStatus, PersistenceCheckpointStatus } from '../../../../../shared/assistants'
import { ASSISTANT_MODEL_OPTIONS, AUTO_REVIEW_MAX_PASSES, DEFAULT_ASSISTANTS_SETTINGS, normalizeAutoReviewSettings, normalizePersistenceModeSettings } from '../../../../../shared/assistants'
import './AssistantsSettingsTab.css'

type SetupPhase = { phase: string; percent: number }

const PHASE_LABELS: Record<string, string> = {
  binary: 'Загрузка движка…',
  model: 'Загрузка модели…',
  starting: 'Запуск модели…',
}

type AgentKey = 'watcherEnabled' | 'janitorEnabled' | 'briefingEnabled' | 'navigatorEnabled' | 'archivistEnabled'

interface AgentDef {
  key: AgentKey
  name: string
  icon: IconName
  color: string
  short: string
  detail: string
  localModel: boolean
}

const AGENTS: AgentDef[] = [
  {
    key: 'watcherEnabled', name: 'Watcher', icon: 'sparkles', color: '#818cf8',
    short: 'Находит подсказки для текущей задачи.',
    detail: 'Берёт подсказки из памяти проекта и скиллов. При повторах переиспользует недавнюю оценку подходящих инструментов.',
    localModel: true,
  },
  {
    key: 'janitorEnabled', name: 'Janitor', icon: 'filter', color: '#4ade80',
    short: 'Сворачивает повторы и старые результаты.',
    detail: 'Учитывает заполненность окна контекста и сохраняет оригиналы в архиве. Агент может запросить их снова.',
    localModel: false,
  },
  {
    key: 'briefingEnabled', name: 'Briefing', icon: 'brain', color: '#38bdf8',
    short: 'Собирает краткую сводку проекта к старту задачи.',
    detail: 'Показывает последние изменения, прежнюю задачу и закреплённые правила перед первым ходом.',
    localModel: false,
  },
  {
    key: 'navigatorEnabled', name: 'Navigator', icon: 'compass', color: '#a78bfa',
    short: 'Сверяет действия с целью и правилами.',
    detail: 'Проверяет недавние шаги и напоминает о цели при подтверждённом отклонении. После уточнения задачи старые оценки отбрасываются.',
    localModel: true,
  },
  {
    key: 'archivistEnabled', name: 'Archivist', icon: 'archive', color: '#34d399',
    short: 'Сохраняет полезные факты по итогам задачи.',
    detail: 'Извлекает факты с источниками и проверяет дубли перед записью в память проекта.',
    localModel: true,
  },
]

const MODEL_OPTIONS = [
  { value: 'auto', label: 'Авто по ПК' },
  ...ASSISTANT_MODEL_OPTIONS.map(({ value, label, download }) => ({ value, label: `${label} · ${download}` })),
]

const TIER_LABELS: Record<AssistantHardwareAssessment['tier'], string> = {
  unsupported: 'Локальная модель недоступна',
  limited: 'Бережный профиль',
  balanced: 'Сбалансированный профиль',
  performance: 'Расширенный профиль',
}

const LOG_ROLES: Record<AssistantRole, string> = {
  watcher: 'Watcher', janitor: 'Janitor', briefing: 'Briefing',
  navigator: 'Navigator', archivist: 'Archivist', economist: 'Economist',
}
const logDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const memoryFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 })
const contextLabel = (size: number) => `${Math.round(size / 1024)}K токенов`
type AutoReviewDisplay = {
  kind: 'running' | 'accepted' | 'stopped' | 'failed' | 'ineligible'
  label: string
  detail: string
}

function describeAutoReviewStatus(status?: string, runError?: string): AutoReviewDisplay | null {
  const text = status?.trim() || (runError?.includes('Автопроверка') ? runError.trim() : '')
  if (!text || !text.includes('Автопроверка')) return null
  const normalized = text.toLocaleLowerCase()
  if (normalized.includes('сверяю результат') || normalized.includes('исправляю') || normalized.includes('уточняю')) {
    return { kind: 'running', label: 'Проверяется', detail: text }
  }
  if (normalized.includes('завершена') && normalized.includes('критерии выполнены')) {
    return { kind: 'accepted', label: 'Принято', detail: text }
  }
  if (normalized.includes('пропущена')) {
    return { kind: 'ineligible', label: 'Не запущена', detail: text }
  }
  const stopReasons = [
    'изменились условия', 'истекло время', 'выключена', 'не хватает бюджета',
    'достигнут лимит проходов', 'нет подтверждённого прогресса', 'исчерпан бюджет',
  ]
  if (normalized.includes('остановлена') && stopReasons.some(reason => normalized.includes(reason))) {
    return { kind: 'stopped', label: 'Остановлено', detail: text }
  }
  if (normalized.includes('остановлена')) {
    return { kind: 'failed', label: 'Не удалось', detail: text }
  }
  return { kind: 'running', label: 'Проверяется', detail: text }
}

const CHECKPOINT_STATUS: Record<PersistenceCheckpointStatus['status'], string> = {
  ready: 'Сохранён', running: 'Запущен', completed: 'Завершён', failed: 'Ошибка',
  cancelled: 'Остановлен', exhausted: 'Лимит исчерпан', approval_required: 'Нет подтверждения', blocked: 'Требуется сверка',
}

export default function AssistantsSettingsTab() {
  const addToast = useToast(s => s.add)
  const reduceMotion = useReducedMotion()
  const chatId = useChatStore(state => state.currentChatId)
  const liveReviewStatus = useChatStore(state => chatId ? state.liveByChat[chatId]?.agentStatus : undefined)
  const [reviewStatus, setReviewStatus] = useState<{ chatId: string; text: string } | null>(null)
  const [checkpointState, setCheckpointState] = useState<{ chatId: string; value: PersistenceCheckpointStatus | null; failed?: boolean } | null>(null)
  const [resuming, setResuming] = useState(false)
  const resumeInFlight = useRef(false)
  const [s, setS] = useState<AssistantsSettings>(DEFAULT_ASSISTANTS_SETTINGS)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [status, setStatus] = useState<AssistantRuntimeStatus | null>(null)
  const [hardware, setHardware] = useState<AssistantHardwareAssessment | null>(null)
  const [checking, setChecking] = useState(true)
  const [setup, setSetup] = useState<SetupPhase | null>(null)
  const [log, setLog] = useState<AssistantLogEntry[]>([])
  const [logRole, setLogRole] = useState<AssistantRole | 'all'>('all')
  const [logFailed, setLogFailed] = useState(false)
  const [stats, setStats] = useState<AgentStatsMap>({})
  const [info, setInfo] = useState<AgentDef | null>(null)
  const infoTrigger = useRef<HTMLButtonElement | null>(null)
  const infoClose = useRef<HTMLButtonElement | null>(null)

  const refreshLog = useCallback(async () => {
    try {
      setLog(await window.syntee.assistants.getLog(undefined, 150))
      setLogFailed(false)
    } catch {
      setLogFailed(true)
    }
  }, [])

  const refreshRuntime = useCallback(() => {
    window.syntee.assistants.getStatus().then(setStatus).catch(() => {})
    void refreshLog()
    window.syntee.assistants.getStats().then(setStats).catch(() => {})
  }, [refreshLog])

  const checkHardware = useCallback(async () => {
    setChecking(true)
    try {
      setHardware(await window.syntee.assistants.getHardware())
    } catch {
      setHardware(null)
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const unsubscribe = window.syntee.assistants.onSetupProgress(progress => {
      if (cancelled) return
      setSetup(progress.phase === 'ready' || progress.phase === 'error' ? null : progress)
      if (progress.phase === 'ready' || progress.phase === 'error') refreshRuntime()
    })
    window.syntee.assistants.getSettings().then(settings => {
      if (cancelled) return
      setS(settings)
      setLoaded(true)
    }).catch(() => {
      if (cancelled) return
      addToast('Не удалось загрузить настройки мини-агентов', 'error')
    })
    window.syntee.assistants.getHardware().then(hw => {
      if (cancelled) return
      setHardware(hw)
    }).catch(() => {
      if (cancelled) return
      setHardware(null)
    }).finally(() => {
      if (cancelled) return
      setChecking(false)
    })
    const interval = setInterval(() => { if (!document.hidden) refreshRuntime() }, 12_000)
    return () => {
      cancelled = true
      unsubscribe()
      clearInterval(interval)
    }
  }, [refreshRuntime, addToast])

  const upd = async (patch: Partial<AssistantsSettings>, successMessage?: string) => {
    if (!loaded || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      setS(await window.syntee.assistants.updateSettings(patch))
      if (successMessage) addToast(successMessage, 'success')
      refreshRuntime()
    } catch {
      addToast('Не удалось сохранить настройки', 'error')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const start = async () => {
    setSetup({ phase: 'starting', percent: 0 })
    try {
      const result = await window.syntee.assistants.setup()
      if (!result.ok) addToast(result.error ?? 'Не удалось запустить модель', 'error')
    } catch {
      addToast('Не удалось запустить модель', 'error')
    } finally {
      setSetup(null)
      refreshRuntime()
    }
  }

  const recommendation = hardware?.recommendation
  const recommendedModel = ASSISTANT_MODEL_OPTIONS.find(model => model.value === recommendation?.modelSize)
  const activeModel = ASSISTANT_MODEL_OPTIONS.find(model => model.value === status?.modelSize)
  const modelDescription = s.modelSize === 'auto'
    ? recommendedModel?.use
    : ASSISTANT_MODEL_OPTIONS.find(model => model.value === s.modelSize)?.use
  const profileApplied = recommendation && s.modelSize === recommendation.modelSize
    && s.ctxSize === recommendation.ctxSize && s.device === recommendation.device
  const locked = !loaded || saving
  const review = normalizeAutoReviewSettings(s.autoReview)
  const persistence = normalizePersistenceModeSettings(s.persistenceMode)
  const persistenceEnabled = loaded && s.enabled && persistence.enabled
  const currentRunStatus = useChatStore(state => chatId ? state.runStatusByChat[chatId] : undefined)
  const reviewStatusText = reviewStatus?.chatId === chatId ? reviewStatus.text : (liveReviewStatus ?? undefined)
  const autoReviewDisplay = describeAutoReviewStatus(reviewStatusText, currentRunStatus?.error ?? undefined)
  const autoReviewStatusLabel = autoReviewDisplay?.label
  const currentCheckpoint = checkpointState?.chatId === chatId ? checkpointState : null
  const checkpoint = currentCheckpoint?.value
  useEffect(() => {
    if (!chatId) return
    const onStatus = (event: { chatId: string; text: string }) => {
      if (event.chatId === chatId && event.text.includes('Автопроверка')) {
        setReviewStatus({ chatId, text: event.text })
      }
    }
    const onRunStatus = (event: { chatId: string; status: string }) => {
      if (event.chatId === chatId && event.status === 'running') setReviewStatus(null)
    }
    const removeStatus = window.syntee.on('agent:status', onStatus)
    const removeRunStatus = window.syntee.on('chat:run:status', onRunStatus)
    return () => { removeStatus(); removeRunStatus() }
  }, [chatId])

  useEffect(() => {
    if (!chatId || !persistenceEnabled) return
    let disposed = false
    let pending = false
    const inspect = async () => {
      if (pending) return
      pending = true
      try {
        const value = await window.syntee.assistants.getPersistenceCheckpoint(chatId)
        if (!disposed) setCheckpointState({ chatId, value })
      } catch {
        if (!disposed) setCheckpointState({ chatId, value: null, failed: true })
      } finally { pending = false }
    }
    void inspect()
    const timer = setInterval(() => { if (!document.hidden) void inspect() }, 3000)
    return () => { disposed = true; clearInterval(timer) }
  }, [chatId, persistenceEnabled])

  const resumeCheckpoint = async () => {
    if (!chatId || !checkpoint?.resume || !persistenceEnabled || Date.now() >= checkpoint.deadlineAt || resumeInFlight.current) return
    resumeInFlight.current = true
    setResuming(true)
    try {
      await window.syntee.chat.send({ chatId, content: '', resumePersistence: checkpoint.resume })
      setCheckpointState(state => state?.chatId === chatId ? null : state)
      addToast('Проверка черновика запущена в исходном чате', 'success')
    } catch {
      addToast('Не удалось возобновить проверку. Проверьте состояние исходного чата.', 'error')
    } finally {
      resumeInFlight.current = false
      setResuming(false)
    }
  }
  const modelLocked = locked || !s.enabled || setup !== null
  const isReady = status?.serverState === 'ready'

  const visibleLog = log.slice().reverse().filter(entry => logRole === 'all' || entry.role === logRole)
  const lightHardware = hardware?.tier === 'limited' || hardware?.tier === 'unsupported'
  const autoSettings: Partial<AssistantsSettings> = {
    modelSize: 'auto',
    ctxSize: 'auto',
    device: 'auto',
    hintBudgetTokens: lightHardware ? 200 : 300,
    hintCooldownRounds: lightHardware ? 3 : 2,
    navigatorInterval: lightHardware ? 10 : 6,
    janitorScanInterval: 8,
    janitorTailSteps: 10,
    janitorMinSavingsTokens: 300,
  }

  useEffect(() => {
    if (!info) return
    const trigger = infoTrigger.current
    infoClose.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfo(null)
      if (e.key === 'Tab') {
        e.preventDefault()
        infoClose.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      trigger?.focus()
    }
  }, [info])

  return (
    <div className="assistants-tab">
      <SectionTitle description="Подсказки, память и сжатие контекста во время работы агента.">
        Мини-агенты
      </SectionTitle>

      <section className="assistants-hardware" aria-label="Оценка ПК" aria-busy={checking}>
        <span className="assistants-hardware-icon"><AppIcon name="cpu" size="sm" /></span>
        <div className="assistants-hardware-copy" aria-live="polite">
          <strong>{hardware ? TIER_LABELS[hardware.tier] : 'Оценка ПК'}</strong>
          {hardware ? (
            <>
              <p>{hardware.logicalCpus} потоков CPU · {memoryFormat.format(hardware.totalMemoryGiB)} ГиБ RAM
                {hardware.availableMemoryGiB !== null && ` · доступно ${memoryFormat.format(hardware.availableMemoryGiB)} ГиБ`}</p>
              {recommendation ? (
                <p>{recommendedModel?.label} · {contextLabel(recommendation.ctxSize)} · CPU, до {recommendation.threads} потоков</p>
              ) : (
                <p>{hardware.runtimeSupported ? 'Мало памяти для локальной модели.' : 'Для этой платформы нет совместимого движка.'} Janitor и Briefing доступны.</p>
              )}
            </>
          ) : <p>{checking ? 'Проверяем память и процессор…' : 'Оценка ПК недоступна.'}</p>}
        </div>
        <div className="assistants-hardware-actions">
          <button type="button" className="settings-btn assistants-hardware-apply"
            disabled={locked || checking || !hardware || setup !== null}
            onClick={() => void upd(autoSettings, 'Автонастройка применена')}
            title="Подбирает модель, устройство и частоту проверок. Загрузка модели запускается отдельно."
          >
            <AppIcon name="sparkles" size="xs" /> Настроить автоматически
          </button>
          {recommendation && (
            <button type="button" className="settings-btn assistants-hardware-apply" disabled={locked || checking || setup !== null || !!profileApplied}
              onClick={() => upd({ modelSize: recommendation.modelSize, ctxSize: recommendation.ctxSize, device: recommendation.device })}>
              {profileApplied ? 'Профиль зафиксирован' : 'Зафиксировать профиль'}
            </button>
          )}
          <button type="button" className="settings-btn assistants-hardware-refresh" onClick={checkHardware} disabled={checking}
            title="Обновить оценку ПК" aria-label="Обновить оценку ПК"><AppIcon name="refreshCw" size="sm" /></button>
        </div>
      </section>

      {setup && (
        <div className="assistants-setup" role="status">
          <div className="assistants-setup-spinner" aria-hidden="true" />
          <div className="assistants-setup-info">
            <strong>{PHASE_LABELS[setup.phase] ?? 'Настройка…'}</strong>
            <div className="assistants-progress" role="progressbar" aria-label="Настройка модели" aria-valuenow={setup.percent}>
              <div style={{ width: `${setup.percent}%` }} />
            </div>
          </div>
        </div>
      )}

      {isReady && !setup && s.enabled && status && (
        <div className="assistants-ready">
          <span className="assistants-dot assistants-dot--ready" />
          <span>Модель работает · {activeModel?.label ?? status.modelSize} · {status.activeDevice === 'gpu' ? 'GPU (Vulkan)' : 'CPU'}{status.active > 0 ? ` · в работе ${status.active}` : ''}{status.queueLength > 0 ? ` · в очереди ${status.queueLength}` : ''}</span>
        </div>
      )}

      {!isReady && !setup && loaded && s.enabled && status && (
        <div className="assistants-ready assistants-ready--off">
          <span className="assistants-dot assistants-dot--stopped" />
          <span>{status.serverState === 'preparing' || status.serverState === 'starting' ? 'Локальная модель запускается…'
            : status.serverState === 'error' ? status.lastError || 'Не удалось запустить локальную модель'
            : status.idleUnloaded ? 'В режиме ожидания · запустится при необходимости'
            : 'Локальная модель ещё не запущена'}</span>
          {recommendation && (
            <button type="button" className="settings-btn assistants-start-button" onClick={start} disabled={locked}>
              {status.modelDownloaded ? 'Запустить' : 'Скачать и запустить'}
            </button>
          )}
        </div>
      )}

      <Group id="assistants-basic" icon="settings" title="Запуск"
        right={<Toggle value={s.enabled} onChange={v => upd({ enabled: v })} disabled={locked} aria-label="Мини-агенты" />}>
        <Field label="Модель" description={modelDescription}>
          <Select
            value={s.modelSize}
            onChange={v => upd({ modelSize: v as AssistantsSettings['modelSize'] })}
            options={MODEL_OPTIONS}
            disabled={modelLocked}
          />
        </Field>
        <Field
          label="Контекст модели"
          description={status?.ctxSize ? `Сейчас ${contextLabel(status.ctxSize)} на все слоты.` : 'Длиннее контекст — больше расход памяти.'}
        >
          <Select
            value={String(s.ctxSize)}
            onChange={v => upd({ ctxSize: (v === 'auto' ? 'auto' : Number(v)) as AssistantsSettings['ctxSize'] })}
            options={[
              { value: 'auto', label: 'Авто по ПК' },
              { value: '4096', label: '4K токенов' },
              { value: '8192', label: '8K токенов' },
              { value: '16384', label: '16K токенов' },
              { value: '24576', label: '24K токенов' },
              { value: '32768', label: '32K токенов' },
            ]}
            disabled={modelLocked}
          />
        </Field>

        <Field label="Хранить модель в памяти" description="Время после окончания работы. После выгрузки модель запустится при следующем обращении.">
          <Select
            value={String(s.idleTimeoutMinutes ?? 5)}
            onChange={value => upd({ idleTimeoutMinutes: Number(value) as AssistantsSettings['idleTimeoutMinutes'] })}
            options={[
              { value: '5', label: '5 минут' },
              { value: '15', label: '15 минут' },
              { value: '30', label: '30 минут' },
              { value: '0', label: 'До закрытия приложения' },
            ]}
            disabled={locked}
          />
        </Field>

        <Field
          id="assistants-device"
          label="Устройство"
          description="Vulkan использует видеокарту. При сбое модель запустится на CPU."
        >
          <Select
            value={s.device ?? 'auto'}
            onChange={v => upd({ device: v as AssistantsSettings['device'] })}
            options={[
              { value: 'auto', label: 'Авто по ПК' },
              { value: 'cpu', label: 'Только CPU' },
              { value: 'gpu', label: 'GPU (Vulkan)' },
            ]}
            disabled={modelLocked}
          />
        </Field>
      </Group>

      <Group id="assistants-agents" icon="bot" title="Мини-агенты">
        {AGENTS.map(a => {
          const st = stats[a.key.replace('Enabled', '')]
          return (
            <div className="ma-row" key={a.key}>
              <div className="ma-row-main">
                <div className="ma-row-head">
                  <span className="ma-row-icon" style={{ color: a.color, background: `${a.color}1a` }}><AppIcon name={a.icon} size="xs" /></span>
                  <span className="ma-row-name">{a.name}</span>
                  <button type="button" className="ma-info-btn" onClick={e => { infoTrigger.current = e.currentTarget; setInfo(a) }} aria-label={`Подробнее о ${a.name}`}>
                    <AppIcon name="info" size="xs" />
                  </button>
                </div>
                <p className="ma-row-desc">{a.short}</p>
                {st && (st.fired > 0 || st.skipped > 0) && (
                  <p className="ma-stats">
                    сработал {st.fired} · пропусков {st.skipped}
                    {st.saved > 0 && ` · ≈ −${st.saved >= 1000 ? `${(st.saved / 1000).toFixed(1)}k` : st.saved} токенов`}
                  </p>
                )}
              </div>
              <Toggle value={s[a.key]} onChange={v => upd({ [a.key]: v })} disabled={locked || !s.enabled} aria-label={a.name} />
            </div>
          )
        })}
      </Group>

      <Group id="assistants-review" icon="compass" title="Автопроверка"
        note={!loaded ? undefined : !s.enabled ? 'Мини-агенты выключены' : review.enabled ? 'Включена' : 'Выключена'}>
        <Field id="auto-review-enabled" label="Проверять результат перед ответом"
          description="Основная модель сверит ответ с задачей и результатами инструментов. Она может исправить текст и точечно поправить уже изменённые файлы. Это требует дополнительных токенов.">
          <Toggle aria-label="Автопроверка" value={review.enabled} disabled={locked || !s.enabled}
            onChange={enabled => upd({ autoReview: { ...review, enabled } })} />
        </Field>
        <Field id="auto-review-passes" label="Максимум проходов"
          description={`От 1 до ${AUTO_REVIEW_MAX_PASSES}. Первый проход проверяет результат, следующие — исправления. Если всё в порядке или нет прогресса, агент остановится раньше.`}>
          <div role="group" aria-label="Максимум проходов автопроверки" aria-live="polite">
            <Stepper value={review.maxPasses} min={1} max={AUTO_REVIEW_MAX_PASSES} disabled={locked || !s.enabled || !review.enabled}
              onChange={maxPasses => upd({ autoReview: { ...review, maxPasses } })} />
          </div>
        </Field>
        <div className="assistants-review-explainer">
          <div className="assistants-review-explainer-head">
            <strong>Что учитывается</strong>
            <span className="assistants-review-cost">до 240k токенов на запуск</span>
          </div>
          <ul>
            <li>Критерии: задача, пункты плана и подтверждённые результаты инструментов.</li>
            <li>Стоимость: отдельные запросы проверяющего и исправления; перед каждым запросом резервируется до 24k токенов.</li>
            <li>Eligibility: только обычная задача главного агента; режим плана, цель, оркестрация и субагенты исключают проверку.</li>
          </ul>
          <p>Итог — «Принято», если критерии выполнены; «Остановлено» при лимите проходов, времени, бюджета или отсутствии прогресса; «Не удалось» при ошибке проверяющего.</p>
        </div>
        {autoReviewStatusLabel && autoReviewDisplay && (
          <div className={`assistants-review-status assistants-review-status--${autoReviewDisplay.kind}`} role="status" aria-live="polite">
            <span className="assistants-review-status-label">{autoReviewStatusLabel}</span>
            <span>{autoReviewDisplay.detail}</span>
          </div>
        )}
        {currentRunStatus?.status === 'error' && !autoReviewDisplay && currentRunStatus.error && (
          <div className="assistants-review-status assistants-review-status--failed" role="alert">
            <span className="assistants-review-status-label">Не удалось</span>
            <span>{currentRunStatus.error}</span>
          </div>
        )}
        <p className="settings-card-intro">
          Для обычных задач агента, без режима плана, активной цели и оркестрации. Проверка не повторяет команды и внешние действия. Её можно прервать кнопкой «Стоп».
        </p>
      </Group>

      <Group id="assistants-persistence" icon="clock" title="Persistence Mode"
        note={!loaded ? undefined : !s.enabled ? 'Мини-агенты выключены' : persistence.enabled ? 'Включён' : 'Выключен'}>
        <Field id="persistence-enabled" label="Сохранять ход работы и проверять черновик"
          description="Ответ и проверку выполняет модель чата. На все проходы вместе — до 60 секунд. Только на первом проходе агент может читать проект и править файлы после подтверждения.">
          <Toggle aria-label="Persistence Mode" value={persistence.enabled} disabled={locked || !s.enabled}
            onChange={enabled => upd({ persistenceMode: { ...persistence, enabled } })} />
        </Field>
        <Field id="persistence-mode" label="Профиль ограничений"
          description="Обычный профиль: до 3 проходов, 60 секунд и 40K токенов. Расширенный профиль позволяет настроить пределы, но не снимает жёсткие потолки.">
          <Select value={persistence.mode} disabled={locked || !s.enabled || !persistence.enabled}
            options={[{ value: 'simple', label: 'Обычный' }, { value: 'advanced', label: 'Расширенный' }]}
            onChange={mode => upd({ persistenceMode: normalizePersistenceModeSettings({ ...persistence, mode: mode as 'simple' | 'advanced' }) })} />
        </Field>
        {persistence.mode === 'advanced' && <>
          <Field label="Максимум проходов" description="От 1 до 5; следующий запрос не отправляется после достижения лимита.">
            <Stepper value={persistence.maxPasses} min={1} max={5} disabled={locked || !s.enabled || !persistence.enabled}
              onChange={maxPasses => upd({ persistenceMode: { ...persistence, maxPasses } })} />
          </Field>
          <Field label="Максимум времени, сек." description="От 5 до 60 секунд на весь ответ, включая проверку. Восстановление не сбрасывает таймер.">
            <Stepper value={Math.floor(persistence.maxDurationMs / 1000)} min={5} max={60} step={5}
              disabled={locked || !s.enabled || !persistence.enabled}
              onChange={seconds => upd({ persistenceMode: { ...persistence, maxDurationMs: seconds * 1000 } })} />
          </Field>
          <Field label="Максимум токенов" description="Бюджет на контекст и ответ резервируется до запроса. На провайдерах без лимита генерации режим недоступен.">
            <Stepper value={persistence.maxTokens} min={1000} max={240000} step={1000} disabled={locked || !s.enabled || !persistence.enabled}
              onChange={maxTokens => upd({ persistenceMode: { ...persistence, maxTokens } })} />
          </Field>
        </>}
        {persistenceEnabled && <Field label="Контрольная точка текущего чата"
          description="После остановки или перезапуска можно один раз проверить сохранённый черновик до истечения исходного лимита. Инструменты не запускаются.">
          <div>
            <p role="status" className="settings-card-intro">
              {!chatId ? 'Сначала выберите исходный чат.' : currentCheckpoint?.failed ? 'Не удалось прочитать checkpoint.' :
                !currentCheckpoint ? 'Проверяю состояние…' : !checkpoint ? 'Нет checkpoint для последней задачи.' :
                  `${CHECKPOINT_STATUS[checkpoint.status]} · ${checkpoint.pass}/${checkpoint.passLimit}. ${checkpoint.reason ?? 'Черновик доступен для проверки.'}`}
            </p>
            {checkpoint?.resume && <button type="button" className="settings-btn"
              disabled={locked || resuming} onClick={() => void resumeCheckpoint()}>
              {resuming ? 'Запускаю…' : 'Возобновить проверку черновика'}
            </button>}
          </div>
        </Field>}
      </Group>

      <Group id="assistants-advanced" icon="settings" title="Параметры контекста">
        <p className="settings-card-intro">
          В истории сворачиваются совпадающие результаты. При сжатии уникальных данных Janitor оставляет ссылку на оригинал.
        </p>
        <Field label="Бюджет подсказки" description="Токенов на одну подсказку Watcher.">
          <Stepper value={s.hintBudgetTokens} onChange={v => upd({ hintBudgetTokens: v })} min={100} max={1000} step={50} disabled={locked} />
        </Field>
        <Field label="Пауза между подсказками" description="Минимум ходов.">
          <Stepper value={s.hintCooldownRounds} onChange={v => upd({ hintCooldownRounds: v })} min={1} max={5} step={1} disabled={locked} />
        </Field>
        <Field label="Интервал проверки Janitor" description="Ходов между проверками контекста.">
          <Stepper value={s.janitorScanInterval} onChange={v => upd({ janitorScanInterval: v })} min={2} max={20} step={1} disabled={locked} />
        </Field>
        <Field label="Защищённый хвост Janitor" description="Последние ходы, которые Janitor сохраняет целиком.">
          <Stepper value={s.janitorTailSteps} onChange={v => upd({ janitorTailSteps: v })} min={3} max={30} step={1} disabled={locked} />
        </Field>
        <Field label="Минимальная экономия Janitor" description="Токенов для применения сжатия.">
          <Stepper value={s.janitorMinSavingsTokens} onChange={v => upd({ janitorMinSavingsTokens: v })} min={0} max={2000} step={50} disabled={locked} />
        </Field>
        <Field label="Релевантность подсказок" description="Порог совпадения с памятью в процентах.">
          <Stepper value={Math.round(s.relevanceThreshold * 100)} onChange={v => upd({ relevanceThreshold: v / 100 })} min={30} max={95} step={5} disabled={locked} />
        </Field>
        <Field label="Искать в памяти">
          <Toggle value={s.sources.memory} onChange={v => upd({ sources: { ...s.sources, memory: v } })} disabled={locked} aria-label="Искать в памяти" />
        </Field>
        <Field label="Искать в скиллах">
          <Toggle value={s.sources.skills} onChange={v => upd({ sources: { ...s.sources, skills: v } })} disabled={locked} aria-label="Искать в скиллах" />
        </Field>
      </Group>

      <Group id="assistants-log" icon="chart" title="Журнал мини-агентов">
        <div className="assistants-log-toolbar">
          <Select
            value={logRole}
            onChange={value => setLogRole(value as AssistantRole | 'all')}
            options={[{ value: 'all', label: 'Все мини-агенты' }, ...Object.entries(LOG_ROLES).map(([value, label]) => ({ value, label }))]}
          />
          <button type="button" className="settings-btn" onClick={() => void refreshLog()}>
            <AppIcon name="refreshCw" size="xs" /> Обновить
          </button>
        </div>
        {logFailed && <p role="status" className="settings-card-intro">Не удалось обновить журнал.</p>}
        {visibleLog.length === 0 && !logFailed && <p className="assistants-log-empty">Событий пока нет</p>}
        {visibleLog.length > 0 && (
          <ul className="assistants-log">
            {visibleLog.map((entry, index) => (
              <li key={`${entry.ts}-${entry.role}-${index}`} className={`assistants-log-entry assistants-log-entry--${entry.role}`}>
                <div className="assistants-log-meta">
                  <span className="assistants-log-role">{LOG_ROLES[entry.role]}</span>
                  <time className="assistants-log-time" dateTime={new Date(entry.ts).toISOString()}>{logDate.format(entry.ts)}</time>
                </div>
                <span className="assistants-log-detail">{entry.detail}</span>
                {entry.tokensSaved ? <span className="assistants-log-saved">≈ −{memoryFormat.format(entry.tokensSaved)} ток.</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Group>

      {createPortal(
        <AnimatePresence>
          {info && (
          <motion.div className="ma-modal-overlay" initial={reduceMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reduceMotion ? 0 : 0.15 }} onClick={() => setInfo(null)}>
            <div className="ma-modal" role="dialog" aria-modal="true" aria-labelledby="assistant-info-title" onClick={e => e.stopPropagation()}>
              <div className="ma-modal-head">
                <span className="ma-row-icon ma-modal-icon" style={{ color: info.color, background: `${info.color}1a` }}><AppIcon name={info.icon} size="sm" /></span>
                <div>
                  <h3 id="assistant-info-title">{info.name}</h3>
                </div>
                <button type="button" className="ma-modal-close" ref={infoClose} onClick={() => setInfo(null)} aria-label="Закрыть"><AppIcon name="x" size="sm" /></button>
              </div>
              <div className="ma-modal-body">
                <p>{info.detail}</p>
                <div className="ma-modal-llm"><AppIcon name="brain" size="xs" />{info.localModel ? 'Использует локальную модель' : 'Работает без локальной модели'}</div>
              </div>
            </div>
          </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </div>
  )
}
