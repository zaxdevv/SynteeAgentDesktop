/* global require, __dirname, process, Buffer, setImmediate, Request, Response, AbortController, AbortSignal, URL */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise subagent orchestration without Electron or a live model. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const ts = require('typescript')

function load(file, deps = {}, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  const requireDependency = name => deps[name] ?? (name.startsWith('.') ? {} : require(name))
  new Function('require', 'module', 'exports', ...Object.keys(globals), js)(
    requireDependency, module, module.exports, ...Object.values(globals),
  )
  return module.exports
}

const timeout = load('src/shared/subagentTimeout.ts')
const roles = load('src/shared/subagent-roles.ts')
const { buildSubagentBriefing } = load('src/core/context/subagentBriefing.ts', {
  '../memory/recallRelevance': load('src/core/memory/recallRelevance.ts'),
  './structuredMemory': load('src/core/context/structuredMemory.ts'),
})

test('subagent briefing contains only complete relevant notes, with a hard size limit', () => {
  const task = 'Inspect src/core/agent/Agent.ts and verify timeout handling'
  const relevant = '- src/core/agent/Agent.ts routes delegated tasks through the worker.'
  const unrelated = '- Previous checkout stores release assets in a different project.'
  const workingMemory = ['## Diff журнал', unrelated, relevant, relevant].join('\n')
  const hugeNote = 'src/core/agent/Agent.ts ' + 'output '.repeat(500)
  const summary = [hugeNote, task, ...Array.from({ length: 9 }, (_, index) => `src/core/agent/Agent.ts note ${index} ${'detail '.repeat(23)}`)].join('\n')
  const result = buildSubagentBriefing(task, workingMemory, summary)
  assert.equal(result.split('\n').filter(line => line === relevant).length, 1)
  assert.ok(!result.includes(unrelated) && !result.includes(task) && !result.includes(hugeNote))
  assert.ok(result.length <= 1000 && result.split('\n').length === 5)
  assert.equal(buildSubagentBriefing('Какая ты модель кратко', workingMemory, summary), '')
})

function startSubagent(timeoutMinutes) {
  const timers = new Set()
  const workers = []
  const assistantEvents = []
  const { agentManager } = load('src/main/managers/AgentManager.ts', {
    electron: { app: { getPath: () => '' }, ipcMain: {} },
    worker_threads: { Worker: class extends EventEmitter {
      messages = []
      constructor() { super(); workers.push(this) }
      postMessage(message) { this.messages.push(message) }
      async terminate() {
        await Promise.resolve()
        this.emit('exit', 0)
      }
    } },
    '../../core/agent/browserWorkerBroker': { attachBrowserWorkerBroker() {}, disposeBrowserWorkerBroker() {} },
    '../../core/tools': { getToolSchemas: () => [] },
    '../../core/context/fileReadCache': { getFileCacheSnapshot() {} },
    '../services/gatewayClient': { getGatewayAuthToken: async () => null },
    '../services/codexAuth': { getCodexAccessToken: async () => null, getCodexAccountId: () => null },
    '../../core/tokens/gatewayModelsCache': { getGatewayModelsCache: () => [] },
    '../../core/tokens/usageTracker': { exportCalibration: () => ({}) },
    '../../core/db/chats': { getChatBrowserMode: () => false },
    '../../core/db/subagents': { saveSubagent() {} },
    '../../shared/subagent-roles': roles,
    '../../shared/subagentTimeout': timeout,
    '../../shared/codeNavigationGuidance': { buildSubagentMapGuidance: () => '' },
    '../../shared/finalAnswer': { stripFinalMarkers: value => value },
    '../assistants/bridge': {
      getAssistantsSettings: () => ({ enabled: true }),
      attachAssistants: (id, _worker, options) => assistantEvents.push({ id, options }),
      detachAssistants() {},
      onAgentEvent: (id, event) => assistantEvents.push({ id, event }),
      onAssistantEvent: (id, event) => assistantEvents.push({ id, event }),
      onJanitorAction: (id, kind, _description, saved) => assistantEvents.push({ id, kind, saved }),
    },
  }, {
    __dirname, process, Buffer,
    setTimeout: (run, ms) => {
      const timer = { ms, run: () => { timers.delete(timer); run() } }
      timers.add(timer)
      return timer
    },
    clearTimeout: timer => timers.delete(timer),
  })
  const result = agentManager.spawn({
    id: 'a1', chatId: 'chat', parentId: 'run', task: 'Review project config', isolation: 'none',
    storeData: { agentSettings: { subagentTimeoutMinutes: timeoutMinutes } },
    context: { projectId: 'project', memoryAllowed: true, briefing: 'Relevant project note' },
  })
  return { timers, workers, assistantEvents, result, agentManager }
}

