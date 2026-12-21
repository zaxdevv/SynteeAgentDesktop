/* global require, __dirname */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const sourcePath = path.join(__dirname, '../src/core/agent/persistenceMode.ts')
const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourcePath,
}).outputText
const loaded = { exports: {} }
new Function('require', 'module', 'exports', compiled)(require, loaded, loaded.exports)
const { PersistenceSession, FilePersistenceCheckpointStore, normalizePersistenceSettings, validPersistenceCheckpoint,
  persistenceResumeIssue, persistenceTaskFingerprint, PERSISTENCE_MAX_PASSES, PERSISTENCE_MAX_DURATION_MS, PERSISTENCE_MAX_TOKENS } = loaded.exports
const TASK_FINGERPRINT = persistenceTaskFingerprint('Выполнить задачу')

function memoryStore() {
  let saved = null
  return {
    async save(checkpoint) { saved = structuredClone(checkpoint) },
    async load(chatId) { return saved?.chatId === chatId ? structuredClone(saved) : null },
    peek() { return saved },
    replace(checkpoint) { saved = structuredClone(checkpoint) },
  }
}

function attempt(answer = 'Готово', extra = {}) { return { answer, tokensUsed: 10, ...extra } }
const met = async () => ({ status: 'met', detail: 'Цель подтверждена.' })

async function start(store, {
  chatId = 'chat-1', task = 'Выполнить задачу', taskGeneration = 'generation-1',
  taskFingerprint = persistenceTaskFingerprint(task), settings = { enabled: true }, ...checkpoint
} = {}) {
  return PersistenceSession.start({ ...checkpoint, chatId, task, taskGeneration, taskFingerprint, settings, store })
}

test('disabled by default and advanced settings have hard pass, time, and token ceilings', async () => {
  assert.equal(normalizePersistenceSettings().enabled, false)
  const bounded = normalizePersistenceSettings({ enabled: true, mode: 'advanced', maxPasses: 500, maxDurationMs: 999_999, maxTokens: 9_999_999 })
  assert.equal(bounded.maxPasses, PERSISTENCE_MAX_PASSES)
  assert.equal(bounded.maxDurationMs, PERSISTENCE_MAX_DURATION_MS)
  assert.equal(bounded.maxTokens, PERSISTENCE_MAX_TOKENS)
  const simple = normalizePersistenceSettings({ enabled: true, maxPasses: 1 })
  assert.equal(simple.maxPasses, 3)
  assert.equal(simple.maxDurationMs, 60_000)
  assert.equal(simple.maxTokens, 40_000)
})

test('a checkpoint cannot start without an explicit generation and fingerprint', async () => {
  for (const key of ['taskGeneration', 'taskFingerprint']) {
    const store = memoryStore()
    const input = { chatId: 'chat-1', task: 'Выполнить задачу', taskGeneration: 'generation-1',
      taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store }
    delete input[key]
    await assert.rejects(PersistenceSession.start(input), /Invalid persistence identity or limits/)
    assert.equal(store.peek(), null)
  }

  const store = memoryStore()
  const custom = await start(store, { task: 'Проверить результат', taskGeneration: 'generation-2', settings: { enabled: false } })
  assert.equal(custom.checkpoint.taskGeneration, 'generation-2')
  assert.equal(custom.checkpoint.taskFingerprint, persistenceTaskFingerprint('Проверить результат'))
})

test('ordinary response creates no automatic follow-up when the mode is disabled', async () => {
  const store = memoryStore()
  const session = await start(store, { settings: { enabled: false } })
  let calls = 0
  const result = await session.run({ executePass: async () => { calls++; return attempt() }, verify: met })
  assert.equal(result.status, 'blocked')
  assert.equal(calls, 0)
})

test('goal success returns one final answer and a repeated resume does not emit it again', async () => {
  const store = memoryStore()
  const session = await start(store, { goal: 'Завершить безопасную операцию', facts: ['Подтверждена область'], plan: [{ text: 'Выполнить', status: 'pending' }], boundaries: ['Не выходить за пределы задачи'] })
  let calls = 0
  const result = await session.run({ executePass: async context => { calls++; assert.match(context.checkpoint.goal, /операцию/); return attempt('Итог') }, verify: met })
  assert.equal(result.status, 'completed')
  assert.equal(result.finalAnswer, 'Итог')
  assert.equal(result.checkpoint.facts[0], 'Подтверждена область')
  assert.equal(result.checkpoint.plan[0].text, 'Выполнить')
  const duplicate = await session.run({ executePass: async () => { calls++; return attempt() }, verify: met })
  assert.equal(duplicate.status, 'completed')
  assert.equal(duplicate.finalAnswer, 'Итог')
  assert.equal(calls, 1)
})

