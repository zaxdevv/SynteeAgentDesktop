import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import ActivityStrip, { type ActivityItem } from './ActivityStrip'
import { useChatStore } from '../../../store/chat.store'
import { usePersistenceCheckpoint } from '../../../hooks/useAgentEvents'
import { isCodeMapPhaseTerminal, isCodeMapSemanticSettled, isCodeMapStateUsable, type CodeMapProgress } from '../../../../../shared/projectMap'

const ASSIST_LABELS: Record<string, string> = {
  binary: 'Скачиваю движок',
  model: 'Скачиваю модель',
  starting: 'Запускаю сервер',
  ready: 'Помощники готовы',
  error: 'Ошибка настройки',
}

const MAP_LABELS: Record<string, string> = {
  scanning: 'Сканирую файлы',
  parsing: 'Разбираю код',
  resolving: 'Строю связи',
  semantic: 'Индексирую семантику',
  // partial — терминальная фаза: карта рабочая, но инвентарь файлов неполон.
  partial: 'Карта неполная',
  ready: 'Карта готова',
  error: 'Ошибка карты',
}

type AssistPhase = { phase: string; percent: number; error?: string }

/**
 * Источник активностей для единой полоски: настройка мини-агентов и
 * фоновая индексация карт проектов. Оба процесса рендерятся одним
 * переиспользуемым ActivityStrip в футере ввода.
 */
