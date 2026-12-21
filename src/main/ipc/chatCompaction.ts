import type { BrowserWindow } from 'electron'
import { v4 as uuid } from 'uuid'
import { deleteMessageById } from '../../core/db'
import { updateMessageToolSteps } from '../../core/db/messages'
import { IPC_EVENTS } from '../../shared/constants'
import type { Message } from '../../shared/types'
import type { ChatMessage, CompressResult } from '../../core/context/contextManager'

// ─── Compact: helpers для разделителя сжатия контекста ──────────────────────
// Применяется и при авто-компакции (внутри runChatSend), и при ручном /compact
// (chat:compact IPC handler). Разделитель — это system-сообщение с
// slashCommand.name === 'compact', сохраняется в БД через saveMessage.
// compactSummary — снимок резюме на момент сжатия (не меняется при будущих
// компакциях в отличие от chat_summaries, который перетирается).

export function fmtTokensK(n: number): string {
  // Округляем до десятых k (1200 → "1.2k", 18500 → "18.5k", 600 → "0.6k")
  return (Math.round(n / 100) / 10).toLocaleString('ru') + 'k'
}

export function createCompactDivider(chatId: string, opts: {
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  summaryContent: string
  createdAt?: number
  /** Пометка ручного /compact: 'last' | 'full', при фокусе — 'last + фокус'. */
  modeLabel?: string
}): Message {
  const tokensSaved = Math.max(0, opts.tokensBefore - opts.tokensAfter)
  const modeSuffix = opts.modeLabel ? ` (${opts.modeLabel})` : ''
  const content = `Контекст сжат${modeSuffix} • удалено ${opts.removedCount} сообщ. • ${fmtTokensK(opts.tokensBefore)}→${fmtTokensK(opts.tokensAfter)} токенов • сэкономлено ~${fmtTokensK(tokensSaved)}`
  return {
    id: uuid(),
    chatId,
    role: 'system',
    content,
    createdAt: opts.createdAt ?? Date.now(),
    isPinned: 0,
    slashCommand: { name: 'compact', args: '' },
    compactSummary: opts.summaryContent,
    compactStats: {
      removedCount: opts.removedCount,
      tokensBefore: opts.tokensBefore,
      tokensAfter: opts.tokensAfter,
      tokensSaved,
    },
  }
}

export function emitChatCompacted(win: BrowserWindow | null, payload: {
  chatId: string
  dividerMessageId: string
  removedCount: number
  tokensBefore: number
  tokensAfter: number
  trigger: 'auto' | 'manual'
}): void {
  win?.webContents.send(IPC_EVENTS.CHAT_COMPACTED, { ...payload, ts: Date.now() })
}

/**
 * Вычисляет Message.id middle-диапазона (что надо удалить из БД) и удаляет их.
 * Логика симметрична applyRollingWindowAsync: первые keepFirst и последние
 * keepLast Message остаются, middle — удаляется физически (через
 * deleteMessageById). При короткой истории адаптирует keepLast/keepFirst
 * так, чтобы middle содержал хотя бы 1 сообщение.
 *
 * Возвращает реально удалённое кол-во (может отличаться от removedCount в
 * CompressResult, т.к. тот считал ChatMessage, а тут — Message).
 */
export function deleteMiddleMessagesFromDB(history: Message[], keepFirst: number, keepLast: number): number {
  let kf = keepFirst
  let kl = keepLast
  if (history.length <= kf + kl + 1) {
    const newKl = Math.max(0, history.length - kf - 1)
    kl = Math.min(kl, newKl)
    if (kf + kl + 1 > history.length) {
      kf = Math.max(0, history.length - kl - 1)
    }
  }
  if (kf + kl >= history.length || kf < 0 || kl < 0) return 0

  const middle = history.slice(kf, history.length - kl)
  let deleted = 0
  for (const msg of middle) {
    try {
      deleteMessageById(msg.id)
      deleted++
    } catch {
      // уже удалён / не существует — ok
    }
  }
  return deleted
}

/**
 * Возвращает «живое» подмножество истории для AI-контекста: сообщения
 * ПОСЛЕ последнего compaction-divider'а. Старые (summarized) сообщения
 * остаются в БД (UI хранит всю историю), но в контекст модели не грузятся
 * — их заменяет summary в system prompt.
 *
 * Модель: «новый чат + summary». После компакции AI видит только:
 *   summary (в system prompt) + tail + новые сообщения.
 *
 * Divider — это system-сообщение с slashCommand.name === 'compact'. Его
 * createdAt = граница между summarized middle и live tail (первый tail
 * минус 1). Сообщения с createdAt > divider.createdAt = tail + новые.
 * Divider-сообщения сами исключаются (они UI-маркеры, не AI-контекст).
 *
 * Если divider'а нет (первая компакция ещё не было) — live = вся история.
 */
// Legacy in-memory filter for caller-owned ephemeral histories (side/incognito).
// Keep its divider boundary semantics while applying context visibility.
export function getLiveMessages(history: Message[]): Message[] {
  let latestDividerAt = -Infinity
  for (const message of history) {
    if (message.role === 'system' && message.slashCommand?.name === 'compact') {
      latestDividerAt = Math.max(latestDividerAt, message.createdAt)
    }
  }
  return history.filter(message =>
    !(message.role === 'system' && message.slashCommand?.name === 'compact')
    && message.createdAt > latestDividerAt,
  )
}

