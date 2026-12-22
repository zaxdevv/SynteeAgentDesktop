// Run with Electron's Node ABI (better-sqlite3 is built for Electron):
// $env:ELECTRON_RUN_AS_NODE='1'; & node_modules/electron/dist/electron.exe scripts/delegated-chats.test.cjs
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve, dirname } = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const Database = require('better-sqlite3')

const mocks = new Map()
const cache = new Map()
function load(path) {
  path = resolve(path)
  if (mocks.has(path)) return mocks.get(path)
  if (cache.has(path)) return cache.get(path).exports
  const module = { exports: {} }
  cache.set(path, module)
  const source = readFileSync(path, 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText
  new Function('require', 'module', 'exports', output)(id => {
    if (!id.startsWith('.')) return require(id)
    const absolute = resolve(dirname(path), id)
    if (mocks.has(absolute)) return mocks.get(absolute)
    return load(`${absolute}.ts`)
  }, module, module.exports)
  return module.exports
}
const db = new Database(':memory:')
db.pragma('foreign_keys = ON')
mocks.set(resolve('src/core/db/handle'), { getDB: () => db })
// Use actual production schema and DB CRUD, not a simulated persistence layer.
load('src/core/db/migrations/index.ts').runMigrations(db)
const chatDB = load('src/core/db/chats.ts')
const messageDB = load('src/core/db/messages.ts')
const bufferDB = load('src/core/db/streamingBuffers.ts')
mocks.set(resolve('src/core/db'), { ...chatDB, ...messageDB, ...bufferDB, getDB: () => db })
const requestDB = load('src/core/db/delegatedChats.ts')
const settings = load('src/shared/delegatedChatsSettings.ts')
const runtime = { activeRuns: new Map(), activeRunMeta: new Map(), chatQueues: new Map(), compactRuns: new Map(), runStatusListeners: new Set() }
const tick = () => new Promise(resolve => setImmediate(resolve))
mocks.set(resolve('src/main/ipc/chatShared'), runtime)
const servicePath = resolve('src/main/services/delegatedChats.ts')
let service
// Each case starts a fresh process-local scheduler. A failed assertion in one
// case must not leave occupied slots in the next; SQLite recovery is real.
test.beforeEach(() => {
  service?.shutdownDelegatedChats()
  for (const collection of Object.values(runtime)) collection.clear()
  cache.delete(servicePath)
  service = load(servicePath)
  service.initializeDelegatedChats()
})
const emit = (chatId, status, requestId, error) => {
  for (const listener of runtime.runStatusListeners) listener(chatId, status, requestId, error)
}
function fixture(options = {}) {
  const source = chatDB.createChat()
  const context = { chatId: source.id, modelId: 'test-model', providerId: 'test-provider',
    reasoningValue: 'high', planningMode: false, askMode: false,
    allowedTools: ['manage_chats', 'read_file', 'write_file'], incognito: false, ...options }
  const sends = []
  const backend = {
    send: async params => {
      sends.push(params)
      const busy = runtime.activeRunMeta.has(params.chatId)
      if (busy) {
        const queue = runtime.chatQueues.get(params.chatId) ?? []
        queue.push({ meta: { msgId: params.assistantMsgId } })
        runtime.chatQueues.set(params.chatId, queue)
        emit(params.chatId, 'queued', params.assistantMsgId)
      } else {
        runtime.activeRunMeta.set(params.chatId, { msgId: params.assistantMsgId })
        emit(params.chatId, 'running', params.assistantMsgId)
      }
      return { assistantMsgId: params.assistantMsgId, queued: busy }
    },
    stop: (chatId, requestId) => {
      const queue = runtime.chatQueues.get(chatId) ?? []
      const index = queue.findIndex(q => q.meta.msgId === requestId)
      if (index >= 0) { queue.splice(index, 1); return true }
      if (runtime.activeRunMeta.get(chatId)?.msgId !== requestId) return false
      runtime.activeRunMeta.delete(chatId)
      runtime.activeRuns.delete(chatId)
      return true
    },
    changed: () => {},
  }
  const execute = params => service.executeManageChats(params, context, backend)
  const call = async params => {
    const result = await execute(params)
    assert.equal(result.success, true, result.error)
    return JSON.parse(result.output)
  }
  const finish = (chatId, requestId, text = 'RESULT', finishReason = 'done') => {
    messageDB.saveMessage({ id: requestId, chatId, role: 'assistant', content: text,
      createdAt: Date.now(), isPinned: 0, finishReason })
    runtime.activeRunMeta.delete(chatId)
    runtime.activeRuns.delete(chatId)
    emit(chatId, 'done', requestId)
  }
  return { source, context, sends, backend, call, execute, finish }
}

test('create returns before completion; inherits effective model, reasoning, project/workdir; no parent-history copy', async () => {
  const f = fixture()
  db.prepare('UPDATE chats SET workdir = ?, project_context = ? WHERE id = ?').run('C:/legacy', 'context', f.source.id)
  const created = await f.call({ action: 'create', title: 'Research', message: 'Inspect code' })
  assert.equal(created.status, 'running')
  assert.ok(created.request_id)
  assert.equal(chatDB.getChatModel(created.chat_id).modelId, 'test-model')
  assert.equal(chatDB.getChatModel(created.chat_id).modelProvider, 'test-provider')
  assert.equal(chatDB.getChatReasoning(created.chat_id), 'high')
  assert.equal(chatDB.getChatWorkdirContext(created.chat_id).workdir, 'C:/legacy')
  assert.equal(messageDB.getMessages(created.chat_id).length, 0)
  assert.equal(f.sends[0].content, 'Inspect code')
  assert.ok(requestDB.getDelegatedRequest(created.chat_id, created.request_id))
  f.finish(created.chat_id, created.request_id)
})

test('project and Ask/Plan restrictions inherited; sending cannot escalate allowed tools', async () => {
  const f = fixture({ askMode: true, planningMode: true, allowedTools: ['manage_chats', 'read_file'] })
  db.prepare(`INSERT INTO projects (id, name, workdir, created_at, last_used) VALUES ('project-test','Project','C:/project',?,?)`).run(Date.now(), Date.now())
  db.prepare('UPDATE chats SET project_id = ? WHERE id = ?').run('project-test', f.source.id)
  const created = await f.call({ action: 'create', message: 'Read only' })
  assert.equal(requestDB.getDelegationChat(created.chat_id).projectId, 'project-test')
  assert.equal(chatDB.getChatWorkdirContext(created.chat_id).workdir, 'C:/project')
  assert.equal(chatDB.getChatModes(created.chat_id).askMode, true)
  assert.equal(f.sends[0].planningMode, true)
  assert.deepEqual(f.sends[0].oneShotAllowedTools, ['manage_chats', 'read_file'])
  f.finish(created.chat_id, created.request_id)
})

test('follow-up queues immediately; explicit request ID reads old result, not live follow-up', async () => {
  const f = fixture()
  const first = await f.call({ action: 'create', message: 'First' })
  const second = await f.call({ action: 'send', chat_id: first.chat_id, message: 'Second' })
  assert.equal(second.status, 'queued')
  assert.notEqual(first.request_id, second.request_id)
  assert.equal(f.sends.length, 1)
  const queued = await f.call({ action: 'status', chat_id: first.chat_id })
  assert.equal(queued.queue_length, 1)
  assert.equal(queued.active_request_id, first.request_id)
  f.finish(first.chat_id, first.request_id, 'First answer')
  await tick()
  assert.deepEqual(f.sends.map(p => p.assistantMsgId), [first.request_id, second.request_id])
  assert.equal(runtime.activeRunMeta.get(first.chat_id).msgId, second.request_id)
  runtime.activeRuns.set(first.chat_id, { msgId: second.request_id, bufferedText: 'Second partial', bufferedAgentStatus: 'working' })
  const readFirst = await f.call({ action: 'read', chat_id: first.chat_id, request_id: first.request_id })
  assert.equal(readFirst.content, 'First answer')
  assert.equal(readFirst.partial, false)
  const readLatest = await f.call({ action: 'read', chat_id: first.chat_id })
  assert.equal(readLatest.content, 'Second partial')
  assert.equal(readLatest.partial, true)
  f.finish(first.chat_id, second.request_id)
})

test('stop queued request leaves currently running request alone', async () => {
  const f = fixture()
  const first = await f.call({ action: 'create', message: 'First' })
  const second = await f.call({ action: 'send', chat_id: first.chat_id, message: 'Second' })
  const stopped = await f.call({ action: 'stop', chat_id: first.chat_id, request_id: second.request_id })
  assert.equal(stopped.status, 'cancelled')
  assert.equal(runtime.activeRunMeta.get(first.chat_id).msgId, first.request_id)
  const status = await f.call({ action: 'status', chat_id: first.chat_id, request_id: first.request_id })
  assert.equal(status.status, 'running')
  f.finish(first.chat_id, first.request_id)
})

test('read supports result pagination/history and rejects foreign chats/request IDs', async () => {
  const f = fixture()
  const other = fixture()
  const first = await f.call({ action: 'create', message: 'Task' })
  const foreign = await other.call({ action: 'create', title: 'Other chat' })
  f.finish(first.chat_id, first.request_id, 'X'.repeat(300))
  const read = await f.call({ action: 'read', chat_id: first.chat_id, max_chars: 100 })
  assert.equal(read.content.length, 100)
  assert.equal(read.next_offset, 100)
  const tail = await f.call({ action: 'read', chat_id: first.chat_id, max_chars: 100, offset: 200 })
  assert.equal(tail.next_offset, null)
  assert.equal((await f.call({ action: 'read', chat_id: first.chat_id, view: 'history' })).content.includes('[assistant]'), true)
  assert.equal((await f.execute({ action: 'read', chat_id: foreign.chat_id })).success, false)
  assert.equal((await f.execute({ action: 'read', chat_id: first.chat_id, request_id: 'invalid' })).success, false)
})

test('list is scoped to parent; create-only does not start a model; invalid inputs have no side effects', async () => {
  const f = fixture()
  const chat = await f.call({ action: 'create', title: 'Empty' })
  assert.equal(f.sends.length, 0)
  assert.equal(chat.status, 'idle')
  assert.equal((await f.call({ action: 'list' })).chats[0].chat_id, chat.chat_id)
  assert.equal((await f.execute({ action: 'create', message: '' })).success, false)
  assert.equal((await f.execute({ action: 'send', chat_id: chat.chat_id })).success, false)
  assert.equal(f.sends.length, 0)
})

test('read-only/incognito/schema restrictions and depth limit', async () => {
  assert.equal((await fixture({ incognito: true }).execute({ action: 'create' })).success, false)
  assert.equal((await fixture({ allowedTools: ['read_file'] }).execute({ action: 'create' })).success, false)
  const f = fixture()
  const child = await f.call({ action: 'create' })
  const grandchildResult = await service.executeManageChats({ action: 'create' }, { ...f.context, chatId: child.chat_id }, f.backend)
  assert.equal(grandchildResult.success, true)
  const grandchild = JSON.parse(grandchildResult.output)
  const nested = await service.executeManageChats({ action: 'create' }, { ...f.context, chatId: grandchild.chat_id }, f.backend)
  assert.equal(nested.success, false)
})

test('migration adds replay-key indexes to an existing delegated-chat database', () => {
  const legacy = new Database(':memory:')
  legacy.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT, mode TEXT NOT NULL, is_incognito INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE delegated_chats(chat_id TEXT PRIMARY KEY, parent_chat_id TEXT NOT NULL, created_at INTEGER NOT NULL, source_message_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE delegated_chat_requests(request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, source_chat_id TEXT NOT NULL, user_message_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('starting','queued','running','done','error','cancelled','interrupted')), error TEXT,
    task TEXT NOT NULL DEFAULT '', source_message_id TEXT NOT NULL DEFAULT '', read_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`)
  load('src/core/db/migrations/delegatedChats.ts').runDelegatedChatSchema(legacy)
  load('src/core/db/migrations/delegatedChats.ts').runDelegatedChatSchema(legacy)
  for (const table of ['delegated_chats', 'delegated_chat_requests']) {
    assert.ok(legacy.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'replay_key'))
  }
  assert.equal(legacy.prepare('PRAGMA index_list(delegated_chat_requests)').all().filter(i => i.name === 'idx_delegated_pending').length, 1)
  legacy.close()
})

test('32 requests from one parent share a global bound; no orphan on rejection; FIFO runs four by default', async () => {
  const f = fixture()
  const other = fixture()
  const existing = await other.call({ action: 'create' })
  const requests = await Promise.all(Array.from({ length: 32 }, (_, i) => f.call({ action: 'create', message: `Task ${i}` })))
  assert.equal(new Set(requests.map(p => p.request_id)).size, 32)
  assert.equal(requestDB.countPendingDelegations(), 32)
  assert.equal(requestDB.countPendingDelegations(f.source.id), 32)
  assert.equal(requests.filter(p => p.status === 'running').length, 4)
  assert.equal(requests.filter(p => p.status === 'queued').length, 28)
  assert.equal(f.sends.length, 4)
  const before = db.prepare('SELECT COUNT(*) AS n FROM chats').get().n
  for (const [owner, params] of [[f, { action: 'create' }], [other, { action: 'create' }],
    [f, { action: 'send', chat_id: requests[0].chat_id }], [other, { action: 'send', chat_id: existing.chat_id }]]) {
    const reply = await owner.execute({ ...params, message: 'Excess' })
    assert.equal(reply.success, false)
    assert.match(reply.error, /limit: 32/)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, before)
  assert.equal((await f.call({ action: 'list', limit: 50 })).chats.filter(c => c.status === 'queued').length, 28)
  const empty = await other.call({ action: 'create', title: 'No task' })
  assert.equal(empty.status, 'idle')
  assert.equal(other.sends.length, 0)
  for (const [index, p] of requests.entries()) {
    assert.equal(f.sends[index].assistantMsgId, p.request_id)
    assert.equal(f.sends[index].userMsgId, p.user_message_id)
    f.finish(p.chat_id, p.request_id)
    await tick()
    assert.equal(runtime.activeRunMeta.size, Math.min(4, 31 - index))
  }
  assert.equal(f.sends.length, 32)
  assert.equal(requestDB.countPendingDelegations(), 0)
})

test('send accepts 32 follow-ups, serializes one child and stops waiters without touching the runner', async () => {
  const f = fixture()
  const { chat_id } = await f.call({ action: 'create' })
  const requests = await Promise.all(Array.from({ length: 32 }, (_, i) => f.call({ action: 'send', chat_id, message: `Follow-up ${i}` })))
  assert.equal(f.sends.length, 1)
  assert.equal((await f.call({ action: 'status', chat_id })).queue_length, 31)
  assert.equal((await f.execute({ action: 'send', chat_id, message: '33' })).success, false)
  let stopCalls = 0
  const stop = f.backend.stop
  f.backend.stop = (...args) => { stopCalls++; return stop(...args) }
  const last = await f.call({ action: 'stop', chat_id })
  assert.equal(last.request_id, requests[31].request_id)
  assert.equal(last.status, 'cancelled')
  assert.equal(stopCalls, 0)
  const free = await f.call({ action: 'create', message: 'Independent' })
  assert.equal(free.status, 'running')
  service.cancelWaitingDelegations(chat_id)
  assert.equal(requestDB.countPendingDelegations(), 2)
  assert.equal(stopCalls, 0)
  assert.equal((await f.call({ action: 'stop', chat_id, request_id: requests[0].request_id })).stopped, true)
  assert.equal(stopCalls, 1)
  f.finish(free.chat_id, free.request_id)
  await tick()
  assert.equal(f.sends.length, 2)
  assert.equal(requestDB.countPendingDelegations(), 0)
})

test('replayed manage_chats calls with one source message return the same request without another send', async () => {
  const f = fixture({ sourceMessageId: 'parent-assistant-message' })
  const first = await f.call({ action: 'create', title: 'Research', message: 'Inspect the API' })
  const empty = await f.call({ action: 'create', title: 'Created without task' })
  const emptyReplay = await f.call({ action: 'create', title: 'Created without task' })
  assert.equal(emptyReplay.duplicate, true)
  assert.equal(emptyReplay.chat_id, empty.chat_id)
  const replay = await f.call({ action: 'create', title: 'Research', message: 'Inspect the API' })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.request_id, first.request_id)
  assert.equal(replay.chat_id, first.chat_id)
  assert.equal(f.sends.length, 1)
  assert.ok(requestDB.getDelegatedRequest(first.chat_id, first.request_id, f.source.id))
  assert.equal(requestDB.getDelegatedRequest(first.chat_id, first.request_id, 'not-the-parent'), undefined)
  f.finish(first.chat_id, first.request_id)
})

test('concurrency is live, shared by parents and bounded at 1..16; lowering never preempts', async t => {
  t.after(() => service.setDelegatedConcurrency(undefined))
  assert.equal(settings.DEFAULT_DELEGATED_CONCURRENCY, 4)
  for (const v of ['4', null, NaN, Infinity, undefined]) {
    assert.equal(settings.normalizeDelegatedConcurrency(v), 4)
    assert.equal(settings.isValidDelegatedConcurrency(v), false)
  }
  for (const v of [0, -1, 17, 1.5]) assert.equal(settings.isValidDelegatedConcurrency(v), false)
  for (const v of [1, 4, 16]) assert.equal(settings.isValidDelegatedConcurrency(v), true)
  service.setDelegatedConcurrency(0)
  const owners = [fixture(), fixture()]
  const pending = await Promise.all(Array.from({ length: 18 }, (_, i) => owners[i % 2].call({ action: 'create', message: `Job ${i}` })))
  assert.equal(runtime.activeRunMeta.size, 1)
  service.setDelegatedConcurrency(99)
  assert.equal(runtime.activeRunMeta.size, 16)
  assert.equal(owners[1].sends.length, 8)
  service.setDelegatedConcurrency(1)
  assert.equal(runtime.activeRunMeta.size, 16)
  for (const [i, p] of pending.entries()) {
    assert.equal(runtime.activeRunMeta.get(p.chat_id).msgId, p.request_id)
    owners[i % 2].finish(p.chat_id, p.request_id)
    await tick()
    assert.equal(runtime.activeRunMeta.size, i === 17 ? 0 : Math.max(1, 15 - i))
  }
  assert.equal(requestDB.countPendingDelegations(), 0)
})

test('errors/stopped status and restart checkpoints are preserved; FK deletion does not delete child chat', async () => {
  const f = fixture()
  const stopped = await f.call({ action: 'create', message: 'Stop this' })
  f.finish(stopped.chat_id, stopped.request_id, 'Partial', 'stopped')
  assert.equal((await f.call({ action: 'status', chat_id: stopped.chat_id })).status, 'cancelled')
  const crashed = await f.call({ action: 'create', message: 'Crash' })
  bufferDB.saveStreamingBuffer(crashed.request_id, crashed.chat_id, JSON.stringify({ content: 'Checkpoint text' }))
  runtime.activeRunMeta.delete(crashed.chat_id)
  requestDB.recoverDelegatedRequests()
  const read = await f.call({ action: 'read', chat_id: crashed.chat_id })
  assert.equal(read.status, 'interrupted')
  assert.equal(read.content, 'Checkpoint text')
  assert.equal(read.partial, true)
  db.prepare('DELETE FROM chats WHERE id = ?').run(f.source.id)
  assert.ok(requestDB.getDelegationChat(crashed.chat_id))
  assert.equal(requestDB.getDelegationParent(crashed.chat_id), undefined)
})

test('startup recovery prunes terminal metadata by age while preserving pending requests', () => {
  const f = fixture()
  const old = Date.now() - settings.DELEGATED_REQUEST_RETENTION_MS - 1000
  const child = chatDB.createChat()
  requestDB.linkDelegatedChat(child.id, f.source.id, 'Retention test')
  requestDB.saveDelegatedRequest({ requestId: 'old-done', chatId: child.id, sourceChatId: f.source.id, userMessageId: 'old-user-done',
    status: 'done', task: 'old result', createdAt: old, updatedAt: old })
  requestDB.saveDelegatedRequest({ requestId: 'old-running', chatId: child.id, sourceChatId: f.source.id, userMessageId: 'old-user-running',
    status: 'running', task: 'pending row', createdAt: old, updatedAt: old })
  service.shutdownDelegatedChats()
  runtime.runStatusListeners.clear()
  cache.delete(servicePath)
  service = load(servicePath)
  service.initializeDelegatedChats()
  assert.equal(requestDB.getDelegatedRequest(child.id, 'old-done', f.source.id), undefined)
  assert.equal(requestDB.getDelegatedRequest(child.id, 'old-running', f.source.id).status, 'interrupted')
})

test('failed startup returns error and retains failed request instead of waiting', async () => {
  const f = fixture()
  f.backend.send = async () => { throw new Error('Startup failed') }
  const reply = await f.execute({ action: 'create', message: 'Task' })
  assert.equal(reply.success, false)
  const list = await f.call({ action: 'list' })
  assert.equal(list.chats[0].status, 'error')
  assert.equal(list.chats[0].error, 'Startup failed')
})

test('startup retries known transient IPC failures without changing per-run identity', async () => {
  const f = fixture()
  const originalSend = f.backend.send
  let attempts = 0
  f.backend.send = async params => {
    attempts++
    if (attempts === 1) {
      f.firstAttemptId = params.assistantMsgId
      const error = new Error('temporary runner contention')
      error.code = 'EBUSY'
      throw error
    }
    return originalSend(params)
  }
  const reply = await f.call({ action: 'create', message: 'Retry once' })
  assert.equal(attempts, 2)
  assert.equal(reply.request_id, f.firstAttemptId)
  assert.equal(f.sends.length, 1)
  assert.equal(requestDB.getDelegatedRequest(reply.chat_id, reply.request_id, f.source.id).status, 'running')
})

test('full messages distinguish long tasks; retries survive a rename, completion and restart', async () => {
  const f = fixture({ sourceMessageId: 'turn' })
  const prefix = 'Long '.repeat(1300)
  const create = { action: 'create', title: 'Original', message: prefix + 'A' }
  const [first, replay] = await Promise.all([f.call(create), f.call(create)])
  assert.equal(replay.request_id, first.request_id)
  const chat_id = first.chat_id
  chatDB.renameChat(chat_id, 'Renamed')
  const send = { action: 'send', chat_id, message: create.message }
  const second = await f.call(send)
  const third = await f.call({ ...send, message: prefix + 'B' })
  assert.equal(new Set([first.request_id, second.request_id, third.request_id]).size, 3)
  assert.equal((await f.call(send)).request_id, second.request_id)
  assert.equal((await f.call(create)).chat_id, chat_id)
  for (const p of [first, second, third]) {
    assert.equal(runtime.activeRunMeta.get(chat_id).msgId, p.request_id)
    f.finish(chat_id, p.request_id)
    await tick()
  }
  assert.deepEqual(f.sends.map(p => p.content), [prefix + 'A', prefix + 'A', prefix + 'B'])
  service.shutdownDelegatedChats()
  runtime.runStatusListeners.clear()
  cache.delete(servicePath)
  service = load(servicePath)
  service.initializeDelegatedChats()
  assert.equal((await f.call(send)).request_id, second.request_id)
  f.context.sourceMessageId = 'new-turn'
  const again = await f.call(send)
  assert.notEqual(again.request_id, second.request_id)
  f.finish(chat_id, again.request_id)
})

test('foreign children, request IDs and manual runs cannot be targeted or release a slot', async () => {
  service.setDelegatedConcurrency(1)
  const f = fixture({ sourceMessageId: 'same-turn' })
  const g = fixture({ sourceMessageId: 'same-turn' })
  const first = await f.call({ action: 'create', message: 'Shared text' })
  const second = await g.call({ action: 'create', message: 'Shared text' })
  assert.notEqual(first.chat_id, second.chat_id)
  for (const action of ['send', 'status', 'stop', 'read']) {
    assert.equal((await g.execute({ action, chat_id: first.chat_id, message: 'Not owned' })).success, false)
  }
  for (const action of ['status', 'read', 'stop']) {
    for (const request_id of [first.request_id, '', '   ']) {
      assert.equal((await g.execute({ action, chat_id: second.chat_id, request_id })).success, false)
    }
  }
  emit(second.chat_id, 'done', first.request_id)
  emit(first.chat_id, 'error', 'manual')
  emit(second.chat_id, 'done', second.request_id)
  await tick()
  assert.equal(g.sends.length, 0)
  assert.equal((await g.call({ action: 'status', chat_id: second.chat_id })).status, 'queued')
  runtime.activeRunMeta.set(second.chat_id, { msgId: 'manual' })
  f.finish(first.chat_id, first.request_id)
  await tick()
  assert.equal(g.sends.length, 0)
  assert.equal((await g.call({ action: 'status', chat_id: second.chat_id })).active_request_id, undefined)
  runtime.activeRunMeta.delete(second.chat_id)
  emit(second.chat_id, 'done', 'manual')
  await tick()
  assert.equal(g.sends.length, 1)
  g.finish(second.chat_id, second.request_id)
})

test('preparation stop retains its slot until cleanup; late events cannot resurrect or run twice', async () => {
  service.setDelegatedConcurrency(1)
  const f = fixture()
  const a = await f.call({ action: 'create', message: 'Preparing' })
  const b = await f.call({ action: 'create', message: 'Waiting' })
  f.backend.stop = (id, request) => { emit(id, 'cancelled', request); return true }
  const stopped = await f.call({ action: 'stop', chat_id: a.chat_id, request_id: a.request_id })
  assert.equal(stopped.status, 'cancelled')
  emit(a.chat_id, 'running', a.request_id)
  assert.equal(requestDB.updateDelegatedRequest(a.request_id, 'queued'), false)
  await tick()
  assert.equal(f.sends.length, 1)
  runtime.activeRunMeta.delete(a.chat_id)
  emit(a.chat_id, 'cancelled', a.request_id)
  emit(a.chat_id, 'done', a.request_id)
  await tick()
  assert.equal((await f.call({ action: 'stop', chat_id: a.chat_id })).stopped, false)
  assert.deepEqual(f.sends.map(p => p.assistantMsgId), [a.request_id, b.request_id])
  f.finish(b.chat_id, b.request_id)
})

test('stop before send acknowledgement targets the reserved ID and resumes the queue once', async () => {
  service.setDelegatedConcurrency(1)
  const f = fixture()
  const send = f.backend.send
  let acknowledge
  f.backend.send = params => new Promise(resolve => { acknowledge = () => resolve(send(params)) })
  const pending = f.call({ action: 'create', message: 'Slow start' })
  const [a] = (await f.call({ action: 'list' })).chats
  assert.equal(a.status, 'starting')
  f.backend.send = send
  const b = await f.call({ action: 'create', message: 'Next' })
  assert.equal((await f.call({ action: 'stop', chat_id: a.chat_id })).stopped, true)
  assert.equal(f.sends.length, 0)
  acknowledge()
  assert.equal((await pending).status, 'cancelled')
  await tick()
  assert.equal(runtime.activeRunMeta.has(a.chat_id), false)
  assert.equal(runtime.activeRunMeta.get(b.chat_id).msgId, b.request_id)
  assert.equal(f.sends.length, 2)
  f.finish(b.chat_id, b.request_id)
})

test('failed queued starts, worker errors and repeated terminal events each free exactly one slot', async () => {
  service.setDelegatedConcurrency(1)
  const f = fixture()
  const send = f.backend.send
  f.backend.send = async params => {
    if (params.content === 'B') throw new Error('Cannot start B')
    if (params.content === 'C') {
      emit(params.chatId, 'error', params.assistantMsgId, 'Worker failed')
      return { assistantMsgId: params.assistantMsgId }
    }
    return send(params)
  }
  const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map(message => f.call({ action: 'create', message })))
  f.finish(a.chat_id, a.request_id)
  emit(a.chat_id, 'error', a.request_id, 'Late event')
  await tick()
  assert.equal(requestDB.getDelegatedRequest(a.chat_id).status, 'done')
  assert.equal(requestDB.getDelegatedRequest(b.chat_id).error, 'Cannot start B')
  assert.equal(requestDB.getDelegatedRequest(c.chat_id).error, 'Worker failed')
  assert.deepEqual(f.sends.map(p => p.content), ['A', 'D'])
  f.finish(d.chat_id, d.request_id)
  assert.equal(requestDB.countPendingDelegations(), 0)
})

test('parallelism setting is validated, hot-reloaded, searchable and independently resettable', () => {
  const settingsIPC = readFileSync('src/main/ipc/index.ts', 'utf8')
  const chatIPC = readFileSync('src/main/ipc/chat.ipc.ts', 'utf8')
  const preferences = readFileSync('src/renderer/src/components/settings/SettingsPreferences/SettingsPreferences.tsx', 'utf8')
  const groups = readFileSync('src/renderer/src/components/settings/SettingsPreferences/settingsFieldGroups.ts', 'utf8')
  assert.match(settingsIPC, /isValidDelegatedConcurrency\(value\)/)
  assert.match(settingsIPC, /normalizeDelegatedConcurrency\(settings\[DELEGATED_CONCURRENCY_SETTING\]\)/)
  assert.match(chatIPC, /store\.onDidChange\(DELEGATED_CONCURRENCY_SETTING, setDelegatedConcurrency\)/)
  assert.match(preferences, /<Stepper value=\{concurrency\} min=\{DELEGATED_CONCURRENCY_MIN\} max=\{DELEGATED_CONCURRENCY_MAX\}/)
  assert.match(preferences, /<ResetButton current=\{concurrency\} defaultValue=\{DEFAULT_DELEGATED_CONCURRENCY\}/)
  assert.match(groups, /fieldId === 'delegatedChatsConcurrency'.*workspace-delegation/)
})

test('production integration passes reserved IDs', () => {
  const ipc = readFileSync('src/main/ipc/chat.ipc.ts', 'utf8')
  // Reserved IDs: renderer passes assistantMsgId: undefined, main creates the ID
  assert.match(ipc, /chatSendHandler\(store, mainWindow, \{ \.\.\.params, assistantMsgId: undefined \}\)/)
})

test('one multifunction schema is exposed in normal, Ask, Plan and persona toolsets', () => {
  const { getToolSchemas } = load('src/shared/toolSchemas/index.ts')
  for (const options of [{}, { askMode: true }, { planningMode: true }, { persona: 'reviewer' }, { persona: 'architect' }]) {
    const tools = getToolSchemas(options)
    const chats = tools.filter(t => t.function.name === 'manage_chats')
    assert.equal(chats.length, 1)
    assert.deepEqual(chats[0].function.parameters.properties.action.enum, ['create', 'send', 'status', 'read', 'list', 'stop'])
  }
})

test('production request-stop bridge handles queued, running and preparation requests independently', () => {
  const source = readFileSync('src/main/ipc/chat.ipc.ts', 'utf8')

  // Verify getDelegatedRequest is imported
  assert.match(source, /import.*getDelegatedRequest.*from.*delegatedChats/)

  // Verify chatStopImpl uses requestId to check delegation
  assert.match(source, /const isDelegated = getDelegatedRequest\(chatId, requestId\)/)

  // Verify correct cancellation set is used
  assert.match(source, /if \(isDelegated\).*cancelledDelegatedStarts\.add/)
  assert.match(source, /else.*cancelledRegularStarts\.add/)
})

test('production sendDone cleanup removes both regular and delegated cancellation markers', () => {
  const source = readFileSync('src/main/ipc/chatSendEngine.ts', 'utf8')
  // Verify sendDone includes cleanup
  assert.match(source, /cancelledRegularStarts\.delete\(assistantMsgId\)/)
  assert.match(source, /cancelledDelegatedStarts\.delete\(assistantMsgId\)/)
  // Verify it's in the right place (after doneSent check, before other cleanup)
  const doneIdx = source.indexOf('run.doneSent = true')
  const regularCleanIdx = source.indexOf('cancelledRegularStarts.delete(assistantMsgId)', doneIdx)
  assert.ok(regularCleanIdx > doneIdx && regularCleanIdx < doneIdx + 500, 'Regular cleanup should be near doneSent')
})

test('second cancellation check after worker creation cleans up and disposes worker', () => {
  const source = readFileSync('src/main/ipc/chatSendEngine.ts', 'utf8')

  // Cancellation is checked without consuming the markers until failRunCleanup.
  const support = readFileSync('src/main/ipc/chatRunSupport.ts', 'utf8')
  assert.match(support, /cancelledDelegatedStarts\.has\(requestId\) \|\| cancelledRegularStarts\.has\(requestId\)/)
  const cleanup = support.slice(support.indexOf('function failRunCleanup'))
  assert.match(cleanup, /cancelledDelegatedStarts\.delete\(assistantMsgId\)/)
  assert.match(cleanup, /cancelledRegularStarts\.delete\(assistantMsgId\)/)
  assert.match(cleanup, /emitRunStatus\(win, chatId, 'cancelled', assistantMsgId\)/)
  const creation = source.indexOf('new Worker(')
  assert.ok(creation > 0)
  assert.match(source.slice(0, creation), /if \(hasRunCancellation\(assistantMsgId\)\) throw new Error\(CANCELLED_DURING_PREPARATION\)/)
  const check = source.indexOf('if (hasRunCancellation(assistantMsgId) || run.doneSent)', creation)
  assert.ok(check > creation)
  const guard = source.slice(check, check + 400)
  assert.match(guard, /disposeBrowserWorkerBroker\(worker\)/)
  assert.match(guard, /worker\.terminate\(\)/)
  assert.match(guard, /if \(hasRunCancellation\(assistantMsgId\)\) throw new Error\(CANCELLED_DURING_PREPARATION\)/)
})
