/** Exercise the real manual /compact handlers without Electron, a provider or a user DB. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

const read = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
function load(file, dependencies = {}) {
  const exports = {}
  vm.runInNewContext(compile(read(file)), { exports, require: name => dependencies[name] ?? {} })
  return exports
}

const estimateTokens = text => Math.ceil((text ?? '').length / 4)
const usage = {
  estimateTokens, estimateTokensCalibrated: estimateTokens,
  estimateMessagesTokensAsync: async messages => messages.reduce((n, m) => n + 4 + estimateTokens(m.content), 0),
  truncateToTokensAsync: async (text, max) => ({ text: text.slice(0, max * 4), truncated: estimateTokens(text) > max }),
}
const context = load('core/context/contextManager.ts', {
  '../tokens/usageTracker': usage, '../tokens/modelCatalog': { getCatalogModel: () => undefined },
  '../tokens/ModelContextLimits': { getContextLimit: () => 20000 },
  '../../shared/data/builtinModels': { BUILTIN_MODELS: [] },
})
const { Janitor } = load('core/context/janitor.ts', {
  '../tokens/usageTracker': usage, '../../shared/assistants': { JANITOR_MARKER: '[janitor]' },
})
const helpers = load('main/ipc/chatContextHelpers.ts', { '../../shared/attachmentMarkdown': { stripAttachTokens: s => s } })
const { parseCompactArgs } = load('shared/slashCommands.ts')
const ipc = read('main/ipc/chat.ipc.ts')
const begin = ipc.indexOf("ipcMain.handle('chat:compact',")
const end = ipc.indexOf('registerForkIPC()', begin)
assert.ok(begin >= 0 && end > begin)
const handlersJS = compile(ipc.slice(begin, end))
const tick = () => new Promise(resolve => setImmediate(resolve))
const row = (chatId, index, content) => ({ id: `${chatId}-${index}`, chatId, createdAt: index * 10, role: 'user', content })
const original = id => [row(id, 1, `task-${id}: preserve the agreed approach; tests still pending.`)]

// A fresh registry per fixture; all concurrent calls within a fixture share it.
function harness(stream, options = {}) {
  const runs = new Map(), handlers = new Map(), calls = [], events = [], statuses = [], drains = [], extracts = []
  const db = { rows: { A: original('A'), B: original('B') }, summaries: { A: 'prior-A', B: 'prior-B' }, cleared: [] }
  const transaction = fn => () => {
    const before = structuredClone(db)
    try { return fn() } catch (error) { Object.assign(db, before); throw error }
  }
  const send = (channel, payload) => events.push({ channel, ...payload })
  const sender = { isDestroyed: () => false, send }
  const IPC_EVENTS = { CHAT_COMPACT_STREAM: 'chunk', CHAT_COMPACTED: 'success', CONTEXT_USAGE: 'usage' }
  const compaction = load('main/ipc/chatCompaction.ts', {
    uuid: { v4: () => `divider-${events.length}` }, '../../shared/constants': { IPC_EVENTS },
    '../../core/db/messages': { updateMessageToolSteps(id, steps) {
      const message = Object.values(db.rows).flat().find(m => m.id === id)
      message.toolSteps = steps
    } },
  })
  const storeData = {
    contextSettings: {
      rollingEnabled: true, rollingKeepFirst: 2, rollingKeepLast: 20,
      rollingTriggerPct: 85, tokenCounterEnabled: !!options.prompt,
    },
    modelAssignments: ['summary', 'main'].map(role => ({ role, modelId: options.sameModel ? 'shared' : role, providerId: 'mock' })),
  }
  class AIClient {
    constructor(_store, scope) { this.scope = scope }
    async streamChat(messages, cb, role, system, signal) {
      const call = { ...this.scope, role, prompt: messages[0].content, cb, system, signal }
      calls.push(call)
      await stream(call)
    }
  }
  vm.runInNewContext(handlersJS, {
    ...context, ...helpers, ...compaction, AbortController, AIClient, IPC_EVENTS, parseCompactArgs,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, store: { get: key => storeData[key] },
    mainWindow: { getWindow: () => ({ webContents: sender }) }, log() {}, calibrationKey() {},
    activeRuns: new Map(), activeRunMeta: new Map(), compactRuns: runs, contextCalculations: new Map(),
    updateForegroundBusy() {}, emitRunStatus: (_, id, status) => statuses.push(`${id}:${status}`),
    drainQueue: (_, id) => drains.push(id), filterContextHistory: (_, rows) => rows.filter(m => !m.hiddenFromContext),
    getDB: () => ({ transaction }), getMessagesCached: id => db.rows[id], getMessages: id => db.rows[id],
    getChatSummary: id => db.summaries[id], setChatSummary: (id, value) => { db.summaries[id] = value; options.onWrite?.(runs, id) },
    saveMessage: m => { db.rows[m.chatId].push(m); options.onSave?.() }, clearChatLastUsage: id => db.cleared.push(id),
    getChatWorkdirContext: () => null, onCompactionTrigger: async (_, data) => extracts.push(data),
    slimMessagesForUI: rows => rows, getSystemPrompt: options.prompt, buildSnapshotFromEstimate() {},
    buildContextToolSchemas() {}, buildContextUsagePayload: info => info, getChatCost: () => ({}),
    estimateMessagesTokensAsync: options.count ?? usage.estimateMessagesTokensAsync,
  })
  const compact = (id = 'A', args = '') => handlers.get('chat:compact')({ sender }, id, args)
  const cancel = id => handlers.get('chat:compact:cancel')({}, id).cancelled
  return { compact, cancel, runs, calls, events, statuses, drains, extracts, db }
}

function assertUnchanged(h, before) {
  assert.deepEqual(h.db, before)
  assert.equal(h.runs.size, 0)
  assert.equal(h.extracts.length, 0)
  assert.equal(h.events.some(e => e.channel === 'success' || e.channel === 'usage'), false)
}

test('concurrent /compact: one owner, one request and one commit per chat, isolated prompts and signals', async () => {
  const gate = Promise.withResolvers()
  const h = harness(async ({ chatId, cb }) => { await gate.promise; cb.onDone(`result-${chatId}`) })
  const a = h.compact('A', 'full focus-A'), b = h.compact('B', 'full focus-B')
  const duplicates = await Promise.all(Array.from({ length: 10 }, () => h.compact('A')))
  assert.ok(duplicates.every(r => /уже идёт/.test(r.error)))
  await tick()
  assert.equal(h.runs.size, 2)
  assert.equal(h.calls.length, 2)
  assert.equal(new Set(h.calls.map(c => c.signal)).size, 2)
  for (const { chatId, source, prompt } of h.calls) {
    assert.equal(source, 'compaction')
    for (const label of ['task', 'prior', 'focus']) {
      assert.ok(prompt.includes(`${label}-${chatId}`))
      assert.ok(!prompt.includes(`${label}-${chatId === 'A' ? 'B' : 'A'}`))
    }
  }
  gate.resolve()
  const results = await Promise.all([a, b])
  assert.ok(results.every(r => r.stats.tokensSaved > 0))
  assert.deepEqual(h.db.summaries, { A: 'result-A', B: 'result-B' })
  assert.deepEqual(h.drains.sort(), ['A', 'B'])
  assert.deepEqual(h.db.cleared.sort(), ['A', 'B'])
  assert.equal(h.events.filter(e => e.channel === 'success').length, 2)
  assert.equal(h.runs.size, 0)
  assert.match((await h.compact()).error, /Нет новых/)
  assert.equal(h.calls.length, 2, 'already compacted input does not trigger a new request')
})

test('partial token + onError resets the preview and retries once on a distinct main model', async () => {
  const h = harness(({ cb, role }) => {
    if (role === 'summary') { cb.onToken('partial'); cb.onError(new Error('offline')); cb.onDone('partial') }
    else { cb.onToken('fresh'); cb.onDone('fresh') }
  })
  const result = await h.compact()
  assert.equal(result.stats.removedCount, 1)
  assert.deepEqual(h.calls.map(c => c.role), ['summary', 'main'])
  assert.equal(h.calls[0].prompt, h.calls[1].prompt)
  assert.deepEqual(h.events.filter(e => e.channel === 'chunk').map(e => e.chunk ?? 'start'), ['start', 'partial', 'start', 'fresh'])
  assert.equal(h.db.summaries.A, 'fresh')
  assert.equal(h.db.rows.A.at(-1).compactSummary, 'fresh')
  assert.equal(h.extracts.length, 1)
  assert.deepEqual(h.statuses, ['A:compacting', 'A:done'])
})

test('throw, empty, interrupted or failed streams never replace the previous summary or advance the divider', async () => {
  for (const stream of [() => { throw Error('offline') }, ({ cb }) => cb.onDone('  '),
    ({ cb }) => cb.onToken('unfinished'), ({ cb }) => { cb.onToken('partial'); cb.onError(Error('failed')) }]) {
    const h = harness(stream)
    const before = structuredClone(h.db)
    assert.match((await h.compact()).error, /резюме/)
    assertUnchanged(h, before)
    assert.deepEqual(h.calls.map(c => c.role), ['summary', 'main'])
    assert.deepEqual(h.statuses, ['A:compacting', 'A:error'])
    assert.deepEqual(h.drains, ['A'])
  }
  const same = harness(({ cb }) => cb.onError(Error('offline')), { sameModel: true })
  assert.ok((await same.compact()).error)
  assert.equal(same.calls.length, 1, 'no second request to the same provider/model')
})

test('Stop releases only its own chat even if the provider ignores abort; late tokens cannot affect a retry', async () => {
  const gate = Promise.withResolvers()
  const h = harness(async ({ cb, chatId }) => {
    if (chatId === 'A' && h.calls.length === 1) {
      cb.onToken('partial'); await gate.promise; cb.onToken('late'); cb.onDone('late'); return
    }
    if (chatId === 'B') await gate.promise
    cb.onDone(`new-${chatId}`)
  })
  const a = h.compact()
  await tick()
  const b = h.compact('B')
  await tick()
  assert.equal(h.cancel('A'), true)
  await tick()
  assert.equal(h.runs.has('A'), false)
  assert.equal(h.runs.has('B'), true)
  assert.equal((await a).cancelled, true)
  assert.equal(h.calls[0].signal.aborted, true)
  assert.equal(h.calls[1].signal.aborted, false)
  assert.equal(h.db.summaries.A, 'prior-A')
  assert.equal(h.db.rows.A.length, 1)
  assert.ok((await h.compact()).stats)
  gate.resolve()
  await b
  await tick()
  assert.deepEqual(h.db.summaries, { A: 'new-A', B: 'new-B' })
  assert.equal(h.calls.length, 3)
  assert.equal(h.events.some(e => e.chunk === 'late'), false)
  assert.equal(h.statuses.filter(s => s === 'A:cancelled').length, 1)
  assert.equal(h.cancel('A'), false)
  assert.equal(h.runs.size, 0)
})

test('abort during counting, provider AbortError, cancellation inside the transaction and failed save are non-destructive', async () => {
  const pending = Promise.withResolvers()
  const early = harness(() => {}, { count: () => pending.promise })
  const run = early.compact()
  early.cancel('A')
  pending.resolve(200)
  assert.equal((await run).cancelled, true)
  assert.equal(early.calls.length, 0)
  for (const [stream, opts, cancelled] of [
    [({ cb }) => cb.onError({ name: 'AbortError' }), {}, true],
    [({ cb }) => cb.onDone('updated'), { onWrite: (runs, id) => runs.get(id).abort() }, true],
    [({ cb }) => cb.onDone('updated'), { onSave: () => { throw Error('transaction failed') } }, false],
  ]) {
    const h = harness(stream, opts)
    const before = structuredClone(h.db)
    const result = await h.compact()
    assert.ok(result.error)
    assert.equal(!!result.cancelled, cancelled)
    assert.equal(h.calls.length, 1)
    assertUnchanged(h, before)
  }
})

test('short exchange: omit placeholders, preserve focus and decisions, reject a longer response', async () => {
  const h = harness(({ cb }) => cb.onDone('irrelevant '.repeat(100)))
  const before = structuredClone(h.db)
  assert.match((await h.compact()).error, /не уменьшает/)
  assertUnchanged(h, before)
  const { system } = h.calls[0]
  for (const topic of ['Goal', 'Key Decisions', 'Remaining Work', 'unfinished steps', 'without headings']) assert.ok(system.includes(topic))
  const { userContent } = context.buildSummaryPrompt([{ role: 'user', content: `objective ${'x'.repeat(5000)} pending verification` }], 'prior decision', 'focus')
  assert.match(userContent, /prior decision[\s\S]*focus[\s\S]*objective[\s\S]*pending verification/)
})

const call = (id, name = 'search_code') => ({ id, type: 'function', function: { name, arguments: '{}' } })
const output = (id, messageId) => ({ role: 'tool', messageId, tool_call_id: id, name: 'search_code', content: `output-${id}` })
const old = { role: 'user', content: 'Old request: compress this section, not the last round.', messageId: 'old' }
const settings = { contextLimitTokens: 20000, rollingTriggerPct: 85 }

test('last keeps out-of-order parallel results with the call even across missing or distinct message IDs', async () => {
  const round = [{ role: 'assistant', content: 'latest', messageId: 'tail', tool_calls: [call('a'), call('b')] }, output('b'), output('a', 'other')]
  let input
  const result = await context.applyRollingWindowAsync([old, ...round], settings, async (_, text) => { input = text; return 'old' }, undefined, true, 'last')
  assert.equal(result.compressed, true)
  assert.equal(result.removedCount, 1)
  assert.deepEqual([...result.messages], round)
  assert.doesNotMatch(input, /latest|output-/)
  for (const broken of [[round[0], round[1]], [output('orphan')], [...round, output('b')]]) {
    const messages = [old, ...broken]
    const rejected = await context.applyRollingWindowAsync(messages, settings, async () => 'bad', undefined, true, 'last')
    assert.equal(rejected.reason, 'incomplete_tools')
    assert.equal(rejected.messages, messages)
  }
})

test('trim-only changes only eligible outputs, never a reused callId, protected result or last eight; retry is a no-op', async () => {
  const h = harness(() => { throw Error('unexpected provider call') })
  const ids = ['reuse', 'reuse', 'failed', 'image', 'ok', ...Array.from({ length: 8 }, (_, i) => `recent-${i}`)]
  const steps = ids.flatMap((id, i) => [
    { type: 'tool_call', toolName: 'read_file', callId: id, content: '' },
    { type: 'tool_result', callId: id, content: `${i}:` + 'x'.repeat(4000), success: id !== 'failed', ...(id === 'image' ? { imagePaths: ['image'] } : {}) },
  ])
  h.db.rows.A = [{ ...row('A', 1, 'agent'), role: 'assistant', toolSteps: steps }]
  const originalSteps = structuredClone(steps)
  const result = await h.compact('A', 'last')
  assert.equal(result.stats.removedCount, 0)
  assert.equal(h.db.summaries.A, 'prior-A')
  assert.equal(h.db.rows.A.at(-1).compactSummary, 'prior-A')
  assert.deepEqual(steps, originalSteps)
  // Normalize VM prototypes just as the DB serialization boundary would.
  const saved = structuredClone(h.db.rows.A[0].toolSteps)
  assert.equal(saved.length, originalSteps.length)
  saved.forEach((step, i) => {
    if (step.type === 'tool_result' && step.callId === 'ok') {
      assert.ok(step.content.length < 400)
      assert.deepEqual({ ...step, content: originalSteps[i].content }, originalSteps[i])
    } else assert.deepEqual(step, originalSteps[i])
  })
  assert.ok((await h.compact('A', 'last')).error)
  assert.equal(h.db.rows.A.length, 2)
  assert.equal(h.calls.length, 0)
})

test('Janitor resolves call IDs within the current round, never against a future call or duplicate output', () => {
  const j = new Janitor({ enabled: true, janitorEnabled: true, janitorTailSteps: 1 })
  const round = (name, id) => [{ role: 'assistant', content: '', tool_calls: [call(id, name)] },
    { ...output(id), name, content: 'detailed output '.repeat(600) }]
  const protectedRound = round('edit_file', 'reused')
  const ambiguous = round('search_code', 'bad')
  const messages = [...protectedRound, ...ambiguous, { ...ambiguous[1] }, ...round('search_code', 'reused')]
  assert.equal(j.scan(messages, 10, 'deep', 1).actions.length, 0)
})
