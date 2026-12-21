import { useCallback, useEffect, useRef } from 'react'
import type { Attachment } from '../../../../../shared/types'
import { splitByAttachTokens } from '../../../../../shared/attachmentMarkdown'
import { SLASH_COMMANDS } from '../../../../../shared/slashCommands'
import type { SlashCommand } from '../../../../../shared/slashCommands'

// ── contentEditable-редактор с inline-вложениями ───────────────────────────
//
// Замена textarea: вложения живут ПРЯМО В ТЕКСТЕ на месте вставки (как в
// ChatGPT) — картинка/чип файла сидит в потоке текста, после него можно
// продолжать печатать. Удаляется Backspace'ом (нативно для
// contenteditable=false inline-элемента) или крестиком на чипе.
//
// Сериализация: DOM → строка, где чип = токен [[attach:<id>]]. Value хранит
// токены — позиция вложения переживает рестарт (черновик в БД) и попадает в
// message.content (рендер в чате восстанавливает чипы на местах).
//
// React НЕ управляет children этого div (suppressContentEditableWarning):
// DOM мутируется пользователем и императивно (вставка чипов), React-рендер
// не перезаписывает каретку. Синхронизация односторонняя: input → onChange;
// внешние изменения value (история, голос, смена чата) → rebuild DOM.

/** Публичный API редактора для хуков (вставка чипов, каретка, фокус). */
export interface EditorApi {
  focus: () => void
  /** Позиция каретки в сериализованном тексте (с токенами). */
  getCaretOffset: () => number
  setCaretOffset: (offset: number) => void
  /** Вставляет чип вложения на позицию каретки (пробел после + каретка за ним). */
  insertAttachmentAtCaret: (att: Attachment) => void
  /** Удаляет чип(ы) вложения из DOM (idempotent) + emit onChange. */
  removeAttachmentChip: (id: string) => void
  scrollToBottom: () => void
}

/** Сериализует DOM редактора в строку: текст + \n (BR) + токены [[attach:id]]. */
export function serializeEditor(el: HTMLElement): string {
  let out = ''
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue ?? ''
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const elm = node as HTMLElement
    if (elm.tagName === 'BR') { out += '\n'; return }
    if (elm.classList.contains('ce-attach')) {
      out += `[[attach:${elm.dataset.id ?? ''}]]`
      return
    }
    // Реплай-чипы НЕ сериализуются (визуальный слой в потоке текста):
    // метаданные реплаев живут в state родителя (replyTo), value остаётся
    // чистым — черновик в БД не содержит служебных токенов реплаев.
    if (elm.classList.contains('ce-reply')) return
    // div/p (могут появиться от неперехваченного drop) — текст + перенос
    elm.childNodes.forEach(walk)
    if (elm.tagName === 'DIV' || elm.tagName === 'P') out += '\n'
  }
  el.childNodes.forEach(walk)
  return out
}

/** Длина узла в сериализованном тексте. */
function nodeLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue?.length ?? 0
  if (node.nodeType !== Node.ELEMENT_NODE) return 0
  const elm = node as HTMLElement
  if (elm.tagName === 'BR') return 1
  if (elm.classList.contains('ce-attach')) return `[[attach:${elm.dataset.id ?? ''}]]`.length
  if (elm.classList.contains('ce-reply')) return 0
  let len = 0
  elm.childNodes.forEach(n => { len += nodeLength(n) })
  if (elm.tagName === 'DIV' || elm.tagName === 'P') len += 1
  return len
}

/** Каретка в конец редактора. */
function placeCaretEnd(el: HTMLElement): void {
  el.focus()
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  sel.removeAllRanges()
  sel.addRange(range)
}

/**
 * Порог, до которого вставка идёт НАТИВНЫМ путём (execCommand). До него
 * editing-пайплайн Blink отрабатывает за единицы миллисекунд и заодно кладёт
 * вставку в undo-стек (Ctrl+Z после вставки работает как раньше).
 * Выше — окно подвешивается на секунды, там вставляем напрямую.
 */
const NATIVE_PASTE_MAX_CHARS = 32_768

/**
 * Вставка plain-текста на каретку.
 *
 * Возвращает true, если текст вставлен ПРЯМОЙ мутацией DOM — тогда нативного
 * `input`-event не было и вызывающая сторона обязана сама позвать emitChange().
 *
 * - мелкий текст → document.execCommand('insertText'): нативный путь, undo и
 *   каретка как раньше;
 * - крупный текст → insertPlainText: на сотнях КБ execCommand подвешивает окно.
 */