test('a failed check requests a bounded correction pass before success', async () => {
  const store = memoryStore()
  const session = await start(store)
  let runs = 0
  const result = await session.run({
    executePass: async context => { runs++; assert.equal(context.pass, runs); return attempt(runs === 1 ? 'Черновик' : 'Исправлено', { facts: [`Проверка ${runs}`] }) },
    verify: async (_, current) => current.answer === 'Исправлено' ? met() : ({ status: 'not_met', detail: 'Исправить результат.' }),
  })
  assert.equal(result.status, 'completed')
  assert.equal(runs, 2)
  assert.equal(result.checkpoint.facts.length, 2)
  assert.equal(result.checkpoint.lastFinding, 'Исправить результат.')
})

test('pass error is persisted as failed', async () => {
  const store = memoryStore()
  const session = await start(store)
  const result = await session.run({ executePass: async () => { throw new Error('provider failed') }, verify: met })
  assert.equal(result.status, 'failed')
  assert.match(store.peek().lastAnswer, /^$/)
})

test('running checkpoint resumes from saved facts and pass without replaying completed work', async () => {
  const store = memoryStore()
  await start(store, { facts: ['Ключевой факт'] })
  await store.save({ ...store.peek(), status: 'running', pass: 1, lastAnswer: 'Сохранённая попытка', tokensSpent: 20 })
  const restored = await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store })
  assert.equal(restored.checkpoint.status, 'ready')
  assert.equal(restored.checkpoint.pass, 1)
  assert.equal(restored.checkpoint.lastAnswer, 'Сохранённая попытка')
  assert.deepEqual(restored.checkpoint.facts, ['Ключевой факт'])
  let passes = 0
  const result = await restored.run({ executePass: async context => { passes++; assert.equal(context.pass, 2); return attempt() }, verify: met })
  assert.equal(result.status, 'completed')
  assert.equal(passes, 1)
})

test('cancel aborts an in-flight wait, saves cancellation, and prevents a duplicate pass', async () => {
  const store = memoryStore()
  const session = await start(store)
  let aborted = false
  const running = session.run({
    executePass: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true })),
    verify: met,
  })
  await new Promise(resolve => setImmediate(resolve))
  await session.cancel()
  assert.equal((await running).status, 'cancelled')
  assert.equal(aborted, true)
  assert.equal(store.peek().status, 'cancelled')
})

test('cancel waits for a pass that ignores abort before persisting terminal state', async () => {
  const store = memoryStore()
  const session = await start(store)
  let release
  const entered = new Promise(resolve => { release = resolve })
  const passGate = new Promise(resolve => { globalThis.__releasePersistencePass = resolve })
  const running = session.run({
    executePass: async () => { release(); await passGate; return attempt('Late answer') }, verify: met,
  })
  await entered
  let cancelFinished = false
  const cancel = session.cancel().then(() => { cancelFinished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelFinished, false)
  globalThis.__releasePersistencePass()
  await Promise.all([running, cancel])
  assert.equal(store.peek().status, 'cancelled')
  delete globalThis.__releasePersistencePass
})

test('pass exhaustion stops before making an extra model call', async () => {
  const store = memoryStore()
  const session = await start(store, { settings: { enabled: true, mode: 'advanced', maxPasses: 2, maxDurationMs: 60_000, maxTokens: 10_000 } })
  let runs = 0
  const result = await session.run({ executePass: async () => { runs++; return attempt() }, verify: async () => ({ status: 'not_met', detail: 'Нужна проверка.' }) })
  assert.equal(result.status, 'exhausted')
  assert.equal(result.checkpoint.pass, 2)
  assert.equal(runs, 2)
})

test('approval suspends a checkpoint and resume waits for a fresh approval-aware pass', async () => {
  const store = memoryStore()
  const session = await start(store)
  const waiting = await session.run({ executePass: async () => attempt('Ожидает', { needsApproval: true }), verify: met })
  assert.equal(waiting.status, 'approval_required')
  const restored = await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store })
  let runs = 0
  const result = await restored.run({ executePass: async () => { runs++; return attempt('Одобрено') }, verify: met })
  assert.equal(result.status, 'completed')
  assert.equal(runs, 1)
})

