/* Component-light: execute ChatInput's keyboard/send/steer code and relevant effects without Electron. */
const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const ts = require('typescript')

const inputDir = 'src/renderer/src/components/ui/ChatInput'
function parse(file) {
  return ts.createSourceFile(file, readFileSync(join(__dirname, '..', file), 'utf8'), ts.ScriptTarget.Latest, true)
}

function functionNamed(file, name) {
  const declaration = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration?.body, 'Missing production function ' + name)
  return declaration
}

function variableNamed(statements, name) {
  const declaration = statements.filter(ts.isVariableStatement)
    .flatMap(node => [...node.declarationList.declarations])
    .find(node => ts.isIdentifier(node.name) && node.name.text === name)
  assert.ok(declaration?.initializer, 'Missing production variable ' + name)
  return declaration
}

const input = parse(inputDir + '/ChatInput.tsx')
const body = functionNamed(input, 'ChatInput').body.statements
const names = ['handleSend', 'handleSteer', 'handleKeyDown', 'handleKeyUp']
const effects = body.filter(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) &&
  ['useEffect', 'useLayoutEffect'].includes(node.expression.expression.getText(input)) &&
  /\b(?:enterHoldTimer|enterHoldChatRef|enterSteerFired|prevClearTokenRef)\b/.test(node.expression.getText(input)))
assert.ok(effects.length > 0, 'Missing Enter/draft effects')

const markdown = parse('src/shared/attachmentMarkdown.ts')
const action = parse(inputDir + '/ChatInputActionButton.tsx')
const code = [
  functionNamed(markdown, 'stripAttachTokens').getText(markdown).replace(/^export\s+/, ''),
  'const ' + variableNamed(action.statements, 'STEER_HOLD_MS').getText(action),
  'function bind(scope) {',
  'const useLayoutEffect = scope.useEffect;',
  'const { chatId, disabled, isGenerating, onSend, onSteer, liveText, attachments, orchestration, orchestrationBlocked,',
  'enterHoldTimer, enterHoldChatRef, enterSteerFired, setEnterHold, useEffect, window, document, setTimeout, clearTimeout,',
  'historyIdxRef, pluginAutoReqRef, pluginAuto, setPluginAuto, updatePluginAuto, inputHistory, applyHistoryEntry,',
  'prevClearTokenRef, clearDraftToken, liveTextRef, applyLive, textareaRef, mentionDebounceRef, mentionTokenRef,',
  'argPickerCmd, argPickerChoices, argPickerIdx, argPrefix, selectArgChoice, setArgPickerIdx, dismissArgHint, closeArgPicker,',
  'slashCmds, slashIdx, setSlashIdx, setSlashCmds, selectCommand, mentionItems, mentionIdx, setMentionIdx, setMentionItems,',
  'selectMention, selectPluginAuto, uiSounds, sendEffect } = scope;',
  ...names.map(name => 'const ' + variableNamed(body, name).getText(input) + ';'),
  ...effects.map(node => node.getText(input) + ';'),
  'return { handleKeyDown, handleKeyUp };',
  '}',
].join('\n')

const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
const { bind, holdMs } = new Function('"use strict";\n' + outputText + '\nreturn { bind, holdMs: STEER_HOLD_MS };')()

function fakeClock() {
  const pending = new Map()
  let now = 0
  let nextId = 0
  return {
    get size() { return pending.size },
    setTimeout(fn, delay) {
      const id = ++nextId
      pending.set(id, { fn, at: now + delay })
      return id
    },
    clearTimeout(id) { pending.delete(id) },
    advance(ms) {
      const end = now + ms
      while (true) {
        const next = [...pending].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        const [id, job] = next
        pending.delete(id)
        now = job.at
        job.fn()
      }
      now = end
    },
  }
}

const ref = current => ({ current })
const noop = () => {}
function enter({ composing = false, ...overrides } = {}) {
  return {
    key: 'Enter', keyCode: 13, shiftKey: false, repeat: false, nativeEvent: { isComposing: composing },
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    ...overrides,
  }
}