function pastePlainText(el: HTMLElement, text: string): boolean {
  if (!text) return false
  if (text.length <= NATIVE_PASTE_MAX_CHARS) {
    document.execCommand('insertText', false, text)
    return false
  }
  insertPlainText(el, text)
  return true
}

/**
 * Вставляет plain-текст на каретку ОДНИМ текстовым узлом (замена
 * document.execCommand('insertText')).
 *
 * Почему не execCommand: для больших вставок (десятки-сотни КБ) Blink гонит
 * их через полный editing-пайплайн — undo-стек, нормализация, разбор на
 * строки/блоки и инвалидация layout на каждой мутации. На мегабайтном тексте
 * это фриз окна на секунды. Прямая вставка Text-узла даёт тот же результат:
 * у редактора `white-space: pre-wrap`, поэтому `\n` рисуется как перенос —
 * ровно так же, как в уже восстановленных из черновика текстовых узлах
 * (rebuild-эффект делает то же самое).
 *
 * ВАЖНО: нативный `input`-event при этом НЕ возникает — вызывающая сторона
 * обязана сама позвать emitChange(), иначе value/черновик не обновится.
 */
function insertPlainText(el: HTMLElement, text: string): void {
  if (!text) return
  el.focus()
  const sel = window.getSelection()
  let range: Range | null = null
  if (sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0)
    // Вставляем только если выделение целиком внутри редактора (иначе —
    // фолбэк в конец, как делал execCommand при отсутствии фокуса).
    if (el.contains(r.startContainer) && el.contains(r.endContainer)) range = r
  }
  if (!range) {
    el.appendChild(document.createTextNode(text))
    placeCaretEnd(el)
    return
  }
  // Каретка/начало выделения внутри чипа (contenteditable=false): вставка
  // «внутрь чипа» развалила бы его разметку — переносим точку вставки за чип.
  const host = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? (range.startContainer as HTMLElement)
    : range.startContainer.parentElement
  const chip = host && host !== el ? host.closest('.ce-attach, .ce-reply') : null
  if (chip && el.contains(chip)) {
    const fixed = document.createRange()
    fixed.setStartAfter(chip)
    if (range.collapsed) fixed.collapse(true)
    else fixed.setEnd(range.endContainer, range.endOffset) // выделение после чипа сохраняем
    range = fixed
  }
  range.deleteContents()
  const node = document.createTextNode(text)
  range.insertNode(node)
  // Каретка в конец вставленного текста.
  const caret = document.createRange()
  caret.setStart(node, node.length)
  caret.collapse(true)
  sel?.removeAllRanges()
  sel?.addRange(caret)
}

/** Позиция каретки в сериализованном тексте (для @mention/slash-детекта). */
function getCaretOffsetIn(el: HTMLElement): number {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return serializeEditor(el).length
  const range = sel.getRangeAt(0)
  if (!el.contains(range.startContainer)) return serializeEditor(el).length
  let offset = 0
  let found = false
  const walk = (node: Node): void => {
    if (found) return
    if (node === range.startContainer) {
      if (node === el) {
        // Каретка между детьми — суммируем длины первых startOffset детей
        for (let i = 0; i < range.startOffset && i < el.childNodes.length; i++) {
          offset += nodeLength(el.childNodes[i])
        }
      } else {
        offset += range.startOffset
      }
      found = true
      return
    }
    if (node.nodeType === Node.TEXT_NODE) { offset += node.nodeValue?.length ?? 0; return }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const elm = node as HTMLElement
    if (elm.tagName === 'BR') { offset += 1; return }
    if (elm.classList.contains('ce-attach')) { offset += `[[attach:${elm.dataset.id ?? ''}]]`.length; return }
    if (elm.classList.contains('ce-reply')) return
    elm.childNodes.forEach(walk)
    if (elm.tagName === 'DIV' || elm.tagName === 'P') offset += 1
  }
  walk(el)
  return found ? offset : serializeEditor(el).length
}

/** Устанавливает каретку на позицию в сериализованном тексте. */
function setCaretOffsetIn(el: HTMLElement, target: number): void {
  el.focus()
  const sel = window.getSelection()
  if (!sel) return
  let acc = 0
  let placed = false
  const walk = (node: Node): void => {
    if (placed) return
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.nodeValue?.length ?? 0
      if (acc + len >= target) {
        const range = document.createRange()
        range.setStart(node, Math.max(0, Math.min(target - acc, len)))
        range.collapse(true)
        sel.removeAllRanges()
        sel.addRange(range)
        placed = true
      }
      acc += len
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const elm = node as HTMLElement
    if (elm.tagName === 'BR') { acc += 1; return }
    if (elm.classList.contains('ce-attach')) { acc += `[[attach:${elm.dataset.id ?? ''}]]`.length; return }
    if (elm.classList.contains('ce-reply')) return
    elm.childNodes.forEach(walk)
    if (elm.tagName === 'DIV' || elm.tagName === 'P') acc += 1
  }
  walk(el)
  if (!placed) placeCaretEnd(el)
}