test('reserved external actions are not repeated after restart and block automatic resume', async () => {
  const store = memoryStore()
  const session = await start(store)
  let externalCalls = 0
  const first = await session.run({
    executePass: async context => {
      assert.equal(await context.reserveAction('charge:stable-1'), true)
      externalCalls++
      throw new Error('process exited after external request')
    }, verify: met,
  })
  assert.equal(first.status, 'failed')
  const restored = await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store })
  assert.equal(restored.checkpoint.actions[0].status, 'uncertain')
  const result = await restored.run({ executePass: async () => { externalCalls++; return attempt() }, verify: met })
  assert.equal(result.status, 'blocked')
  assert.equal(externalCalls, 1)
})

test('verification failure and expired deadline persist a terminal result', async () => {
  const failedStore = memoryStore()
  const failed = await start(failedStore)
  assert.equal((await failed.run({ executePass: async () => attempt(), verify: async () => { throw new Error('check unavailable') } })).status, 'failed')

  const store = memoryStore()
  let clock = 100
  const timed = await start(store, { now: () => clock, settings: { enabled: true, mode: 'advanced', maxPasses: 2, maxDurationMs: 5_000, maxTokens: 2_000 } })
  clock += 5_001
  let calls = 0
  const result = await timed.run({ executePass: async () => { calls++; return attempt() }, verify: met })
  assert.equal(result.status, 'exhausted')
  assert.equal(calls, 0)
})

test('restore requires the exact generation and task fingerprint', async () => {
  const store = memoryStore()
  await start(store)
  assert.equal(await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-2', taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store }), null)
  assert.equal(await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: 'other-task', settings: { enabled: true }, store }), null)
})

test('external action reserve is durable before work and the same stable id cannot be used twice', async () => {
  const store = memoryStore()
  const session = await start(store)
  assert.equal(await session.reserveAction('write:target-1'), true)
  assert.equal(store.peek().actions[0].status, 'reserved')
  assert.equal(await session.reserveAction('write:target-1'), false)
  assert.equal(await session.completeAction('write:target-1', 'Committed'), true)
  assert.equal(store.peek().actions[0].status, 'completed')
})

test('file checkpoints and claims are exclusive and generation-isolated; corrupted limits are rejected', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-checkpoint-fixture-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const a = new FilePersistenceCheckpointStore(root, 'generation-1')
  const b = new FilePersistenceCheckpointStore(root, 'generation-1')
  const attempts = await Promise.allSettled([start(a), start(b)])
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
  const first = await a.load('chat-1')
  const secondStore = new FilePersistenceCheckpointStore(root, 'generation-2')
  const second = await start(secondStore, { taskGeneration: 'generation-2' })
  assert.notEqual(first.id, second.checkpoint.id)
  assert.equal(await secondStore.load('other-chat'), null)
  await assert.rejects(a.save(second.checkpoint), /поколение/)
  assert.deepEqual(await Promise.all([a.claimAction(first, 'write-1'), b.claimAction(first, 'write-1')]), [true, false])
  const draft = { ...first, status: 'running', pass: 1, lastAnswer: 'saved' }
  assert.equal(persistenceResumeIssue(draft, { enabled: true }), null)
  assert.match(persistenceResumeIssue({ ...draft, status: 'approval_required' }, { enabled: true }), /подтверждение/)
  await a.save(draft)
  assert.equal(a.claimResume(draft), true)
  assert.equal(b.claimResume(draft), false)

  for (const corrupt of [
    { tokensSpent: first.tokenLimit + 1 }, { tokenLimit: PERSISTENCE_MAX_TOKENS + 1 }, { pass: first.passLimit + 1 },
    { deadlineAt: first.startedAt + PERSISTENCE_MAX_DURATION_MS + 1 }, { taskFingerprint: 'not-a-fingerprint' },
    { taskGeneration: '' },
  ]) {
    assert.equal(validPersistenceCheckpoint({ ...first, ...corrupt }), false)
    await assert.rejects(a.save({ ...first, ...corrupt }), /checkpoint|поколение/)
  }
})

