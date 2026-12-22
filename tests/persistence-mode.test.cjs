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

test('one 60 second deadline covers passes and verification even for a legacy 120s profile', async t => {
  const settings = { enabled: true, mode: 'advanced', maxDurationMs: 120_000 }
  assert.equal(PERSISTENCE_MAX_DURATION_MS, 60_000)
  assert.equal(normalizePersistenceSettings(settings).maxDurationMs, 60_000)
  assert.equal(normalizePersistenceSettings({ ...settings, maxDurationMs: 15_000 }).maxDurationMs, 15_000)
  const store = memoryStore()
  let now = 1000
  const session = await start(store, { settings, now: () => now })
  assert.equal(session.checkpoint.deadlineAt, 61_000)
  const verifying = deferred()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = session.run({
    executePass: async () => { now += 52_000; t.mock.timers.tick(52_000); return attempt('partial') },
    verify: async (_, __, signal) => { verifying.resolve(signal); return new Promise(() => {}) },
  })
  const signal = await verifying.promise
  now += 7999; t.mock.timers.tick(7999)
  assert.equal(signal.aborted, false)
  now++; t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal((await result).status, 'exhausted')
  assert.equal(store.peek().lastAnswer, 'partial')
  assert.equal(store.peek().status, 'exhausted')
})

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

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('steer interrupts an abort-ignoring verifier, executes one revised pass, and uses only the new verdict', { timeout: 5000 }, async () => {
  const store = memoryStore()
  const session = await start(store)
  const firstVerify = deferred()
  const lateVerdict = deferred()
  const secondVerify = deferred()
  const newVerdict = deferred()
  const originalTask = session.checkpoint.task
  const revisedTask = 'Используй [REDACTED] и обнови черновик.'
  let originalPasses = 0
  let revisedPasses = 0
  const running = session.run({
    executePass: async context => {
      if (context.pass === 1) {
        originalPasses++
        assert.equal(await context.reserveAction('write:once'), true)
        assert.equal(await context.completeAction('write:once'), true)
        return attempt('original')
      }
      revisedPasses++
      assert.equal(context.checkpoint.task, revisedTask)
      assert.equal(store.peek().task, revisedTask, 'save the criterion before executing the new pass')
      assert.equal(context.signal.aborted, false)
      assert.equal(await context.reserveAction('write:once'), false, 'the new pass must not replay the write')
      return attempt('revised')
    },
    verify: async (checkpoint, draft, signal, reserveRequest) => {
      if (draft.answer === 'original') {
        assert.equal(checkpoint.task, originalTask)
        firstVerify.resolve({ signal, reserveRequest, settle: await reserveRequest(50) })
        return lateVerdict.promise
      }
      assert.equal(checkpoint.task, revisedTask)
      assert.equal(draft.answer, 'revised')
      secondVerify.resolve(signal)
      return newVerdict.promise
    },
  })
  const first = await firstVerify.promise
  assert.equal(session.beginRevision(`  ${revisedTask}  `), true)
  assert.equal(first.signal.aborted, true)
  assert.equal(session.signal.aborted, false)
  const secondSignal = await secondVerify.promise // The first provider has not returned yet.
  assert.notEqual(secondSignal, first.signal)
  assert.equal(secondSignal.aborted, false)
  lateVerdict.resolve({ status: 'met', detail: 'obsolete', finalAnswer: 'obsolete' })
  assert.equal(await first.settle(1), false, 'late usage cannot refund the old reservation')
  assert.equal(await first.reserveRequest(1), null)
  assert.equal(store.peek().finalAnswer, undefined)
  newVerdict.resolve(await met())
  const result = await running
  assert.deepEqual([originalPasses, revisedPasses], [1, 1])
  assert.equal(result.status, 'completed')
  assert.equal(result.finalAnswer, 'revised')
  assert.equal(result.checkpoint.tokensSpent, 70)
})

test('steer supersedes verifySavedDraft even when its met verdict has just resolved', { timeout: 5000 }, async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-resume-steer-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new FilePersistenceCheckpointStore(root, 'generation-1')
  const original = await start(store)
  await store.save({ ...original.checkpoint, status: 'cancelled', pass: 1, lastAnswer: 'saved draft' })
  const binding = { chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true } }
  const reopened = new FilePersistenceCheckpointStore(root, 'generation-1')
  const session = await PersistenceSession.restore({ ...binding, store: reopened })
  const firstVerify = deferred()
  const staleVerdict = deferred()
  const revisedTask = 'Новый критерий без секретов'
  let claims = 0
  const passes = []
  const running = session.run({
    verifySavedDraft: true,
    claimResume: checkpoint => { claims++; return reopened.claimResume(checkpoint) },
    executePass: async context => {
      passes.push(context.pass)
      const checkpoint = await reopened.load('chat-1')
      assert.equal(checkpoint.task, revisedTask)
      assert.equal(checkpoint.id, original.checkpoint.id)
      assert.equal(checkpoint.taskGeneration, binding.taskGeneration)
      assert.equal(checkpoint.taskFingerprint, binding.taskFingerprint)
      assert.equal(checkpoint.deadlineAt, original.checkpoint.deadlineAt)
      assert.match(persistenceResumeIssue(checkpoint, binding.settings), /уточнена/)
      assert.equal(await PersistenceSession.restore({ ...binding, store: reopened }), null)
      return attempt('revised draft')
    },
    verify: (checkpoint, draft, signal) => {
      if (draft.answer === 'saved draft') {
        firstVerify.resolve(signal)
        return staleVerdict.promise
      }
      assert.equal(checkpoint.task, revisedTask)
      return met()
    },
  })
  const verifySignal = await firstVerify.promise
  assert.equal(reopened.resumeClaimed('chat-1'), true)
  staleVerdict.resolve({ status: 'met', detail: 'obsolete', finalAnswer: 'saved draft' })
  assert.equal(session.beginRevision(revisedTask), true)
  assert.equal(verifySignal.aborted, true)
  const result = await running
  assert.deepEqual(passes, [2])
  assert.equal(claims, 1)
  assert.equal(result.status, 'completed')
  assert.equal(result.finalAnswer, 'revised draft')
})