/** Создаёт DOM-элемент чипа вложения (contenteditable=false, с крестиком). */
function createChipEl(
  att: Attachment,
  onRemove: (id: string) => void,
  onPreview?: (a: Attachment) => void,
): HTMLElement {
  const span = document.createElement('span')
  span.className = `ce-attach ce-attach--${att.kind}`
  span.contentEditable = 'false'
  span.dataset.id = att.id
  // Tooltip: файлы — путь, чат/проект — тип + описание (snippet из @пикера)
  span.title = att.kind === 'chat'
    ? `Чат: ${att.name}${att.snippet ? `\n${att.snippet}` : ''}`
    : att.kind === 'project'
    ? `Проект: ${att.name}${att.snippet ? `\n${att.snippet}` : ''}`
    : att.kind === 'mcp'
    ? `MCP-сервер: ${att.name} — его инструменты будут доступны в этом запросе`
    : att.relPath || att.path || att.name

  if (att.kind === 'image') {
    const img = document.createElement('img')
    img.className = 'ce-attach-thumb'
    img.src = att.dataUrl || (att.path ? `file://${att.path}` : '')
    img.alt = att.name
    img.draggable = false
    span.appendChild(img)
  } else {
    const icon = document.createElement('span')
    icon.className = 'ce-attach-icon'
    // Иконка по типу: файл — document, чат — message-circle, проект — folder
    // (как в @пикере, чтобы чип и пункт меню узнавались одинаково).
    icon.innerHTML =
      att.kind === 'audio'
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'
        : att.kind === 'video'
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>'
        : att.kind === 'chat'
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>'
        : att.kind === 'project'
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>'
        : att.kind === 'mcp'
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>'
        : '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>'
    span.appendChild(icon)
  }

  const name = document.createElement('span')
  name.className = 'ce-attach-name'
  name.textContent = att.name
  span.appendChild(name)

  const rm = document.createElement('button')
  rm.className = 'ce-attach-remove'
  rm.type = 'button'
  rm.title = 'Убрать вложение'
  rm.innerHTML =
    '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
  rm.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    span.remove()
    onRemove(att.id)
  })
  span.appendChild(rm)

  if (onPreview) {
    span.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.ce-attach-remove')) return
      e.stopPropagation()
      onPreview(att)
    })
  }
  return span
}

/** Данные реплай-чипа в редакторе (подмножество ReplyTarget). */
export interface EditorReplyChip {
  id: string
  role: string
  content: string
  attachmentsCount?: number
}

/**
 * Создаёт DOM-элемент реплай-чипа (contenteditable=false) — сидит В ПОТОКЕ
 * ТЕКСТА редактора в самом начале, как inline-чипы вложений. НЕ сериализуется
 * (serializeEditor пропускает .ce-reply) — value остаётся чистым текстом.
 * Наведение — нативный title с полным текстом исходного сообщения (как у
 * чипов вложений): читаемо всегда, не обрезается scroll-контейнером редактора.
 */
function createReplyChipEl(
  reply: EditorReplyChip,
  onRemove: (id: string) => void,
): HTMLElement {
  const span = document.createElement('span')
  span.className = 'ce-reply'
  span.contentEditable = 'false'
  span.dataset.id = reply.id

  const clean = (reply.content || '')
    .replace(/\[\[attach:[a-zA-Z0-9_-]+\]\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const full = (reply.content || '')
    .replace(/\[\[attach:[a-zA-Z0-9_-]+\]\]/g, ' ')
    .trim()
  span.title = `Ответ на ${reply.role === 'user' ? 'ваше сообщение' : 'сообщение Syntee'}:\n` +
    (full.slice(0, 500) || '— сообщение без текста —') +
    (full.length > 500 ? '…' : '') +
    (reply.attachmentsCount ? `\n\nВложений: ${reply.attachmentsCount}` : '')

  const icon = document.createElement('span')
  icon.className = 'ce-reply-icon'
  icon.innerHTML =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>'
  span.appendChild(icon)

  const role = document.createElement('span')
  role.className = 'ce-reply-role'
  role.textContent = reply.role === 'user' ? 'Вы' : 'Syntee'
  span.appendChild(role)

  if (clean || reply.attachmentsCount) {
    const name = document.createElement('span')
    name.className = 'ce-reply-name'
    name.textContent = (clean.slice(0, 60) || `вложение ×${reply.attachmentsCount}`) +
      (clean.length > 60 ? '…' : '')
    span.appendChild(name)
  }

  const rm = document.createElement('button')
  rm.className = 'ce-reply-remove'
  rm.type = 'button'
  rm.title = 'Убрать реплай'
  rm.innerHTML =
    '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
  rm.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    span.remove()
    onRemove(reply.id)
  })
  span.appendChild(rm)

  return span
}

