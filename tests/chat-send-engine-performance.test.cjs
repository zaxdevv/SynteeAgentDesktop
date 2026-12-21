/* global require, __dirname */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function loadSupport() {
  const module = { exports: {} }
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/main/ipc/chatRunSupport.ts'), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const electron = { ipcMain: { on() {}, handle() {} }, BrowserWindow: class {} }
  const statuses = []
  const shared = {
    activeRuns: new Map(), activeRunMeta: new Map(), chatQueues: new Map(), compactRuns: new Map(),
    cancelledDelegatedStarts: new Set(), cancelledRegularStarts: new Set(),
    emitRunStatus(_win, chatId, status, msgId) { statuses.push({ chatId, status, msgId }) }, questionCallbacks: new Map(),
  }
  const db = { getTaskSummaryState: () => ({ tasks: [] }), upsertTaskSummary() {} }
  vm.runInNewContext(js, {
    module,
    exports: module.exports,
    require: name => name === 'electron' ? electron
      : name === 'uuid' ? { v4: () => 'synthetic-id' }
        : name.endsWith('/chatShared') ? shared
          : name.endsWith('/db') ? db
            : name.endsWith('/browserWorkerBroker') ? { disposeBrowserWorkerBroker() {} }
              : name.endsWith('/bridge') ? { detachAssistants() {} }
                : name.endsWith('/constants') ? { IPC_EVENTS: {} }
                  : name.endsWith('/sidecarClient') ? { setForegroundBusy() {} }
                    : name.endsWith('/logger') ? { log() {} }
                      : require(name),
  })
  return { api: module.exports, shared, statuses }
}

const harness = loadSupport()
const support = harness.api
const engineSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/ipc/chatSendEngine.ts'), 'utf8')
const runSupportSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/ipc/chatRunSupport.ts'), 'utf8')

test('cancellation marker is consumed once for regular and delegated starts', () => {
  support.cancelledRegularStarts.add('regular')
  support.cancelledDelegatedStarts.add('delegated')
  assert.equal(support.consumeRunCancellation('regular'), true)
  assert.equal(support.consumeRunCancellation('regular'), false)
  assert.equal(support.consumeRunCancellation('delegated'), true)
  assert.equal(support.consumeRunCancellation('delegated'), false)
})

test('store snapshot replaces per-key reads with one store read', () => {
  const keys = ['apiKey', 'maxTokens', 'missing']
  let legacyReads = 0
  const legacyStore = { get() { legacyReads += 1; return undefined } }
  for (const key of keys) legacyStore.get(key)

  let snapshotReads = 0
  const store = Object.defineProperty({}, 'store', {
    get() {
      snapshotReads += 1
      return { apiKey: 'key', maxTokens: 2000, missing: undefined }
    },
  })
  assert.equal(JSON.stringify(support.snapshotStoreKeys(store, keys)), JSON.stringify({
    apiKey: 'key', maxTokens: 2000,
  }))
  assert.equal(legacyReads, keys.length)
  assert.equal(snapshotReads, 1)
})

test('two chats have independent cancellation markers', () => {
  support.cancelledRegularStarts.add('chat-a')
  assert.equal(support.consumeRunCancellation('chat-b'), false)
  assert.equal(support.consumeRunCancellation('chat-a'), true)
})

test('cancelled preparation emits cancelled and drains the next queued chat send', () => {
  const { api, shared, statuses } = loadSupport()
  api.cancelledRegularStarts.add('msg-a')
  shared.activeRunMeta.set('chat-a', { msgId: 'msg-a' })
  shared.chatQueues.set('chat-a', [{ meta: { msgId: 'msg-b' }, run: async () => {} }])

  api.failRunCleanup(null, 'chat-a', 'msg-a', new Error('Request cancelled during preparation'))

  assert.equal(shared.activeRunMeta.has('chat-a'), true)
  assert.equal(shared.chatQueues.has('chat-a'), false)
  assert.deepEqual(statuses.map(item => item.status), ['cancelled'])
  assert.equal(shared.activeRunMeta.get('chat-a').msgId, 'msg-b')
})

test('stale failure from an older run cannot tear down the newer run', () => {
  const { api, shared, statuses } = loadSupport()
  shared.activeRunMeta.set('chat-a', { msgId: 'new-msg' })

  api.failRunCleanup(null, 'chat-a', 'old-msg', new Error('late failure'))

  assert.equal(shared.activeRuns.has('chat-a'), false)
  assert.equal(shared.activeRunMeta.get('chat-a').msgId, 'new-msg')
  assert.deepEqual(statuses, [])
})

test('failure cleanup is isolated per chat and is idempotent for a repeated terminal call', () => {
  const { api, shared, statuses } = loadSupport()
  let terminations = 0
  const worker = { terminate() { terminations += 1 } }
  shared.activeRuns.set('chat-a', {
    msgId: 'msg-a', doneSent: false, worker, pendingQuestions: new Set(),
    streamCheckpointTimer: null, uiFlushTimer: null,
  })
  const otherWorker = { terminate() { terminations += 100 } }
  shared.activeRuns.set('chat-b', {
    msgId: 'msg-b', doneSent: false, worker: otherWorker, pendingQuestions: new Set(),
    streamCheckpointTimer: null, uiFlushTimer: null,
  })
  shared.activeRunMeta.set('chat-a', { msgId: 'msg-a' })
  shared.activeRunMeta.set('chat-b', { msgId: 'msg-b' })

  api.failRunCleanup(null, 'chat-a', 'msg-a', new Error('synthetic worker failure'))
  api.failRunCleanup(null, 'chat-a', 'msg-a', new Error('late duplicate failure'))

  assert.equal(terminations, 1)
  assert.equal(shared.activeRuns.has('chat-a'), false)
  assert.equal(shared.activeRuns.get('chat-b').msgId, 'msg-b')
  assert.equal(shared.activeRunMeta.get('chat-a'), undefined)
  assert.equal(shared.activeRunMeta.get('chat-b').msgId, 'msg-b')
  assert.deepEqual(statuses.map(item => item.status), ['error'])
})

test('regular send keeps terminal handling for interruption, failure, and duplicate-send guard', () => {
  assert.match(engineSource, /hasRunCancellation\(assistantMsgId\)/)
  assert.match(engineSource, /if \(run\.doneSent\) return/)
  assert.match(engineSource, /finishReason: 'error'/)
  assert.match(runSupportSource, /failRunCleanup\(/)
  assert.match(runSupportSource, /drainQueue\(win, chatId\)/)
})

test('parallel preparation does not reorder chat messages', () => {
  assert.match(engineSource, /userMsg\.createdAt = Date\.now\(\)[\s\S]{0,120}saveMessage\(userMsg\)/)
  assert.match(engineSource, /const \[briefingContinuity, gatewayTokenResult, codexToken\] = await Promise\.all/)
  assert.match(engineSource, /const liveMessages = localModelAnswer \|\| recoveryRun \? \[\] : params\.incognito/)
})

test('ordinary sends load scoped history once when the run actually starts', () => {
  assert.equal((engineSource.match(/historyCache\.getMessagesAfterLatestCompactCached\(/g) ?? []).length, 1)
  assert.match(engineSource, /run: async \(\) => \{ await runChatSend\([\s\S]{0,180}userMsg, \[\], assistantMsgId\) \}/)
})