/**
 * createdAt для divider'а ручного /compact.
 *
 * Divider — это граница AI-контекста: getMessagesAfterLatestCompact берёт
 * сообщения с created_at > divider.created_at. Значит divider обязан стоять
 * ровно ПЕРЕД сохранённым tail'ом (createdAt первого tail Message − 1) —
 * как в авто-компакции внутри runChatSend. Если поставить его на Date.now()
 * (как было раньше), из live-подмножества выпадает и tail, который
 * applyRollingWindowAsync только что сохранил, причём в summary он тоже не
 * попадает (middle его исключает) — последние сообщения исчезают из контекста
 * модели молча.
 *
 * Tail теперь выбирается по целым Message (сегментам), поэтому boundary всегда
 * совпадает с первым tail-Message: округления вверх (и дублирования
 * «часть хода в summary И в live») больше не возникает.
 *
 * Пустой tail (история из одного сообщения) — divider уходит в конец ленты:
 * сохранять нечего, всё ушло в summary.
 */
export function compactDividerCreatedAt(tail: ChatMessage[], liveMessages: Message[]): number {
  if (!tail.length) return liveMessages.at(-1)?.createdAt ?? Date.now()
  const boundary = liveMessages.findIndex(m => m.id === tail[0].messageId)
  // Не сдвигаем границу в конец ленты, если не удалось найти начало раунда.
  // Фильтр БД использует строгое created_at > divider: одинаковые времена
  // по обе стороны границы нельзя разделить без потери или повтора сообщения.
  if (boundary < 0 || (boundary > 0 && liveMessages[boundary - 1].createdAt >= liveMessages[boundary].createdAt)) {
    throw new Error('Не удалось отделить последнее сообщение целиком. История не изменена.')
  }
  return liveMessages[boundary].createdAt - 1
}

/**
 * Применяет ужатые содержимые к шагам tool_result одного Message
 * (маппинг callId → content). Мутирует переданный массив; возвращает true,
 * если что-то изменилось. Чистая функция — вынесена для теста.
 */
export function applyToolTrimToSteps(
  steps: NonNullable<Message['toolSteps']>,
  trimByCallId: Map<string, string>,
): boolean {
  const calls = new Set<string>()
  const targets = new Map<string, typeof steps[number]>()
  const ambiguous = new Set<string>()
  for (const step of steps) {
    const id = step.callId
    if (!id || !trimByCallId.has(id)) continue
    if (step.type === 'tool_call') {
      if (calls.has(id)) ambiguous.add(id)
      calls.add(id)
    } else if (step.type === 'tool_result') {
      if (!calls.has(id) || targets.has(id) || step.success === false || step.pending || step.diff
        || step.imageUrl || step.imagePaths?.length || step.visualAnalysis) ambiguous.add(id)
      targets.set(id, step)
    }
  }
  // Не меняем ни одного шага при неоднозначном или неполном наборе правок.
  if (ambiguous.size || targets.size !== trimByCallId.size) return false
  let changed = false
  for (const [id, step] of targets) {
    const next = trimByCallId.get(id)!
    if (step.content !== next) {
      step.content = next
      changed = true
    }
  }
  return changed
}

/**
 * Сохраняем только явные правки. Полный tail авто-компакции — проекция
 * контекста (маскирование, Janitor), не инструкция переписать tool_steps.
 * Вызывать внутри транзакции setChatSummary + saveMessage(divider).
 */
export function persistTailToolTrim(
  tailOrTrims: ChatMessage[] | NonNullable<CompressResult['toolTrims']>,
  liveMessages: Message[],
): number {
  const edits = new Map<string, Map<string, { before: string; after: string }>>()
  for (const edit of tailOrTrims) {
    if (!('trimmed' in edit)) continue
    const { original, trimmed } = edit
    const { messageId, tool_call_id: id } = original
    if (!messageId || !id || original.role !== 'tool' || original.janitorProtected || original.janitorCollapsed
      || trimmed.messageId !== messageId || trimmed.tool_call_id !== id || trimmed.content.length >= original.content.length) {
      throw new Error('Не удалось определить результат инструмента для сжатия.')
    }
    const byCall = edits.get(messageId) ?? new Map()
    if (byCall.has(id)) throw new Error('Повторяющийся ID вызова инструмента.')
    byCall.set(id, { before: original.content, after: trimmed.content })
    edits.set(messageId, byCall)
  }
  if (!edits.size) return 0

  const rowsById = new Map(liveMessages.map(m => [m.id, m]))
  for (const [msgId, byCall] of edits) {
    const row = rowsById.get(msgId)
    const steps = row?.toolSteps?.map(step => ({ ...step }))
    const targets = new Map<string, string>()
    for (const step of steps ?? []) {
      if (step.type !== 'tool_result' || !step.callId) continue
      const change = byCall.get(step.callId)
      if (change && step.content === change.before && step.success !== false && !step.pending && !step.diff
        && !step.imageUrl && !step.imagePaths?.length && !step.visualAnalysis) targets.set(step.callId, change.after)
    }
    if (!row || row.isPinned || !steps || targets.size !== byCall.size || !applyToolTrimToSteps(steps, targets)) {
      throw new Error('Не удалось сопоставить вызовы и результаты. История не изменена.')
    }
    updateMessageToolSteps(msgId, steps, row.iterations)
  }
  return edits.size
}