// ── Инлайн-подсветка слеш-команды и enum-аргументов (Discord-стиль) ─────────
//
// Ведущий токен `/name` оборачивается в .ce-cmd, завершённые аргументы,
// совпавшие с choices своей позиции, — в .ce-arg. Обёртки — обычные
// inline-спаны: serializeEditor/nodeLength/caret-хелперы спускаются внутрь
// и считают текст как есть, поэтому сериализация НЕ меняется (value остаётся
// чистым текстом — черновик, отправка и парсер команд ничего о декорации
// не знают).
//
// Правила стабильности: подсвечивается только ПОЛНОЕ имя команды (`/compact`,
// `/compact args…`); частичное `/comp` остаётся текстом — перестройка ведущего
// участка выполняется одной мутацией со старой кареткой, восстановленной по
// сериализованному оффсету (декорация текст не меняет — оффсет валиден до и
// после). Пока структура совпадает с ожидаемой, мутаций нет вовсе: набор
// текста после команды декорацию не трогает.

const CMD_DECOR_CLASS = 'ce-cmd'
const ARG_DECOR_CLASS = 'ce-arg'
const DECOR_NAME_RE = /^\/([a-z0-9_-]+)/i

/** Кусок ведущей строки: существующая декор-обёртка или текстовый узел. */
interface DecorPiece {
  node: HTMLElement | Text
  span: HTMLElement | null
  /** Текст до '\n'. */
  text: string
  /** Остаток узла С '\n' включительно ('' — переноса нет). Только у последнего куска. */
  tail: string
}

/** Ведущая строка редактора: куски до первого '\n'/BR/чипа/блока. */
function collectDecorPieces(el: HTMLElement): { pieces: DecorPiece[]; line: string } {
  const pieces: DecorPiece[] = []
  let node: Node | null = el.firstChild
  // Реплай-чипы — визуальный слой ПЕРЕД текстом, не контент строки.
  while (node && node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).classList.contains('ce-reply')) {
    node = node.nextSibling
  }
  let line = ''
  while (node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node as Text
      const data = t.data ?? ''
      const nl = data.indexOf('\n')
      const text = nl === -1 ? data : data.slice(0, nl)
      pieces.push({ node: t, span: null, text, tail: nl === -1 ? '' : data.slice(nl) })
      line += text
      if (nl !== -1) break
      node = node.nextSibling
      continue
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      const elm = node as HTMLElement
      const cls = elm.classList.contains(CMD_DECOR_CLASS) ? CMD_DECOR_CLASS
        : elm.classList.contains(ARG_DECOR_CLASS) ? ARG_DECOR_CLASS : null
      if (cls) {
        const data = elm.textContent ?? ''
        const nl = data.indexOf('\n')
        const text = nl === -1 ? data : data.slice(0, nl)
        pieces.push({ node: elm, span: elm, text, tail: nl === -1 ? '' : data.slice(nl) })
        line += text
        if (nl !== -1) break
        node = node.nextSibling
        continue
      }
      break // чип вложения / BR / неизвестный или блочный элемент — строка кончилась
    }
    break
  }
  return { pieces, line }
}

/** Ожидаемые декор-участки строки: команда + совпавшие enum-аргументы. */
interface DecorSeg { cls: string; start: number; end: number }

function buildDecorSegs(line: string, customCommands: SlashCommand[]): DecorSeg[] {
  const m = DECOR_NAME_RE.exec(line)
  if (!m) return []
  const name = m[1].toLowerCase()
  // Приоритет builtin — как в parseSlashCommandWithCustom.
  const command = SLASH_COMMANDS.find(c => c.name.toLowerCase() === name)
    ?? customCommands.find(c => c.name.toLowerCase() === name)
  if (!command) return []
  const segs: DecorSeg[] = [{ cls: CMD_DECOR_CLASS, start: 0, end: m[0].length }]
  // Аргументы — только структурированные (у синтезированного из placeholder
  // choices нет, подсвечивать нечего). Токен на позиции аргумента i
  // подсвечивается, только если совпал с одним из choices[i].
  const args = command.arguments
  let pos = m[0].length
  let idx = 0
  while (args && idx < args.length) {
    const ws = /^\s+/.exec(line.slice(pos))
    if (!ws) break
    pos += ws[0].length
    const tok = /^\S+/.exec(line.slice(pos))
    if (!tok) break
    if (!args[idx].choices?.some(c => c.toLowerCase() === tok[0].toLowerCase())) break
    segs.push({ cls: ARG_DECOR_CLASS, start: pos, end: pos + tok[0].length })
    pos += tok[0].length
    idx++
  }
  return segs
}