export default function ChatActivityStrip() {
  const [assist, setAssist] = useState<AssistPhase | null>(null)
  const [assistVisible, setAssistVisible] = useState(false)
  const [map, setMap] = useState<CodeMapProgress | null>(null)
  const [mapVisible, setMapVisible] = useState(false)
  // Активный проект открытого чата: чужие проекты не перебивают уведомлениями,
  // пока идёт его индексация (карта и/или семантика). Когда у активного всё
  // готово — прогресс других проектов снова показывается.
  const activeProjectId = useChatStore(s => s.activeProjectId)
  const currentChatId = useChatStore(s => s.currentChatId)
  const persistenceAllowed = useChatStore(s => !!s.chats.find(chat => chat.id === currentChatId && !chat.isIncognito))
  const persistenceRunStatus = useChatStore(s => currentChatId ? s.runStatusByChat[currentChatId]?.status : undefined)
  const persistence = usePersistenceCheckpoint(currentChatId, persistenceAllowed)
  // Стартуем с false: чужие скрыты, пока статус активного не подтверждён —
  // иначе стартовый флуд событий чужих проектов успевает прорваться.
  const activeDoneRef = useRef(false)

  useEffect(() => {
    // Смена активного проекта: пока не знаем его состояние — чужие скрыты,
    // статус запрашиваем у main (карта + семантика). Без проекта — показываем всё.
    activeDoneRef.current = !activeProjectId
    if (!activeProjectId) return
    let cancelled = false
    Promise.all([
      window.syntee.projectMap.getStatus(activeProjectId),
      window.syntee.projectMap.getSemanticStatus(activeProjectId),
    ]).then(([st, sem]) => {
      if (cancelled) return
      // partial — тоже «готово» для целей показа: граф рабочий, иначе полоска
      // чужого проекта висела бы скрытой до бесконечности. Семантика считается
      // завершённой везде, кроме warming: deferred (не запрашивали) и error
      // (лексический фолбэк) сами не перейдут в ready.
      activeDoneRef.current = isCodeMapStateUsable(st.state)
        && (sem.totalDocs === 0 || isCodeMapSemanticSettled(sem.state))
    }).catch(() => { activeDoneRef.current = true })
    return () => { cancelled = true }
  }, [activeProjectId])

  useEffect(() => {
    const unsub = window.syntee.assistants.onSetupProgress(p => {
      setAssist(p)
      setAssistVisible(true)
      if (p.phase === 'ready') setTimeout(() => setAssistVisible(false), 3000)
      if (p.phase === 'error') setTimeout(() => setAssistVisible(false), 6000)
    })
    return () => { unsub() }
  }, [])

  useEffect(() => {
    const unsub = window.syntee.projectMap.onProgress(p => {
      // Чужие проекты не перебивают: показываем только если у активного
      // проекта карта и семантика полностью готовы (или чат без проекта).
      if (activeProjectId && p.projectId !== activeProjectId && !activeDoneRef.current) return
      // Мелкие быстрые правки (инкрементал на пару файлов) — молча, чтобы
      // полоска не надоедала. Показываем только заметные синки/сборки.
      if (p.incremental && (p.changedFiles ?? 0) < 20) return
      // Трекинг готовности активного проекта по его же событиям.
      if (p.projectId === activeProjectId) {
        if (p.semantic) activeDoneRef.current = isCodeMapSemanticSettled(p.semantic.state)
        else if (isCodeMapPhaseTerminal(p.phase)) activeDoneRef.current = true
        else activeDoneRef.current = false
      }
      setMap(p)
      setMapVisible(true)
      // Терминальные фазы (ready / partial / error) сами прячутся — partial
      // не должен висеть спиннером вечно.
      if (p.phase === 'ready') setTimeout(() => setMapVisible(false), 3000)
      if (p.phase === 'partial') setTimeout(() => setMapVisible(false), 8000)
      if (p.phase === 'error') setTimeout(() => setMapVisible(false), 6000)
    })
    return unsub
  }, [activeProjectId])

  const items: ActivityItem[] = []

  if (assistVisible && assist) {
    const busy = assist.phase !== 'ready' && assist.phase !== 'error'
    items.push({
      id: 'assistants',
      state: busy ? 'busy' : assist.phase === 'ready' ? 'ready' : 'error',
      label: ASSIST_LABELS[assist.phase] ?? 'Настройка помощников',
      detail: assist.error,
      percent: assist.percent,
      progress: busy,
    })
  }

  if (persistence?.unavailable) {
    items.push({ id: 'persistence', state: 'error', label: 'Не удалось прочитать Persistence checkpoint' })
  } else if (persistence?.enabled && persistence.value) {
    const checkpoint = persistence.value
    const interrupted = checkpoint.resume !== null && persistenceRunStatus !== 'running' && persistenceRunStatus !== 'queued'
    items.push({
      id: 'persistence',
      state: checkpoint.status === 'completed' ? 'ready'
        : interrupted ? 'warn'
          : checkpoint.status === 'running' ? 'busy'
            : checkpoint.status === 'ready' ? 'busy' : 'warn',
      label: interrupted ? 'Черновик сохранён · проверка прервана'
        : checkpoint.status === 'completed' ? 'Проверка Persistence завершена'
          : checkpoint.status === 'running' ? 'Persistence сохраняет проход'
            : checkpoint.status === 'ready' ? 'Persistence · проход готов'
              : 'Checkpoint Persistence сохранён',
      detail: `Проход ${checkpoint.pass}/${checkpoint.passLimit}`,
    })
  }

  if (mapVisible && map) {
    // partial — терминальная фаза: не спиннер и не «готово», а «неполная».
    const partial = map.phase === 'partial'
    const busy = !isCodeMapPhaseTerminal(map.phase)
    const detail: string[] = []
    if (map.projectName) detail.push(map.projectName)
    if (busy && map.totalFiles > 0) detail.push(`${map.indexedFiles}/${map.totalFiles}`)
    if (busy && (map.pendingProjects ?? 0) > 0) detail.push(`ещё ${map.pendingProjects} пр.`)
    if (partial) {
      if (map.totalFiles > map.indexedFiles) detail.push(`${map.indexedFiles}/${map.totalFiles} файлов`)
      if (map.message) detail.push(map.message)
    }
    if (map.phase === 'ready' && map.message) detail.push(map.message)
    if (map.error) detail.push(map.error)
    items.push({
      id: 'projectMap',
      state: busy ? 'busy' : partial ? 'warn' : map.phase === 'ready' ? 'ready' : 'error',
      label: MAP_LABELS[map.phase] ?? 'Карта проекта',
      detail: detail.join(' · ') || undefined,
      percent: map.percent,
      progress: busy,
    })
  }

  // Слот анимируется по высоте: нет активностей → 0 (не занимает разметку),
  // есть → 12px. Плавное появление/исчезновение, чат не дёргается рывком.
  return (
    <motion.div
      className="chat-activity-slot"
      initial={false}
      animate={{ height: items.length > 0 ? (items.some(item => item.id === 'persistence') ? 28 : 12) : 0, opacity: items.length > 0 ? 1 : 0 }}
      transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
    >
      <ActivityStrip items={items} />
    </motion.div>
  )
}