test('a queued steer before verifySavedDraft cannot bypass the pass limit', async () => {
  const store = memoryStore()
  const settings = { enabled: true, mode: 'advanced', maxPasses: 1 }
  const initial = await start(store, { settings })
  await store.save({ ...initial.checkpoint, status: 'running', pass: 1, lastAnswer: 'saved draft' })
  const session = await PersistenceSession.restore({
    chatId: 'chat-1', taskGeneration: 'generation-1', taskFingerprint: TASK_FINGERPRINT, settings, store,
  })
  let calls = 0
  assert.equal(session.beginRevision('Новый критерий'), true)
  const result = await session.run({
    verifySavedDraft: true, claimResume: () => true,
    executePass: async () => { calls++; return attempt() },
    verify: async () => { calls++; return met() },
  })
  assert.equal(result.status, 'exhausted')
  assert.equal(calls, 0)
  assert.equal(result.checkpoint.pass, 1)
  assert.equal(result.finalAnswer, undefined)
})

test('user Stop wins over a simultaneous steer and persists cancellation', { timeout: 5000 }, async () => {
  const store = memoryStore()
  const session = await start(store)
  const verifying = deferred()
  const lateVerdict = deferred()
  let passes = 0
  const running = session.run({
    executePass: async () => { passes++; return attempt() },
    verify: (_, __, signal) => { verifying.resolve(signal); return lateVerdict.promise },
  })
  const verifySignal = await verifying.promise
  assert.equal(session.beginRevision('Новый критерий'), true)
  await session.cancel()
  assert.equal(session.beginRevision('Слишком поздно'), false)
  assert.equal(verifySignal.aborted, true)
  assert.equal(session.signal.aborted, true)
  assert.equal((await running).status, 'cancelled')
  assert.equal(store.peek().status, 'cancelled')
  assert.equal(store.peek().taskRevised, true)
  assert.equal(store.peek().finalAnswer, undefined)
  assert.equal(passes, 1)
  lateVerdict.resolve(await met())
})

for (const complete of [true, false]) {
  test(`revision during a pass ${complete ? 'waits for the reserved action' : 'blocks on the unresolved action'}`, { timeout: 5000 }, async t => {
    const store = memoryStore()
    const session = await start(store)
    t.signal.addEventListener('abort', () => session.stop(), { once: true })
    const reserved = deferred()
    const finishPass = deferred()
    const originalTask = session.checkpoint.task
    const revisedTask = 'Последний уточнённый критерий'
    let passes = 0
    const verified = []
    const running = session.run({
      executePass: async context => {
        passes++
        if (context.pass === 1) {
          assert.equal(await context.reserveAction('write:pending'), true)
          reserved.resolve(context.signal)
          await finishPass.promise
          if (complete) assert.equal(await context.completeAction('write:pending'), true)
          return attempt('stale draft')
        }
        assert.equal(context.checkpoint.task, revisedTask)
        assert.equal(context.checkpoint.tokensSpent, 10)
        assert.equal(context.checkpoint.actions[0].status, 'completed')
        return attempt('updated draft')
      },
      verify: async (checkpoint, draft) => {
        verified.push([checkpoint.task, draft.answer])
        return met()
      },
    })
    const passSignal = await reserved.promise
    assert.equal(session.beginRevision('Первое уточнение'), true)
    assert.equal(session.beginRevision(revisedTask), true)
    assert.equal(passSignal.aborted, false)
    assert.equal(store.peek().task, originalTask)
    assert.equal(store.peek().actions[0].status, 'reserved')
    assert.equal(passes, 1)
    finishPass.resolve()
    const result = await running
    assert.equal(result.status, complete ? 'completed' : 'blocked')
    assert.equal(passes, complete ? 2 : 1)
    assert.deepEqual(verified, complete ? [[revisedTask, 'updated draft']] : [])
    assert.equal(result.checkpoint.taskRevised, true)
    assert.equal(result.checkpoint.actions[0].status, complete ? 'completed' : 'reserved')
  })
}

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