/** Совпадает ли текущая структура ведущего участка с ожидаемой. */
function decorStructureMatches(pieces: DecorPiece[], segs: DecorSeg[], line: string): boolean {
  type Cur = { cls: string | null; text: string }
  const cur: Cur[] = []
  for (const p of pieces) {
    const cls = p.span
      ? (p.span.classList.contains(CMD_DECOR_CLASS) ? CMD_DECOR_CLASS
        : p.span.classList.contains(ARG_DECOR_CLASS) ? ARG_DECOR_CLASS : null)
      : null
    const last = cur[cur.length - 1]
    // Подряд идущие текстовые узлы схлопываем (браузер их дробит).
    if (cls === null && last && last.cls === null) last.text += p.text
    else cur.push({ cls, text: p.text })
  }
  const exp: Array<{ cls: string | null; text: string }> = []
  let pos = 0
  for (const s of segs) {
    if (s.start > pos) exp.push({ cls: null, text: line.slice(pos, s.start) })
    exp.push({ cls: s.cls, text: line.slice(s.start, s.end) })
    pos = s.end
  }
  if (pos < line.length) exp.push({ cls: null, text: line.slice(pos) })
  if (cur.length !== exp.length) return false
  for (let i = 0; i < cur.length; i++) {
    if (cur[i].cls !== exp[i].cls || cur[i].text !== exp[i].text) return false
  }
  return true
}

/** Перестройка ведущего участка под ожидаемую декорацию (сохраняя каретку). */
function applyDecor(el: HTMLElement, pieces: DecorPiece[], segs: DecorSeg[], line: string): void {
  const sel = window.getSelection()
  const hadCaret = !!sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)
  const caret = hadCaret ? getCaretOffsetIn(el) : -1

  // 1. Схлопываем ведущий участок в один текстовый узел (хвост после '\n'
  //    последнего куска сохраняется — сериализация не меняется).
  const last = pieces[pieces.length - 1]
  const merged = document.createTextNode(line + (last?.tail ?? ''))
  const anchor = pieces[0].node
  anchor.parentNode?.insertBefore(merged, anchor)
  for (const p of pieces) p.node.remove()

  // 2. Оборачиваем ожидаемые участки слева направо: splitText возвращает хвост,
  //    оффсеты последующих сегментов остаются валидными.
  let remaining: Text = merged
  let offset = 0
  for (const s of segs) {
    const token = remaining.data.slice(s.start - offset, s.end - offset)
    if (!token) continue
    const after = remaining.splitText(s.end - offset)
    const tokNode = remaining.splitText(s.start - offset)
    const span = document.createElement('span')
    span.className = s.cls
    span.textContent = token
    tokNode.replaceWith(span)
    remaining = after
    offset = s.end
  }

  if (caret >= 0) setCaretOffsetIn(el, caret)
}

/** Применяет декорацию команды, если структура ведущей строки изменилась. */
function decorateSlashTokens(el: HTMLElement, customCommands: SlashCommand[]): void {
  const { pieces, line } = collectDecorPieces(el)
  if (pieces.length === 0) return
  const segs = buildDecorSegs(line, customCommands)
  if (decorStructureMatches(pieces, segs, line)) return
  applyDecor(el, pieces, segs, line)
}

