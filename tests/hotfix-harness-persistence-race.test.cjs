/* Read-only production audit: persistence E2E contract and cancellation races. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(file, deps = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', code)(name => Object.hasOwn(deps, name) ? deps[name] : require(name), module, module.exports)
  return module.exports
}

const persistence = load('src/core/agent/persistenceMode.ts')
const {
  PersistenceSession, FilePersistenceCheckpointStore, normalizePersistenceSettings,
  persistenceTaskFingerprint, untilPersistenceAbort,
} = persistence

function checkpointStore() {
  const data = new Map()
  return {
    save: async checkpoint => { data.set(checkpoint.chatId, structuredClone(checkpoint)) },
    load: async chatId => data.get(chatId) ?? null,
  }
}

test('persistence settings enforce bounded pass, duration, and token budgets', () => {
  const settings = normalizePersistenceSettings({ enabled: true, mode: 'advanced', maxPasses: 999, maxDurationMs: 99999999, maxTokens: 99999999 })
  assert.equal(settings.enabled, true)
  assert.ok(settings.maxPasses < 999)
  assert.ok(settings.maxDurationMs < 99999999)
  assert.ok(settings.maxTokens < 99999999)
  assert.equal(normalizePersistenceSettings({ enabled: false }).enabled, false)
})

test('task fingerprint changes when task generation changes, preventing stale recovery', () => {
  const a = persistenceTaskFingerprint('same task')
  const b = persistenceTaskFingerprint('different task')
  assert.notEqual(a, b)
  assert.equal(a, persistenceTaskFingerprint('same task'))
})

test('an aborted provider cannot win a persistence race with a late result', async () => {
  const controller = new AbortController()
  let resolveWork
  const work = new Promise(resolve => { resolveWork = resolve })
  const result = untilPersistenceAbort(work, controller.signal).catch(error => error)
  controller.abort(new Error('superseded'))
  const error = await result
  assert.match(error.message, /superseded/)
  resolveWork('late provider result')
  await new Promise(resolve => setImmediate(resolve))
})

test('persistence session writes a recoverable checkpoint and rejects a changed task generation', async () => {
  const store = checkpointStore()
  const fingerprint = persistenceTaskFingerprint('original task')
  const session = await PersistenceSession.start({
    settings: { enabled: true, maxPasses: 2 },
    chatId: 'chat-1', task: 'original task', taskGeneration: 'generation-1', taskFingerprint: fingerprint,
    facts: ['fact'], plan: [{ text: 'draft', status: 'in_progress' }], store,
  })
  assert.equal(session.checkpoint.chatId, 'chat-1')
  await session.run({
    executePass: async () => ({ answer: 'draft answer', facts: ['source'], tokensUsed: 1 }),
    verify: async () => ({ status: 'not_met', detail: 'needs another pass', tokensUsed: 0 }),
  })
  const saved = await store.load('chat-1')
  assert.equal(saved.lastAnswer, 'draft answer')
  assert.ok(saved.pass >= 1)

  const stale = await PersistenceSession.restore({
    settings: { enabled: true }, chatId: 'chat-1', taskGeneration: 'generation-2',
    taskFingerprint: persistenceTaskFingerprint('original task'), store,
  })
  assert.equal(stale, null)
})

test('file checkpoint store does not claim the same checkpoint twice', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'syntee-hotfix-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new FilePersistenceCheckpointStore(root, 'generation-1')
  const session = await PersistenceSession.start({
    settings: { enabled: true }, chatId: 'claim-chat', task: 'claim task', taskGeneration: 'generation-1',
    taskFingerprint: persistenceTaskFingerprint('claim task'), facts: [], plan: [], store,
  })
  const first = await store.claimAction(session.checkpoint, 'external-action-1')
  const second = await store.claimAction(session.checkpoint, 'external-action-1')
  assert.equal(first, true)
  assert.equal(second, false)
})