test('a default subagent starts with fresh context, forwards mini-agent events and can still be stopped', async () => {
  const { timers, workers, assistantEvents, result, agentManager } = startSubagent(undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...timers].map(timer => timer.ms), [400], 'only persistence needs a timer')
  assert.equal(workers[0].messages[0].content, 'Review project config')
  assert.deepEqual(workers[0].messages[0].history, [])
  assert.ok(!workers[0].messages[0].systemPrompt.includes('Review project config'))
  assert.equal(workers[0].messages[0].agentSettings.autoMemoryInterval, 0)
  workers[0].emit('message', { type: 'assistant_event', kind: 'briefing' })
  workers[0].emit('message', { type: 'step', step: { type: 'janitor', janitorTokensSaved: 1200 } })
  assert.equal(assistantEvents[0].options.parentChatId, 'chat')
  assert.ok(assistantEvents.every(event => event.id === 'subagent:a1'))
  assert.equal(assistantEvents.at(-1).saved, 1200)
  assert.equal(agentManager.cancelRunningInChat('chat', 'another-run'), 0)
  assert.equal(agentManager.cancelRunningInChat('chat', 'run'), 1)
  assert.match((await result).error, /отменен/)
  assert.equal(timers.size, 0)
})

test('duplicate agent ID cannot replace the live record or create another worker', async () => {
  const { workers, result, agentManager } = startSubagent(undefined)
  try {
    await new Promise(resolve => setImmediate(resolve))
    const existing = agentManager.get('a1')
    const duplicate = await agentManager.spawn({
      id: 'a1', chatId: 'other', parentId: 'other-run', task: 'Duplicate', isolation: 'none', storeData: {},
    })
    assert.match(duplicate.error, /ID уже зарегистрирован/)
    assert.equal(agentManager.get('a1'), existing)
    assert.equal(workers.length, 1)
  } finally {
    agentManager.cancel('a1')
    await result
  }
})

test('a configured overall timeout reports the actual limit and clears timers', async () => {
  const { timers, result, agentManager } = startSubagent(15)
  await new Promise(resolve => setImmediate(resolve))
  const deadline = [...timers].find(timer => timer.ms === 15 * 60_000)
  assert.ok(deadline)
  deadline.run()
  assert.match((await result).error, /15 мин/)
  assert.equal(agentManager.get('a1').status, 'error')
  assert.equal(timers.size, 0)
})

test('local inference sends only the bounded task to loopback and supports parallel cancellation', async () => {
  const dependencies = {
    '../../core/tokens/usageTracker': { estimateTokens: text => text.length },
    '../../shared/localInference': load('src/shared/localInference.ts'),
    '../../shared/roundRobin': load('src/shared/roundRobin.ts'),
  }
  const sent = []
  const { runLocalSubagent } = load('src/main/services/localSubagent.ts', dependencies, {
    fetch: async (url, init) => {
      const request = new Request(url, init)
      const body = await request.json()
      sent.push({ url: request.url, body, authorization: request.headers.get('authorization'), redirect: request.redirect })
      if (body.messages[1].content === 'blocked') {
        request.signal.throwIfAborted()
        await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))
      }
      return Response.json({ choices: [{ message: { content: 'local result' } }] })
    },
  })
  const model = { role: 'local-subagent', modelId: 'local-test', providerId: 'local' }
  const provider = { baseUrl: 'http://127.0.0.1:1234/v1', enabled: true, apiKey: 'fixture' }
  const controller = new AbortController()
  const blocked = runLocalSubagent(model, provider, 'blocked', 2048, controller.signal)
  const rejection = assert.rejects(blocked, { name: 'AbortError' })
  assert.equal(await runLocalSubagent(model, provider, 'second task', 2048, new AbortController().signal), 'local result')
  controller.abort()
  await rejection
  await assert.rejects(runLocalSubagent(model, provider, 'x'.repeat(2048), 2048, controller.signal), /context budget/)
  await assert.rejects(runLocalSubagent(model, { ...provider, baseUrl: 'https://remote.example/v1' }, 'second task', 2048, controller.signal), /on this PC/)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].url, 'http://127.0.0.1:1234/v1/chat/completions')
  assert.equal(sent[1].body.messages.length, 2)
  assert.equal('tools' in sent[1].body, false)
  assert.equal(sent[1].body.max_tokens, 512)
  assert.equal(sent[1].authorization, 'Bearer fixture')
  assert.equal(sent[1].redirect, 'error')
})

test('LM Studio load applies settings and the loaded instance caps Syntee’s budget', async () => {
  const sent = []
  const { loadLmStudioModel, effectiveLocalBudget } = load('src/main/services/localSubagent.ts', {
    '../../shared/localInference': load('src/shared/localInference.ts'),
    '../../shared/roundRobin': load('src/shared/roundRobin.ts'),
  }, { fetch: async (url, init) => {
    sent.push({ path: url.pathname, redirect: init.redirect, body: init.body && JSON.parse(init.body) })
    return url.pathname.endsWith('/load')
      ? Response.json({ status: 'loaded', load_config: { context_length: 42000 } })
      : Response.json({ models: [{ key: 'local-model', loaded_instances: [{ id: 'local-model', config: { context_length: 42000 } }] }] })
  } })
  const assignment = { modelId: 'local-model' }
  const provider = { baseUrl: 'http://localhost:1234/v1', type: 'lm-studio', enabled: true }
  assert.equal((await loadLmStudioModel(assignment, provider, undefined, {
    flashAttention: true, kvCacheOnGpu: false, evalBatchSize: 512,
  })).contextLength, 42000)
  assert.deepEqual(sent[0], { path: '/api/v1/models/load', redirect: 'error', body: {
    model: 'local-model', context_length: 126000, echo_load_config: true,
    flash_attention: true, offload_kv_cache_to_gpu: false, eval_batch_size: 512,
  } })
  assert.equal(await effectiveLocalBudget(assignment, provider, 126000, new AbortController().signal), 42000)
})
