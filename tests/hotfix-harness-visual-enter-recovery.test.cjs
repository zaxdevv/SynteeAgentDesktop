/* Focused regression contracts for visual sizing, Enter hold, and Persistence recovery visibility. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '')

function extractBraced(source, start) {
  const open = source.indexOf('{', start)
  assert.notEqual(open, -1, `expected block after offset ${start}`)
  let depth = 0
  let quote = null
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    const n = source[i + 1]
    if (lineComment) {
      if (c === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (c === '*' && n === '/') { blockComment = false; i++ }
      continue
    }
    if (quote) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === quote) quote = null
      continue
    }
    if (c === '/' && n === '/') { lineComment = true; i++; continue }
    if (c === '/' && n === '*') { blockComment = true; i++; continue }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return source.slice(open, i + 1)
  }
  throw new Error('Unterminated source block')
}

function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  assert.ok(match, `missing CSS rule ${selector}`)
  return match[1]
}

function fakeClock() {
  let time = 0
  let nextId = 1
  const pending = new Map()
  return {
    pending,
    setTimeout(callback, delay) { const id = nextId++; pending.set(id, { callback, due: time + delay }); return id },
    clearTimeout(id) { pending.delete(id) },
    advance(ms) {
      time += ms
      for (const [id, item] of [...pending]) if (item.due <= time) {
        pending.delete(id)
        item.callback()
      }
    },
  }
}

function keyEvent({ key = 'Enter', repeat = false, shiftKey = false, ctrlKey = false, composing = false, keyCode = 13 } = {}) {
  return {
    key, repeat, shiftKey, ctrlKey, keyCode,
    nativeEvent: { isComposing: composing },
    prevented: false,
    preventDefault() { this.prevented = true },
  }
}

const chatInput = read('src/renderer/src/components/ui/ChatInput/ChatInput.tsx')
const enterStart = chatInput.indexOf("if (e.key === 'Enter' && !e.shiftKey) {")
assert.notEqual(enterStart, -1)
const enterBlock = extractBraced(chatInput, enterStart)
const keyupStart = chatInput.indexOf('const handleKeyUp =')
assert.notEqual(keyupStart, -1)
const keyupBlock = extractBraced(chatInput, keyupStart)
const runEnter = new Function(
  'e', 'window', 'document', 'disabled', 'orchestration', 'onSteer', 'liveText', 'attachments', 'isGenerating', 'chatId',
  'enterHoldTimer', 'enterHoldChatRef', 'enterSteerFired', 'setEnterHold', 'STEER_HOLD_MS', 'handleSteer', 'handleSend', 'stripAttachTokens',
  `return (() => { if (e.nativeEvent.isComposing || e.keyCode === 229) return; if (e.key === 'Enter' && !e.shiftKey) ${enterBlock} })()`,
)
const runKeyUp = new Function(
  'e', 'clearTimeout', 'enterHoldTimer', 'setEnterHold', 'enterSteerFired', 'handleSend',
  'enterHoldChatRef', 'chatId', 'isGenerating', 'document',
  `return (() => { ${keyupBlock} })()`,
)

function enterHarness({ generating = true, steerEnabled = true, text = 'follow up' } = {}) {
  const clock = fakeClock()
  const calls = { sent: 0, steered: 0 }
  const refs = { timer: null, fired: false, hold: false, chat: 'chat-a' }
  const enterHoldTimer = { get current() { return refs.timer }, set current(value) { refs.timer = value } }
  const enterHoldChatRef = { get current() { return refs.chat }, set current(value) { refs.chat = value } }
  const enterSteerFired = { get current() { return refs.fired }, set current(value) { refs.fired = value } }
  const onSteer = steerEnabled ? () => {} : undefined
  const down = e => runEnter(e, { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    { querySelector: () => null }, false, null, onSteer, text, [], generating, refs.chat,
    enterHoldTimer, enterHoldChatRef, enterSteerFired, value => { refs.hold = value }, 500,
    () => { calls.steered++ }, () => { calls.sent++ }, value => value)
  const up = e => runKeyUp(e, clock.clearTimeout, enterHoldTimer, value => { refs.hold = value }, enterSteerFired,
    () => { calls.sent++ }, enterHoldChatRef, refs.chat, generating, { querySelector: () => null })
  return { clock, calls, refs, down, up }
}

test('short Enter tap defers send until keyup and clears its hold timer', () => {
  const h = enterHarness()
  h.down(keyEvent())
  assert.equal(h.calls.sent, 0)
  assert.equal(h.refs.hold, true)
  assert.equal(h.clock.pending.size, 1)
  h.up(keyEvent())
  assert.equal(h.calls.sent, 1)
  assert.equal(h.calls.steered, 0)
  assert.equal(h.refs.timer, null)
  assert.equal(h.clock.pending.size, 0)
})

test('held Enter steers once at 500ms; repeats and keyup do not duplicate the action', () => {
  const h = enterHarness()
  h.down(keyEvent())
  h.down(keyEvent({ repeat: true }))
  assert.equal(h.clock.pending.size, 1)
  h.clock.advance(499)
  assert.equal(h.calls.steered, 0)
  h.clock.advance(1)
  assert.equal(h.calls.steered, 1)
  assert.equal(h.calls.sent, 0)
  h.down(keyEvent({ repeat: true }))
  h.up(keyEvent())
  assert.equal(h.calls.steered, 1)
  assert.equal(h.calls.sent, 0)
  assert.equal(h.refs.fired, false)
})

test('shift Enter and IME composition never arm the hold timer', () => {
  const h = enterHarness()
  h.down(keyEvent({ shiftKey: true }))
  assert.equal(h.clock.pending.size, 0)
  assert.match(chatInput.slice(chatInput.indexOf('const handleKeyDown ='), enterStart), /e\.nativeEvent\.isComposing \|\| e\.keyCode === 229/)
})

test('recovery card contract offers verification and never exposes draft text', () => {
  const source = read('src/renderer/src/components/ui/MessageBubble/MessageBubble.tsx')
  const cardStart = source.indexOf('function PersistenceCheckpointCard(')
  assert.notEqual(cardStart, -1)
  const cardSource = source.slice(cardStart, source.indexOf('\nconst UNVERIFIED_DRAFT_MARKER', cardStart))
  assert.match(cardSource, /Черновик сохранён · проход прерван/)
  assert.match(cardSource, /Возобновить проверку/)
  assert.match(cardSource, /checkpoint\.resume !== null/)
  assert.doesNotMatch(cardSource, /checkpoint\.lastAnswer|checkpoint\.draft|private draft contents/)
  assert.match(cardSource, /role="status"/)
})

test('recovery visibility follows latest user anchor, polls the current chat and reports interrupted checkpoints', () => {
  const bubble = read('src/renderer/src/components/ui/MessageBubble/MessageBubble.tsx')
  const activity = read('src/renderer/src/components/ui/ActivityStrip/ChatActivityStrip.tsx')
  assert.match(bubble, /return latestUser\?\.id === message\.id/)
  assert.match(bubble, /persistenceAnchor && \(persistenceEnabled \|\| persistenceUnavailable\) && \(persistenceCheckpoint \|\| persistenceUnavailable\)/)
  assert.match(activity, /usePersistenceCheckpoint\(currentChatId, persistenceAllowed\)/)
  assert.match(activity, /checkpoint\.resume !== null && persistenceRunStatus !== 'running' && persistenceRunStatus !== 'queued'/)
  assert.match(activity, /Черновик сохранён · проверка прервана/)
})

test('chat rows must be remeasured after width changes and dynamic content expansion', () => {
  const chatPage = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  assert.match(chatPage, /measureChatTrackWidth\(track\)/)
  assert.match(chatPage, /rowHeightsRef\.current\.clear\(\)/)
  assert.match(chatPage, /virtualizer\.measure\(\)/)
  assert.match(chatPage, /virtualizer\.measureElement\(el\)/)
  assert.match(chatPage, /resizeItem\(idx, Math\.ceil\(node\.getBoundingClientRect\(\)\.height\)\)/)
  const observerStart = chatPage.indexOf('const updateTrackWidth =')
  const virtualizerStart = chatPage.indexOf('const virtualizer = useVirtualizer(')
  assert.ok(virtualizerStart < observerStart, 'virtualizer must be initialized before a resize observer closes over it')
})

test('fixed-height activity slot must leave readable line-height room and preserve overflow access', () => {
  const stripCss = read('src/renderer/src/components/ui/ActivityStrip/ActivityStrip.css')
  const inputCss = read('src/renderer/src/components/ui/ChatInput/ChatInput.css')
  const stripRule = rule(stripCss, '.activity-strip')
  const slotRule = rule(inputCss, '.chat-activity-slot')
  const lineHeight = Number(/line-height:\s*([\d.]+)/.exec(stripRule)?.[1])
  assert.ok(lineHeight >= 1, `activity text line-height must be explicit and nonzero: ${lineHeight}`)
  assert.match(stripRule, /align-items:\s*center/)
  assert.match(slotRule, /align-items:\s*center/)
  assert.match(stripCss, /\.activity-strip-item--persistence/, 'Persistence needs a dedicated layout rule')
  assert.match(stripRule, /overflow:\s*hidden/)
  assert.match(slotRule, /overflow:\s*hidden/)
  const activitySource = read('src/renderer/src/components/ui/ActivityStrip/ChatActivityStrip.tsx')
  assert.match(activitySource, /items\.length === 0 \? 0 : items\.some\(item => item\.id === 'persistence'\) \? 38 : 24/)
  assert.match(stripCss, /line-height:\s*1\.15/)
  assert.match(stripCss, /grid-template-rows:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
  assert.match(activitySource, /persistence\?\.enabled && persistence\.value/)
  const stripComponent = read('src/renderer/src/components/ui/ActivityStrip/ActivityStrip.tsx')
  assert.match(stripComponent, /it\.id === 'persistence' \? ' activity-strip-item--persistence'/)
  assert.match(stripComponent, /title=\{it\.detail \? `\$\{it\.label\} · \$\{it\.detail\}` : it\.label\}/)
  assert.match(rule(stripCss, '.activity-strip-item--persistence'), /grid-row:\s*2/)
})