function composer(initial = {}) {
  const clock = fakeClock()
  const actions = []
  const props = {
    chatId: 'a', liveText: 'draft A', clearDraftToken: 0, disabled: false, isGenerating: true, attachments: [],
    orchestration: null, orchestrationBlocked: false, inputHistory: [],
    argPickerCmd: null, argPickerChoices: [], argPickerIdx: 0, argPrefix: '',
    slashCmds: [], slashIdx: 0, mentionItems: [], mentionIdx: 0, pluginAuto: null,
    uiSounds: false, sendEffect: false, ...initial,
  }
  const refs = {
    enterHoldTimer: ref(null), enterHoldChatRef: ref(props.chatId), enterSteerFired: ref(false),
    prevClearTokenRef: ref(props.clearDraftToken), liveTextRef: ref(props.liveText), textareaRef: ref(null),
    historyIdxRef: ref(null), pluginAutoReqRef: ref(0), mentionDebounceRef: ref(null), mentionTokenRef: ref(null),
  }
  const dialog = { open: false }
  let holding = false
  // Render closures are snapshots; refs, the clock and the document remain live.
  const applyLive = next => { props.liveText = refs.liveTextRef.current = next }
  let committed = []
  let queued = []
  function flushEffects() {
    committed = queued.map((effect, index) => {
      const before = committed[index]
      if (effect.deps && before?.deps && effect.deps.length === before.deps.length &&
          effect.deps.every((dep, i) => Object.is(dep, before.deps[i]))) return before
      before?.cleanup?.()
      return { deps: effect.deps, cleanup: effect.run() }
    })
  }
  function render(patch = {}, { deferEffects = false } = {}) {
    Object.assign(props, patch)
    refs.liveTextRef.current = props.liveText
    const { chatId } = props
    queued = []
    const handlers = bind({
      ...props, ...refs, applyLive,
      onSend: text => actions.push(['send', chatId, text]),
      onSteer: (text, attachments) => actions.push(['steer', chatId, text, attachments]),
      selectCommand: item => actions.push(['slash', item]),
      selectMention: item => actions.push(['mention', item]),
      selectArgChoice: item => actions.push(['argument', item]),
      selectPluginAuto: index => actions.push(['plugin', index]),
      setPluginAuto: next => { props.pluginAuto = next },
      setSlashCmds: next => { props.slashCmds = next },
      setMentionItems: next => { props.mentionItems = next },
      closeArgPicker: noop, setArgPickerIdx: noop, setSlashIdx: noop, setMentionIdx: noop,
      dismissArgHint: noop, updatePluginAuto: noop, applyHistoryEntry: noop,
      setEnterHold: value => { holding = value },
      document: {
        querySelector: selector => dialog.open && selector === '.agent-confirm-overlay' ? {} : null,
        execCommand: (...args) => actions.push(args),
      },
      useEffect: (run, deps) => queued.push({ run, deps }),
      window: clock, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    })
    if (!deferEffects) flushEffects()
    return { down: handlers.handleKeyDown, up: handlers.handleKeyUp }
  }
  return {
    actions, clock, dialog, render, flushEffects,
    get holding() { return holding },
    get draft() { return props.liveText },
    unmount() { for (const effect of committed) effect.cleanup?.() },
  }
}

test('short press queues once on release; repeated keydown/keyup cannot duplicate it', () => {
  const h = composer()
  const { down, up } = h.render()
  down(enter())
  h.clock.advance(holdMs - 1)
  down(enter({ repeat: true }))
  assert.equal(h.holding, true)
  assert.equal(h.clock.size, 1)
  assert.deepEqual(h.actions, [])
  up(enter())
  up(enter())
  h.clock.advance(holdMs)
  assert.deepEqual(h.actions, [['send', 'a', 'draft A']])
  assert.equal(h.holding, false)
  assert.equal(h.clock.size, 0)
})

test('hold steers at the production threshold once; repeat does not postpone or restart it', () => {
  const h = composer()
  const { down, up } = h.render()
  down(enter())
  h.clock.advance(holdMs - 1)
  down(enter({ repeat: true }))
  assert.deepEqual(h.actions, [])
  h.clock.advance(1)
  down(enter({ repeat: true }))
  up(enter())
  h.clock.advance(holdMs)
  assert.deepEqual(h.actions, [['steer', 'a', 'draft A', []]])
  assert.equal(h.clock.size, 0)
  assert.equal(h.holding, false)
})

test('chat-switch effect cancels the old hold; its release does not send the new chat draft', () => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  const chatB = h.render({ chatId: 'b', liveText: 'draft B' })
  assert.equal(h.clock.size, 0)
  assert.equal(h.holding, false)
  chatB.up(enter())
  h.clock.advance(holdMs)
  assert.deepEqual(h.actions, [])
  assert.equal(h.draft, 'draft B')
  chatB.down(enter())
  chatB.up(enter())
  assert.deepEqual(h.actions, [['send', 'b', 'draft B']])
})

test('unmount effect cancels a pending hold', () => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  h.unmount()
  assert.equal(h.clock.size, 0)
  h.clock.advance(holdMs)
  assert.deepEqual(h.actions, [])
})

test('IME/229 do not consume Enter; Shift+Enter inserts a newline even with slash suggestions', () => {
  const h = composer({ slashCmds: [{ name: 'help' }] })
  const view = h.render()
  for (const event of [enter({ composing: true }), enter({ keyCode: 229 })]) {
    view.down(event)
    view.up(event)
    assert.equal(event.defaultPrevented, false)
  }
  const shift = enter({ shiftKey: true })
  view.down(shift)
  view.up(shift)
  assert.equal(shift.defaultPrevented, true)
  assert.deepEqual(h.actions, [['insertText', false, '\n']])
  assert.equal(h.clock.size, 0)
})