interface ChatInputEditorProps {
  value: string
  onChange: (text: string) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  /** §steer — keyup нужен для удержания Enter (отпустил раньше 500мс →
   *  обычная отправка, дожал → реплика внедряется в контекст агента). */
  onKeyUp?: (e: React.KeyboardEvent<HTMLDivElement>) => void
  /** Вызывается когда в буфере есть File-объекты (картинки ИЛИ файлы,
   *  скопированные в Проводнике) — хук добавит их как вложения. */
  onPasteImages: (e: React.ClipboardEvent<HTMLDivElement>) => void
  /** Paste текста с markdown-ссылками на файлы (copy из сообщения чата):
   *  хук создаёт вложения + чипы, редактор вырезает ссылки из текста. */
  onPasteLinks?: (text: string) => void
  /** Сериализованный текст ПОСЛЕ пользовательского ввода (не внешних правок
   *  value!) — ChatInput чистит осиротевшие вложения (Backspace по чипу). */
  onUserInput?: (text: string) => void
  attachments: Attachment[]
  onRemoveAttachment: (id: string) => void
  onPreviewAttachment?: (a: Attachment) => void
  /** Реплай-чипы — визуальный слой В ПОТОКЕ ТЕКСТА редактора (в начале).
   *  Не сериализуются: метаданные живут в state родителя (replyTo). */
  replies?: EditorReplyChip[]
  /** Удаление реплая (крестик на чипе ИЛИ Backspace по чипу). */
  onRemoveReply?: (id: string) => void
  /** Кастомные slash-команды (.md) — участвуют в распознавании `/name` для
   *  инлайн-подсветки команды и enum-аргументов (builtin уже включены). */
  customCommands?: SlashCommand[]
  editorApiRef: React.MutableRefObject<EditorApi | null>
  editorRef: React.RefObject<HTMLDivElement>
  placeholder: string
  planningMode?: boolean
  askMode?: boolean
  disabled?: boolean
}