test('cancel durably stops a pass whose provider ignores abort and discards its late answer', async () => {
  const store = memoryStore()
  const session = await start(store)
  let entered
  let release
  const passStarted = new Promise(resolve => { entered = resolve })
  const passGate = new Promise(resolve => { release = resolve })
  const running = session.run({
    executePass: async () => { entered(); await passGate; return attempt('Late answer') }, verify: met,
  })
  await passStarted
  await session.cancel()
  assert.equal(store.peek().status, 'cancelled')
  assert.equal(store.peek().lastAnswer, '')
  release()
  assert.equal((await running).status, 'cancelled')
  assert.equal(store.peek().status, 'cancelled')
  assert.equal(store.peek().lastAnswer, '')
})

test('cancelled checkpoint survives restart and resumes verification without replaying its pass', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-cancel-restart-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new FilePersistenceCheckpointStore(root, 'generation-1')
  const session = await start(store)
  let verifyStarted
  let releaseVerify
  const enteredVerify = new Promise(resolve => { verifyStarted = resolve })
  const verifyGate = new Promise(resolve => { releaseVerify = resolve })
  const running = session.run({
    executePass: async context => {
      assert.equal(await context.reserveAction('write:once'), true)
      assert.equal(await context.completeAction('write:once', 'written'), true)
      return attempt('Saved draft')
    },
    verify: async () => { verifyStarted(); await verifyGate; return met() },
  })
  await enteredVerify
  const stopping = session.cancel()
  await stopping
  assert.equal((await store.load('chat-1')).status, 'cancelled')
  releaseVerify()
  assert.equal((await running).status, 'cancelled')
  const restored = await PersistenceSession.restore({ chatId: 'chat-1', taskGeneration: 'generation-1',
    taskFingerprint: TASK_FINGERPRINT, settings: { enabled: true }, store })
  let passes = 0
  const result = await restored.run({ executePass: async () => { passes++; return attempt('Repeated') }, verify: met,
    verifySavedDraft: true, claimResume: checkpoint => store.claimResume(checkpoint) })
  assert.equal(result.status, 'completed')
  assert.equal(result.finalAnswer, 'Saved draft')
  assert.equal(passes, 0)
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

test('loading a legacy 120s file clamps its original deadline without rewriting the file or granting a fresh minute', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-legacy-deadline-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new FilePersistenceCheckpointStore(root, 'generation-1')
  const first = await start(store, { now: () => 10_000 })
  const file = path.join(root, fs.readdirSync(root)[0], fs.readdirSync(path.join(root, fs.readdirSync(root)[0]))[0])
  const legacy = { ...first.checkpoint, deadlineAt: 130_000, status: 'running', pass: 1, lastAnswer: 'saved' }
  fs.writeFileSync(file, JSON.stringify(legacy))
  const saved = await store.load('chat-1')
  assert.equal(saved.deadlineAt, 70_000)
  assert.equal(persistenceResumeIssue(saved, { enabled: true }, 69_999), null)
  assert.match(persistenceResumeIssue(saved, { enabled: true }, 70_000), /исчерпан/)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).deadlineAt, 130_000)
  fs.writeFileSync(file, JSON.stringify({ ...legacy, deadlineAt: 130_001 }))
  await assert.rejects(store.load('chat-1'), /checkpoint/)
})

test('preparation counts towards the deadline and an expired response cannot start a provider call', async () => {
  const session = await start(memoryStore(), { responseStartedAt: 1000, now: () => 61_000 })
  assert.equal(session.checkpoint.deadlineAt, 61_000)
  const result = await session.run({ executePass: async () => assert.fail('expired'), verify: met })
  assert.equal(result.status, 'exhausted')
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

test('main recovery rejects a task revised by a hold-Enter steer', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-steer-recovery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persisted = new FilePersistenceCheckpointStore(path.join(dir, 'persistence-checkpoints'), 'generation-1')
  await start(persisted)
  const saved = await persisted.load('chat-1')
  await persisted.save({ ...saved, status: 'running', pass: 1, lastAnswer: 'saved draft' })
  const activeRuns = new Map()
  const chatQueues = new Map()
  const messages = [
    { id: 'generation-1', chatId: 'chat-1', role: 'user', content: 'Выполнить задачу' },
    { id: 'assistant-1', chatId: 'chat-1', role: 'assistant', content: 'Черновик', toolSteps: [{ type: 'steer', content: 'Сделай иначе' }] },
  ]
  const stubs = {
    '../../core/db': {
      getMessagesPage: () => ({ messages }), getChatGoal: () => null, getChatModes: () => ({}),
      getChatWorkdirContext: () => ({ workdir: undefined }),
      getDB: () => ({ prepare: () => ({ get: () => ({ mode: 'code', is_incognito: 0 }) }) }),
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
  const recovery = await ipcModule.exports.getPersistenceRecovery(dir, 'chat-1', { enabled: true })
  assert.equal(recovery, null, 'an in-run steer invalidates recovery for the original task')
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