test('request reservations survive cancellation and reject a late write or second settlement', async () => {
  const store = memoryStore()
  const session = await start(store, { settings: { enabled: true, mode: 'advanced', maxTokens: 2000 } })
  let release
  let ready
  let context
  const entered = new Promise(resolve => { ready = resolve })
  const run = session.run({
    executePass: async active => {
      context = active
      assert.equal(await active.reserveRequest(2001), null)
      const settle = await active.reserveRequest(1400)
      assert.equal(store.peek().tokensSpent, 1400)
      assert.equal(await settle(1000), true)
      assert.equal(await settle(1), false)
      assert.equal(await active.reserveRequest(1001), null)
      assert.equal(await active.reserveAction('filesystem-op'), true)
      await new Promise(resolve => { release = resolve; ready() })
      return attempt('late answer')
    },
    verify: async () => assert.fail('cancelled work may not be verified'),
  })
  await entered
  const stopping = session.cancel()
  assert.equal(await context.completeAction('filesystem-op'), false)
  assert.equal(await context.reserveTokens(1), false)
  release()
  const result = await run
  await stopping
  assert.equal(result.status, 'blocked')
  assert.equal(store.peek().actions[0].status, 'reserved')
  assert.equal(store.peek().lastAnswer, '')
  assert.equal(store.peek().tokensSpent, 1000)
})

test('main recovery offers metadata only for the latest exact user task', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-recovery-fixture-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persisted = new FilePersistenceCheckpointStore(path.join(dir, 'persistence-checkpoints'), 'generation-1')
  await start(persisted)
  const saved = await persisted.load('chat-1')
  await persisted.save({ ...saved, status: 'running', pass: 1, lastAnswer: 'saved draft' })
  const activeRuns = new Map()
  let messages = [{ id: 'generation-1', chatId: 'chat-1', role: 'user', content: 'Выполнить задачу' }]
  let modes = {}
  let workdir
  let incognito = false
  const chatQueues = new Map()
  const stubs = {
    '../../core/db': {
      getMessagesPage: chatId => ({ messages: chatId === 'chat-1' ? messages.slice() : [] }),
      getChatGoal: () => null, getChatModes: () => modes, getChatWorkdirContext: () => ({ workdir }),
      getDB: () => ({ prepare: () => ({ get: () => ({ mode: 'code', is_incognito: Number(incognito) }) }) }),
    },
    '../../core/agent/persistenceMode': loaded.exports,
    './chatShared': { activeRuns, activeRunMeta: new Map(), chatQueues, compactRuns: new Map() },
  }
  const ipcModule = { exports: {} }
  const fileName = path.join(__dirname, '../src/main/ipc/persistenceRecovery.ts')
  const js = ts.transpileModule(fs.readFileSync(fileName, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName,
  }).outputText
  new Function('require', 'module', 'exports', js)(name => stubs[name] ?? require(name), ipcModule, ipcModule.exports)
  const query = (chatId = 'chat-1') => ipcModule.exports.getPersistenceRecovery(dir, chatId, { enabled: true })
  assert.deepEqual((await query()).info.resume, { checkpointId: saved.id, taskGeneration: saved.taskGeneration })
  assert.ok(!JSON.stringify((await query()).info).includes('saved draft'))
  assert.equal(await query('other'), null)
  activeRuns.set('chat-1', {})
  assert.equal((await query()).info.resume, null)
  activeRuns.clear()
  modes = { planningMode: true }
  assert.equal((await query()).info.resume, null)
  modes = {}
  workdir = 'different workspace'
  assert.match((await query()).info.reason, /Рабочая папка изменилась/)
  workdir = undefined
  incognito = true
  assert.equal((await query()).info.resume, null)
  incognito = false
  chatQueues.set('chat-1', [{}])
  assert.equal((await query()).info.resume, null)
  chatQueues.clear()
  const task = messages[0]
  messages = [task, { ...task, id: 'new-generation' }]
  assert.equal(await query(), null, 'same text does not authorize another generation')
  messages = [{ ...task, content: task.content + ' ' }]
  assert.equal(await query(), null, 'editing the original task invalidates recovery')
})