export function ChatInputEditor({
  value,
  onChange,
  onKeyDown,
  onKeyUp,
  onPasteImages,
  onPasteLinks,
  onUserInput,
  attachments,
  onRemoveAttachment,
  onPreviewAttachment,
  replies,
  onRemoveReply,
  customCommands = [],
  editorApiRef,
  editorRef,
  placeholder,
  planningMode,
  askMode,
  disabled,
}: ChatInputEditorProps) {
  // Свежие колбэки для императивно созданных DOM-чипов.
  // Обновление в эффекте (не в рендере — react-hooks/refs): эффект объявлен
  // ДО rebuild-эффекта, поэтому rebuild видит актуальные колбэки.
  const cbsRef = useRef({ onRemoveAttachment, onPreviewAttachment, attachments, replies, onRemoveReply })
  useEffect(() => {
    cbsRef.current = { onRemoveAttachment, onPreviewAttachment, attachments, replies, onRemoveReply }
  })
  const onChangeRef = useRef(onChange)
  useEffect(() => {
    onChangeRef.current = onChange
  })
  const onUserInputRef = useRef(onUserInput)
  useEffect(() => {
    onUserInputRef.current = onUserInput
  })
  // Свежие custom-команды для декорации (emitChange живёт дольше рендера).
  const customCommandsRef = useRef(customCommands)
  useEffect(() => {
    customCommandsRef.current = customCommands
  })
  // Что мы отдали в onChange последним. Пока родитель не переопределил value,
  // DOM уже соответствует этому тексту — сравнивать сериализацию (полный
  // обход дерева) на каждый символ не нужно.
  const lastEmittedRef = useRef<string | null>(null)
  // Есть ли сейчас реплай-чипы в DOM (быстрый выход из sync-эффекта).
  const hasReplyChipsRef = useRef(false)

  // Стабильные обёртки для DOM-чипов: читают cbsRef В МОМЕНТ события.
  // Чип живёт в DOM дольше рендера — прямая ссылка на колбэк захватила бы
  // устаревшее замыкание attachments (крестик на старом чипе затирал
  // вложения, добавленные после его создания).
  const stableRemove = useCallback((id: string) => {
    cbsRef.current.onRemoveAttachment(id)
  }, [])
  const stablePreview = useCallback((a: Attachment) => {
    cbsRef.current.onPreviewAttachment?.(a)
  }, [])
  const stableRemoveReply = useCallback((id: string) => {
    cbsRef.current.onRemoveReply?.(id)
  }, [])

  const emitChange = useCallback(() => {
    const el = editorRef.current
    if (!el) return
    const serialized = serializeEditor(el)
    lastEmittedRef.current = serialized
    el.dataset.empty = serialized === '' ? '1' : ''
    onChangeRef.current(serialized)
    // Декорация команды ПОСЛЕ сериализации: обёртки текст не меняют, serialized
    // остаётся истиной. Мутация DOM безопасна — value уже ушёл родителю
    // (быстрый путь rebuild-эффекта сравнивает строки, не DOM).
    decorateSlashTokens(el, customCommandsRef.current)
    // Синхронизация вложений — ТОЛЬКО на пользовательский ввод (Backspace по
    // чипу). Внешние правки value (отправка: onChangeValue('')) сюда не
    // попадают — вложения не затираются до завершения chat.send.
    onUserInputRef.current?.(serialized)
    // Реплай-чипы: Backspace/Delete выкинул чип из DOM, но реплай ещё в
    // state родителя — синхронизируем (иначе чип вернётся при следующем
    // sync-эффекте). Крестик на чипе вызывает onRemoveReply сам.
    // Обход DOM только когда реплаи вообще есть — в обычном наборе их нет.
    const replies = cbsRef.current.replies ?? []
    if (replies.length === 0) return
    const presentReplies = new Set<string>()
    el.querySelectorAll('.ce-reply').forEach(n => {
      const id = (n as HTMLElement).dataset.id
      if (id) presentReplies.add(id)
    })
    for (const r of replies) {
      if (!presentReplies.has(r.id)) cbsRef.current.onRemoveReply?.(r.id)
    }
  }, [editorRef])

  // ── Rebuild DOM при внешнем изменении value ──
  // Пользовательский ввод не попадает сюда (serialize === value → skip),
  // поэтому каретка при печати не трогается. Внешние изменения (история,
  // голос, смена чата, mention-замена) → полная пересборка + каретка в конец.
  // attachments в deps + форс при заглушках: draft-вложения могут прийти из
  // БД ПОЗЖЕ текста черновика — тогда чипы-заглушки заменяются настоящими.
  useEffect(() => {
    const el = editorRef.current
    if (!el) return
    const hasMissing = el.querySelector('.ce-attach--missing') !== null
    if (!hasMissing) {
      // Быстрый путь: value — это ровно то, что мы сами отдали в onChange,
      // значит DOM уже актуален. Раньше здесь на каждый символ гонялся
      // serializeEditor (полный обход дерева) только чтобы убедиться в этом.
      if (lastEmittedRef.current === value) {
        el.dataset.empty = value === '' ? '1' : ''
        return
      }
      if (serializeEditor(el) === value) {
        el.dataset.empty = value === '' ? '1' : ''
        lastEmittedRef.current = value
        return
      }
    }
    el.innerHTML = ''
    for (const seg of splitByAttachTokens(value)) {
      if (seg.type === 'text') {
        el.appendChild(document.createTextNode(seg.text))
      } else {
        const att = cbsRef.current.attachments.find(a => a.id === seg.id)
        if (att) {
          el.appendChild(createChipEl(att, stableRemove, stablePreview))
        } else {
          // Вложение не найдено в массиве — заглушка (сериализация не разъедется)
          const stub = document.createElement('span')
          stub.className = 'ce-attach ce-attach--missing'
          stub.contentEditable = 'false'
          stub.dataset.id = seg.id
          stub.textContent = 'вложение'
          el.appendChild(stub)
        }
      }
    }
    placeCaretEnd(el)
    el.dataset.empty = value === '' ? '1' : ''
    // Восстановить декорацию команды после пересборки DOM из value.
    decorateSlashTokens(el, customCommandsRef.current)
    // DOM собран ровно из value — фиксируем, чтобы следующие рендеры с тем же
    // value (attachment-массив, реплаи) не пересобирали редактор заново.
    lastEmittedRef.current = value
  }, [value, attachments, editorRef, stableRemove, stablePreview])

  // ── Синхронизация реплай-чипов (ПОСЛЕ rebuild — он вытирает innerHTML) ──
  // Чипы живут в DOM редактора как визуальный слой: добавляются в НАЧАЛО
  // текста в порядке replies. value в deps: rebuild (внешняя правка черновика)
  // вытирает чипы — этот эффект восстанавливает их сразу после.
  // При любом расхождении множества — полная пересборка (чипов мало, дёшево):
  // гарантирует правильный порядок при инкрементальных добавлениях.
  useEffect(() => {
    const el = editorRef.current
    if (!el) return
    const list = replies ?? []
    // Быстрый выход: реплаев нет и чипов в DOM тоже нет. Иначе на КАЖДЫЙ
    // символ выполнялся querySelectorAll по всему содержимому редактора.
    if (list.length === 0 && !hasReplyChipsRef.current) return
    const listIds = list.map(r => r.id).join('\u0000')
    const domIds: string[] = []
    el.querySelectorAll('.ce-reply').forEach(n => {
      const id = (n as HTMLElement).dataset.id
      if (id) domIds.push(id)
    })
    hasReplyChipsRef.current = domIds.length > 0
    if (listIds === domIds.join('\u0000')) return
    el.querySelectorAll('.ce-reply').forEach(n => n.remove())
    for (let i = list.length - 1; i >= 0; i--) {
      el.insertBefore(createReplyChipEl(list[i], stableRemoveReply), el.firstChild)
    }
    hasReplyChipsRef.current = list.length > 0
  }, [value, replies, editorRef, stableRemoveReply])

  // ── Вставка чипа вложения на каретку ──
  const insertAttachmentAtCaret = useCallback(
    (att: Attachment) => {
      const el = editorRef.current
      if (!el) return
      el.focus()
      const chip = createChipEl(att, stableRemove, stablePreview)
      const sel = window.getSelection()
      if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        const range = sel.getRangeAt(0)
        range.deleteContents()
        range.insertNode(chip)
        // Пробел после чипа + каретка на него — текст не прилипает к чипу
        const tail = document.createTextNode(' ')
        chip.after(tail)
        const r = document.createRange()
        r.setStart(tail, 1)
        r.collapse(true)
        sel.removeAllRanges()
        sel.addRange(r)
      } else {
        el.appendChild(chip)
        el.appendChild(document.createTextNode(' '))
        placeCaretEnd(el)
      }
      emitChange()
    },
    [editorRef, emitChange, stableRemove, stablePreview],
  )

  const removeAttachmentChip = useCallback(
    (id: string) => {
      const el = editorRef.current
      if (!el) return
      el.querySelectorAll(`.ce-attach[data-id="${CSS.escape(id)}"]`).forEach(n => n.remove())
      emitChange()
    },
    [editorRef, emitChange],
  )

  // ── Публичный API ──
  useEffect(() => {
    editorApiRef.current = {
      focus: () => editorRef.current?.focus(),
      getCaretOffset: () => (editorRef.current ? getCaretOffsetIn(editorRef.current) : 0),
      setCaretOffset: (o: number) => {
        if (editorRef.current) setCaretOffsetIn(editorRef.current, o)
      },
      insertAttachmentAtCaret,
      removeAttachmentChip,
      scrollToBottom: () => {
        const el = editorRef.current
        if (el) el.scrollTop = el.scrollHeight
      },
    }
    return () => { editorApiRef.current = null }
  }, [editorApiRef, editorRef, insertAttachmentAtCaret, removeAttachmentChip])

  // ── Paste: картинки/файлы → наружу (добавит Attachment + чип); текст с
  //    markdown-ссылками на файлы (copy из сообщения) → onPasteLinks
  //    (восстановит вложения чипами); остальной текст → plain ──
  const handlePasteInner = (e: React.ClipboardEvent<HTMLDivElement>) => {
    // File-объекты в буфере: картинка из скриншота/браузера ИЛИ файл,
    // скопированный в Проводнике (Ctrl+C → Ctrl+V). Оба — во вложения.
    if ((e.clipboardData?.files?.length ?? 0) > 0) {
      onPasteImages(e)
      return
    }
    const items = e.clipboardData?.items
    if (items) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          onPasteImages(e)
          return
        }
      }
    }
    // Текст — всегда plain (вырезаем форматирование из буфера)
    e.preventDefault()
    const text = e.clipboardData?.getData('text/plain') ?? ''
    if (!text) return
    const el = editorRef.current
    if (!el) return
    // Copy из сообщения содержит ![name](file://...) / [name](file://...) —
    // восстанавливаем вложения чипами, сами ссылки из текста вырезаем.
    if (onPasteLinks && text.includes('](file://')) {
      const stripped = text
        .replace(/!?[ \t]*\[[^\]]*\]\(file:\/\/[^)]+\)[ \t]*/g, '')
        .replace(/[ \t]{2,}/g, ' ')
      const toInsert = stripped.trim() ? stripped.trim() + ' ' : ''
      if (toInsert && pastePlainText(el, toInsert)) emitChange()
      onPasteLinks(text)
      return
    }
    // Мелкий текст — нативный execCommand (undo как раньше), крупный —
    // прямая вставка узла без editing-пайплайна: см. pastePlainText.
    if (pastePlainText(el, text)) emitChange()
  }

  // ── Drop: файлы не вставляем сами (браузер вставил бы <img>/<a>) —
  //    preventDefault обязателен, внешний onDrop на .chat-input-box добавит
  //    вложение. Текст — plain-вставка. ──
  const handleDropInner = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (e.dataTransfer.types.includes('Files')) return
    const text = e.dataTransfer.getData('text/plain')
    const el = editorRef.current
    if (!text || !el) return
    if (pastePlainText(el, text)) emitChange()
  }

  return (
    <div
      ref={editorRef}
      className={`chat-input-editor selectable${planningMode ? ' chat-input-editor--planning' : ''}${askMode && !planningMode ? ' chat-input-editor--ask' : ''}`}
      contentEditable={!disabled}
      suppressContentEditableWarning
      role="textbox"
      aria-multiline="true"
      aria-label={placeholder}
      data-placeholder={placeholder}
      data-empty="1"
      spellCheck={false}
      onInput={emitChange}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onPaste={handlePasteInner}
      onDrop={handleDropInner}
    />
  )
}