test('suggestion menus select rather than send; mention beats arguments and slash beats plugins', () => {
  const args = { argPickerCmd: { name: 'mode' }, argPickerChoices: ['safe'] }
  const plugin = { pluginAuto: { idx: 1, data: { suggestions: ['first', 'second'] } } }
  const slash = { name: 'help' }
  const mention = { label: 'file.ts' }
  const cases = [
    [args, ['argument', 'safe']],
    [plugin, ['plugin', 1]],
    [{ ...plugin, slashCmds: [slash] }, ['slash', slash]],
    [{ ...args, mentionItems: [mention] }, ['mention', mention]],
  ]
  for (const [props, selection] of cases) {
    const h = composer(props)
    const view = h.render()
    const event = enter()
    view.down(event)
    view.up(enter())
    h.clock.advance(holdMs)
    assert.equal(event.defaultPrevented, true)
    assert.equal(h.clock.size, 0)
    assert.deepEqual(h.actions, [selection])
  }
})

test('an already-open confirmation overlay blocks ordinary Enter without arming a hold', () => {
  const h = composer()
  h.dialog.open = true
  const view = h.render()
  const event = enter()
  view.down(event)
  view.up(enter())
  assert.equal(event.defaultPrevented, true)
  assert.equal(h.clock.size, 0)
  assert.deepEqual(h.actions, [])
})

test('idle Enter sends immediately, disabled idle rejects it, disabled while generating still allows short enqueue', () => {
  for (const [props, expected] of [
    [{ isGenerating: false }, true],
    [{ isGenerating: false, disabled: true }, false],
    [{ isGenerating: true, disabled: true }, true],
  ]) {
    const h = composer(props)
    const view = h.render()
    view.down(enter())
    assert.equal(h.clock.size, props.isGenerating ? 1 : 0)
    view.up(enter())
    h.clock.advance(holdMs)
    assert.deepEqual(h.actions, expected ? [['send', 'a', 'draft A']] : [])
  }
})

// Expected failures cover only the reproduced outcome. Unexpected regressions
// fail normally, and a production fix makes the same invariant pass without TODO.
function pendingInvariant(t, reason, actual, expected, knownFailure) {
  if (isDeepStrictEqual(actual, knownFailure)) t.todo(reason)
  assert.deepEqual(actual, expected)
}

test('generation end mid-hold must not let the same physical Enter enqueue and then steer', t => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  const stopped = h.render({ isGenerating: false })
  stopped.down(enter({ repeat: true }))
  h.clock.advance(holdMs)
  stopped.up(enter())
  pendingInvariant(t, 'repeat falls through to send; the timeout still sees isGenerating=true', h.actions, [], [
    ['send', 'a', 'draft A'], ['steer', 'a', 'draft A', []],
  ])
})

test('becoming disabled mid-hold must not steer with enabled-state snapshot', t => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  h.render({ disabled: true })
  h.clock.advance(holdMs)
  pendingInvariant(t, 'timeout reads disabled from keydown render', h.actions, [], [['steer', 'a', 'draft A', []]])
})

test('clearDraftToken mid-hold must not resurrect the cleared draft or erase replacement text', t => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  h.render({ clearDraftToken: 1 })
  assert.equal(h.draft, '', 'the production draft-clear effect ran')
  h.render({ liveText: 'new text' })
  h.clock.advance(holdMs)
  pendingInvariant(t, 'draft-clear effect does not invalidate the pending Enter', [h.actions, h.draft],
    [[], 'new text'], [[['steer', 'a', 'draft A', []]], ''])
})

test('keyup in a new chat must not use an old timer before passive effects flush', t => {
  const h = composer()
  h.render().down(enter())
  assert.equal(h.clock.size, 1)
  const chatB = h.render({ chatId: 'b', liveText: 'draft B' }, { deferEffects: true })
  chatB.up(enter())
  h.flushEffects()
  h.clock.advance(holdMs)
  pendingInvariant(t, 'keyup sees the old timer ref without checking which chat owns it', h.actions, [],
    [['send', 'b', 'draft B']])
})

test('a confirmation overlay opening during an active hold must suppress release-based sending', t => {
  const h = composer()
  const view = h.render()
  view.down(enter())
  assert.equal(h.clock.size, 1)
  h.dialog.open = true
  view.up(enter())
  h.clock.advance(holdMs)
  pendingInvariant(t, 'overlay guard only runs at keydown, not keyup', h.actions, [], [['send', 'a', 'draft A']])
})

test('one-turn orchestration must not submit again on auto-repeat while the draft is retained', t => {
  const h = composer({ orchestration: {} })
  h.render().down(enter())
  assert.deepEqual(h.actions, [['send', 'a', 'draft A']])
  assert.equal(h.draft, 'draft A', 'one-turn send waits for the parent clear signal')
  const view = h.render()
  view.down(enter({ repeat: true }))
  view.up(enter())
  pendingInvariant(t, 'non-steering Enter falls through without checking repeat', h.actions, [['send', 'a', 'draft A']], [
    ['send', 'a', 'draft A'], ['send', 'a', 'draft A'],
  ])
})
