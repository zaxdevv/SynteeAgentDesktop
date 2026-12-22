const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const Database = require('better-sqlite3')

function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText
  const loaded = { exports: {} }
  vm.runInNewContext(code, { module: loaded, exports: loaded.exports, TextEncoder, URL, setTimeout, clearTimeout,
    require: name => name in dependencies ? dependencies[name] : require(name) })
  return loaded.exports
}
const gateway = [{ id: 'exact-model', inputPrice: 0.001, outputPrice: 0.002 }]
const contextUsage = load('src/shared/contextUsage.ts')
const usage = load('src/core/tokens/usageTracker.ts', {
  './modelCatalog': { getExactCatalogModel: (provider, model) => {
    if (provider !== 'test-provider') return null
    if (model === 'free') return { inputPricePerM: 0, outputPricePerM: 0, hasCompleteTokenPricing: true }
    if (model === 'partial') return { inputPricePerM: 10, outputPricePerM: 0, hasPricing: true }
    return null
  } },
  './gatewayModelsCache': { GATEWAY_PROVIDER_ID: 'syntee-gateway', getGatewayModelsCache: () => gateway },
  '../../shared/data/builtinModels': { BUILTIN_MODELS: [] },
  '../../shared/imageFormat': { IMAGE_TOKEN_COST: 1000 },
  '../../shared/contextUsage': contextUsage,
})
const observer = load('src/core/ai/requestUsage.ts', { '../tokens/usageTracker': usage })
const schema = load('src/core/db/migrations/aiUsage.ts')
const ledger = load('src/main/services/usageLedger.ts', {
  '../../core/db/handle': {}, '../../core/tokens/usageTracker': usage,
  '../../core/ai/requestUsage': observer, '../../core/logger': { log: () => {} },
})

test('unknown cache rates retain ordinary input cost; explicit free cache stays free', () => {
  const price = { inputPerM: 100, outputPerM: 200 }
  assert.equal(usage.calculateUsageCost(price, 1_000_000, 0, 1_000_000), 100)
  assert.equal(usage.calculateUsageCost({ ...price, cacheReadPerM: 0 }, 1_000_000, 0, 1_000_000), 0)
  assert.equal(usage.calculateUsageCost({ ...price, cacheReadPerM: 10, cacheWritePerM: 125 }, 1_000_000, 100_000, 500_000, 200_000), 80)
  assert.equal(usage.calculateUsageCost(price, -1, 1), null)
})

test('gateway never guesses another model tariff and small rates keep their precision', () => {
  assert.equal(usage.getModelPriceInfo('syntee-gateway', 'unknown'), null)
  assert.equal(usage.getModelPriceInfo('syntee-gateway', 'exact-model').inputPerM, 0.1)
  assert.equal(usage.getModelPriceInfo('custom', 'exact', [{ providerId: 'custom', id: 'exact', inputPrice: 0.001, outputPrice: 2 }]).inputPerM, 0.1)
  assert.equal(usage.getModelPriceInfo('another', 'exact', [{ providerId: 'custom', id: 'exact', inputPrice: 1, outputPrice: 2 }]), null)
  assert.equal(usage.getModelPriceInfo('test-provider', 'free').inputPerM, 0)
  assert.equal(usage.getModelPriceInfo('test-provider', 'partial'), null)
})

async function* packets(values) { for (const value of values) yield value }
const identity = { providerId: 'custom', modelId: 'test', pricing: { inputPerM: 100, outputPerM: 200 } }

test('dated mini models use their own tariff and unknown variants stay unpriced', () => {
  const { getModelPrice } = load('src/core/tokens/ModelPricing.ts')
  assert.equal(getModelPrice('openai/gpt-4o-mini-2024-07-18').inputPerM, 15)
  assert.equal(getModelPrice('gpt-4.1-mini-2025-04-14').inputPerM, 40)
  assert.equal(getModelPrice('not-gpt-4o'), null)
  assert.equal(getModelPrice('gpt-4o-other-vendor-special'), null)
})

test('accepted OpenAI stream is visible before final usage or forced worker termination', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  const stream = await observer.observeAIRequest(() => Promise.resolve(packets([
    { choices: [], usage: { prompt_tokens: 100_000, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 50_000 } } },
  ])), identity, { chatId: 'chat' })
  assert.equal(events.length, 1)
  assert.equal(events[0].complete, false)
  assert.equal(events[0].inputTokens, undefined)
  for await (const unused of stream) void unused
  const last = events.at(-1)
  assert.equal(last.complete, true)
  assert.equal(last.finished, true)
  assert.equal(last.cacheReadTokens, 50_000)
  assert.equal(new Set(events.map(event => event.requestId)).size, 1)
  observer.setAIUsageSink(null)
})

test('Responses incomplete and non-stream auxiliary calls retain provider usage', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  const stream = await observer.observeAIRequest(() => Promise.resolve(packets([
    { type: 'response.incomplete', response: { usage: { input_tokens: 40, output_tokens: 6, input_tokens_details: { cached_tokens: 20 } } } },
  ])), identity, { chatId: 'r' }, 'responses')
  for await (const unused of stream) void unused
  assert.equal(events.at(-1).inputTokens, 40)
  assert.equal(events.at(-1).outputTokens, 6)
  assert.equal(events.at(-1).complete, true)
  await observer.observeAIRequest(() => Promise.resolve({ usage: { prompt_tokens: 20, completion_tokens: 5 } }), identity, { chatId: 'aux', source: 'memory' })
  assert.equal(events.at(-1).source, 'memory')
  assert.equal(events.at(-1).outputTokens, 5)
  observer.setAIUsageSink(null)
})

test('sparse usage packets retain both token counts and cache writes', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  try {
    const stream = await observer.observeAIRequest(() => Promise.resolve(packets([
      { usage: { prompt_tokens: 1_000, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 200 } } },
      { usage: { completion_tokens: 50 } },
    ])), identity)
    for await (const unused of stream) void unused
    const result = events.at(-1)
    assert.equal(result.inputTokens, 1_000)
    assert.equal(result.outputTokens, 50)
    assert.equal(result.cacheReadTokens, 100)
    assert.equal(result.cacheWriteTokens, 200)
    assert.equal(result.complete, true)
  } finally { observer.setAIUsageSink(null) }
})

test('an interrupted compatible stream cannot settle from an early partial usage packet', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  try {
    const stream = await observer.observeAIRequest(() => Promise.resolve((async function* () {
      yield { usage: { prompt_tokens: 100, completion_tokens: 0 } }
      throw new Error('connection lost before final usage')
    })()), identity)
    await assert.rejects(async () => { for await (const unused of stream) void unused }, /connection lost/)
    assert.equal(events.at(-1).inputTokens, 100)
    assert.equal(events.at(-1).complete, false)
    assert.equal(events.at(-1).finished, true)
  } finally { observer.setAIUsageSink(null) }
})

test('reported amounts settle once per request, even without token counts or a tariff', async () => {
  const db = new Database(':memory:')
  schema.runAIUsageSchema(db)
  observer.setAIUsageSink(usage => ledger.recordAIUsage(usage, db))
  try {
    const request = () => Promise.resolve(packets([
      { type: 'response.completed', response: { usage: { cost: 0.0235 } } },
    ]))
    const stream = await observer.observeAIRequest(request,
      { ...identity, providerId: 'openrouter', reportsUsdCost: true, pricing: null }, { chatId: 'chat' }, 'responses')
    for await (const unused of stream) void unused
    const result = ledger.getChatCost('chat', db)
    assert.equal(result.sessionRequests, 1)
    assert.equal(result.sessionReportedRequests, 1)
    assert.equal(result.sessionUnpricedRequests, 0)
    assert.equal(result.lastRequestCostReported, true)
    assert.equal(result.sessionCostCents, 2.35)
    const customStream = await observer.observeAIRequest(request,
      { ...identity, pricing: null }, { chatId: 'custom-chat' }, 'responses')
    for await (const unused of customStream) void unused
    assert.equal(ledger.getChatCost('custom-chat', db).sessionCostCents, null)
    assert.equal(ledger.getChatCost('custom-chat', db).sessionUnpricedRequests, 1)
  } finally { observer.setAIUsageSink(null); db.close() }
})

test('Anthropic input/cache/output cumulative packets normalize once and survive interruption', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  const stream = await observer.observeAIRequest(() => Promise.resolve(packets([
    { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 50 } } },
    { type: 'message_delta', usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ])), identity, { chatId: 'anthropic' }, 'anthropic')
  for await (const unused of stream) void unused
  assert.equal(events.at(-1).inputTokens, 350)
  assert.equal(events.at(-1).cacheReadTokens, 200)
  assert.equal(events.at(-1).outputTokens, 30)
  assert.equal(events.at(-1).complete, true)
  const interrupted = await observer.observeAIRequest(() => Promise.resolve((async function* () {
    yield { type: 'message_start', message: { usage: { input_tokens: 50 } } }
    throw new Error('socket closed')
  })()), identity, { chatId: 'anthropic' }, 'anthropic')
  await assert.rejects(async () => { for await (const unused of interrupted) void unused }, /socket closed/)
  assert.equal(events.at(-1).inputTokens, 50)
  assert.equal(events.at(-1).complete, false)
  observer.setAIUsageSink(null)
})

test('async usage contexts isolate concurrent main/background chats', async () => {
  const events = []
  observer.setAIUsageSink(event => events.push(event))
  await Promise.all(['chat-a', 'chat-b'].map(chatId => observer.withAIUsageContext({ chatId }, async () => {
    await Promise.resolve()
    return observer.observeAIRequest(() => Promise.resolve({ usage: { prompt_tokens: 10, completion_tokens: 1 } }), identity)
  })))
  assert.deepEqual(events.map(event => event.chatId).sort(), ['chat-a', 'chat-b'])
  observer.setAIUsageSink(null)
})

function event(overrides = {}) {
  return { ...identity, requestId: 'request-1', chatId: 'chat', source: 'main', timestamp: 1000,
    inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 50_000, complete: true, finished: true, ...overrides }
}

test('SQLite ledger deduplicates cumulative packets and persists main/subagent/background totals', () => {
  const db = new Database(':memory:')
  schema.runAIUsageSchema(db)
  try {
    ledger.recordAIUsage(event({ complete: false, finished: false, outputTokens: undefined }), db)
    assert.equal(ledger.getChatCost('chat', db).sessionUnpricedRequests, 1)
    ledger.recordAIUsage(event(), db)
    ledger.recordAIUsage(event(), db)
    ledger.recordAIUsage(event({ requestId: 'subagent', modelId: 'other-model', source: 'subagent', timestamp: 2000 }), db)
    ledger.recordAIUsage(event({ requestId: 'memory', source: 'memory', timestamp: 3000 }), db)
    const result = ledger.getChatCost('chat', db)
    assert.equal(result.sessionRequests, 3)
    assert.equal(result.sessionUnpricedRequests, 0)
    assert.ok(Math.abs(result.sessionCostCents - 30.6) < 1e-10)
    assert.equal(result.lastRequestCostCents, 10.2)
    assert.equal(result.accountingStartedAt, 1000)
    // A reloaded service/worker reads the DB rather than a process-local map.
    const reloaded = load('src/main/services/usageLedger.ts', {
      '../../core/db/handle': {}, '../../core/tokens/usageTracker': usage,
      '../../core/ai/requestUsage': observer, '../../core/logger': { log: () => {} },
    })
    assert.equal(reloaded.getChatCost('chat', db).sessionCostCents, result.sessionCostCents)
    ledger.recordAIUsage(event({ outputTokens: 9999 }), db)
    assert.equal(ledger.getChatCost('chat', db).lastRequestCostCents, 10.2)
    assert.equal(ledger.getChatCost('chat', db).sessionCostCents, result.sessionCostCents)
    ledger.recordAIUsage(event({ complete: false, outputTokens: undefined }), db)
    assert.equal(ledger.getChatCost('chat', db).sessionUnpricedRequests, 0)
  } finally { db.close() }
})

test('missing usage/tariffs remain visibly unpriced and detail retention preserves lifetime totals', () => {
  const db = new Database(':memory:')
  schema.runAIUsageSchema(db)
  try {
    ledger.recordAIUsage(event({ inputTokens: undefined, outputTokens: undefined, complete: false }), db)
    assert.equal(ledger.getChatCost('chat', db).sessionCostCents, null)
    ledger.recordAIUsage(event({ requestId: 'no-tariff', pricing: null }), db)
    assert.equal(ledger.getChatCost('chat', db).sessionUnpricedRequests, 2)
    for (let i = 0; i < 2005; i++) ledger.recordAIUsage(event({ requestId: `r${i}`, timestamp: 2000 + i }), db)
    const summary = ledger.getChatCost('chat', db)
    assert.equal(summary.sessionRequests, 2007)
    assert.equal(summary.sessionUnpricedRequests, 2)
    assert.ok(Math.abs(summary.sessionCostCents - 2005 * 10.2) < 1e-6)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_usage_requests WHERE chat_id = ?').get('chat').n, 2000)
  } finally { db.close() }
})

test('existing usage databases retain totals and treat legacy prices as estimates', () => {
  const db = new Database(':memory:')
  try {
    schema.runAIUsageSchema(db)
    ledger.recordAIUsage(event(), db)
    // Remove the new fields to represent an installed database from the prior build.
    db.exec(`ALTER TABLE ai_usage_requests DROP COLUMN cost_reported;
      ALTER TABLE ai_usage_totals DROP COLUMN last_cost_reported;
      ALTER TABLE ai_usage_totals DROP COLUMN reported_requests;`)
    schema.runAIUsageSchema(db)
    schema.runAIUsageSchema(db)
    const legacy = ledger.getChatCost('chat', db)
    assert.equal(legacy.sessionCostCents, 10.2)
    assert.equal(legacy.sessionReportedRequests, 0)
    assert.equal(legacy.lastRequestCostReported, false)
    ledger.recordAIUsage(event({ requestId: 'reported', reportedCostCents: 2, timestamp: 2000 }), db)
    const mixed = ledger.getChatCost('chat', db)
    assert.equal(mixed.sessionRequests, 2)
    assert.equal(mixed.sessionCostCents, 12.2)
    assert.equal(mixed.sessionReportedRequests, 1)
    assert.equal(mixed.lastRequestCostReported, true)
  } finally { db.close() }
})

const constants = load('src/shared/constants.ts')
function loadClient(FakeSDK, overrides = {}) {
  return load('src/core/ai/AIClient.ts', {
    openai: FakeSDK, '@anthropic-ai/sdk': FakeSDK,
    worker_threads: { isMainThread: false, workerData: { codexToken: 'expired-fixture', codexAccountId: 'fixture-account' } },
    '../../shared/reasoningModels': { buildReasoningParams: () => ({}), responsesReasoningParam: () => ({}) },
    '../tokens/gatewayModelsCache': { getGatewayModelsCache: () => [] },
    '../tokens/modelCatalog': { getCatalogModel: () => null },
    '../../shared/roundRobin': { getNextApiKey: providers => ({ key: 'fixture', updatedProviders: providers }) },
    '../../shared/modelEndpoint': load('src/shared/modelEndpoint.ts'),
    './providerJson': load('src/core/ai/providerJson.ts'),
    './keyFailover': { KeyFailover: class { forProvider() { return undefined } } },
    '../../shared/localInference': { localInferenceUrl: () => undefined },
    '../../shared/constants': constants,
    './opencodeGo': load('src/core/ai/opencodeGo.ts', { '../../shared/constants': constants, './requestUsage': observer }),
    './anthropicConverters': { isAnthropicProvider: () => false },
    './shared': { log: () => {}, sleep: async () => {}, backoffDelay: () => 0, OVERALL_TIMEOUT_MS: 1000, DEFAULT_TEMPERATURE: 0.3, DEFAULT_MAX_TOKENS: 1024, extractReasoningText: value => value },
    './anthropicNative': {},
    './toolImageMessages': { routeToolImagesToUser: messages => messages, summarizeImagePayload: () => ({ images: 0 }) },
    './toolCallHistory': { repairToolCallHistory: messages => messages },
    '../tokens/usageTracker': usage, './mediaSupport': {}, './requestUsage': observer,
    ...overrides,
  })
}

test('AIClient SDK boundary counts complete, plugin tools, empty-stream fallback and embedding usage without paid calls', async () => {
  const queued = []
  const calls = []
  class FakeSDK {
    constructor(options) {
      this.baseURL = options.baseURL
      const resource = () => ({ create: async params => {
        calls.push(params)
        assert.ok(queued.length, 'unexpected extra API request')
        const response = queued.shift()
        if (response instanceof Error) throw response
        return response
      } })
      this.chat = { completions: resource() }
      this.responses = resource()
      this.embeddings = resource()
    }
  }
  const { AIClient, setCodexTokenRefresher } = loadClient(FakeSDK)
  const values = {
    providers: [{ id: 'fixture', enabled: true, baseUrl: 'http://fixture.invalid' }],
    modelAssignments: [{ role: 'main', providerId: 'fixture', modelId: 'fixture-model' }],
    customModels: [{ id: 'fixture-model', providerId: 'fixture', inputPrice: 1, outputPrice: 2 }],
  }
  const store = { get: (key, fallback) => values[key] ?? fallback, set: (key, value) => { values[key] = value } }
  const client = new AIClient(store, { chatId: 'fixture-chat' })
  const events = []
  observer.setAIUsageSink(value => events.push(value))
  try {
    queued.push({ choices: [{ message: { content: 'plain' } }], usage: { prompt_tokens: 20, completion_tokens: 5 } })
    assert.equal(await client.complete([{ role: 'user', content: 'hello' }], 'main'), 'plain')
    assert.equal(events.at(-1).pricing.inputPerM, 100)
    assert.equal(events.at(-1).chatId, 'fixture-chat')

    queued.push(packets([{ choices: [], usage: { prompt_tokens: 30, completion_tokens: 0 } }]))
    queued.push({ choices: [{ message: { content: 'fallback' } }], usage: { prompt_tokens: 30, completion_tokens: 3 } })
    let text = ''
    await client.streamChat([{ role: 'user', content: 'hello' }], { onToken: token => { text += token }, onDone: () => {}, onError: error => { throw error } })
    assert.equal(text, 'fallback')

    queued.push({ choices: [{ message: { tool_calls: [{ id: 't1', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] } }], usage: { prompt_tokens: 40, completion_tokens: 4 } })
    queued.push({ choices: [{ message: { content: 'tool-result' } }], usage: { prompt_tokens: 50, completion_tokens: 5 } })
    const allowed = [{ type: 'function', function: { name: 'fixture_tool', parameters: { type: 'object' } } }]
    assert.equal(await client.completeWithTools([{ role: 'user', content: 'hello' }], allowed, async () => 'tool output'), 'tool-result')

    queued.push({ data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 7, total_tokens: 7 } })
    assert.deepEqual(await client.embed('fixture'), [0.1, 0.2])
    assert.equal(events.at(-1).outputTokens, 0)
    assert.equal(events.at(-1).complete, true)
    assert.equal(new Set(events.map(value => value.requestId)).size, 6)
    assert.equal(calls.length, 6)
    assert.equal(queued.length, 0)

    // Codex's first HTTP request returns 401; only the accepted request after
    // token refresh must enter the ledger, through the newly created SDK.
    values.providers = [{ id: 'fixture-codex', type: 'openai-codex', enabled: true, baseUrl: 'http://fixture.invalid' }]
    values.modelAssignments = [{ role: 'main', providerId: 'fixture-codex', modelId: 'fixture-model' }]
    values.customModels = [{ id: 'fixture-model', providerId: 'fixture-codex', inputPrice: 1, outputPrice: 2 }]
    let refreshes = 0
    setCodexTokenRefresher(async () => { refreshes++; return 'refreshed-fixture' })
    const beforeRefreshEvents = events.length
    queued.push(Object.assign(new Error('fixture session expired'), { status: 401 }))
    queued.push(packets([
      { type: 'response.output_text.delta', delta: 'refreshed answer' },
      { type: 'response.completed', response: { usage: { input_tokens: 1000, output_tokens: 20, input_tokens_details: { cached_tokens: 500 } } } },
    ]))
    assert.equal((await client.chatWithTools([{ role: 'user', content: 'hello' }], [])).content, 'refreshed answer')
    assert.equal(refreshes, 1)
    assert.equal(calls.length, 8)
    const refreshedEvents = events.slice(beforeRefreshEvents)
    assert.equal(new Set(refreshedEvents.map(value => value.requestId)).size, 1, 'successful refreshed SDK request must be observed once')
    const final = refreshedEvents.at(-1)
    assert.equal(final.complete, true)
    assert.equal(final.providerId, 'fixture-codex')
    assert.equal(final.modelId, 'fixture-model')
    assert.equal(final.chatId, 'fixture-chat')
    assert.equal(final.cacheReadTokens, 500)
    const db = new Database(':memory:')
    schema.runAIUsageSchema(db)
    try {
      for (const event of refreshedEvents) ledger.recordAIUsage(event, db)
      const total = ledger.getChatCost('fixture-chat', db)
      assert.equal(total.sessionRequests, 1)
      assert.equal(total.sessionUnpricedRequests, 0)
      assert.equal(total.sessionCostCents, 0.104)
    } finally { db.close() }

    values.modelAssignments = [{ role: 'main', providerId: 'fixture', modelId: 'fixture-model' }]
    for (const [baseUrl, expected] of [
      ['https://openrouter.ai/api/v1', 2.5],
      ['https://openrouter.ai.fixture.invalid/api/v1', undefined],
      ['http://openrouter.ai/api/v1', undefined],
    ]) {
      values.providers = [{ id: 'fixture', enabled: true, baseUrl }]
      queued.push({ choices: [{ message: { content: 'ok' } }], usage: { cost: 0.025 } })
      await client.complete([{ role: 'user', content: 'Hello' }], 'main')
      assert.equal(events.at(-1).reportedCostCents, expected)
    }
  } finally { observer.setAIUsageSink(null) }
})

test('OpenCode Go uses one opaque session per chat across real SDK retries, streaming, tools and fallback', async () => {
  const { OpenAI } = require('openai')
  const { Response, Headers } = globalThis
  const requests = []
  const events = deltas => new Response(deltas.map(delta =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n').join('') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } })
  let emptyStream = false
  let rejectSession = false
  const send = async (url, init) => {
    const headers = new Headers(init.headers)
    const body = JSON.parse(init.body)
    requests.push({ url: String(url), body, session: headers.get('x-opencode-session'), ua: headers.get('user-agent') })
    if (rejectSession) return Response.json({ error: { message: 'Request is missing x-opencode-session' } }, { status: 400 })
    if (requests.length === 1) return Response.json({ error: { message: 'retry' } }, { status: 503, headers: { 'retry-after-ms': '1' } })
    if (String(url).endsWith('/responses')) return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] })
    if (body.stream) return events(emptyStream ? [] : [
      { content: '<th' }, { content: 'ink>one' }, { content: 'two</th' }, { content: 'ink>' },
      { reasoning_content: 'three', content: 'ok' },
    ])
    return Response.json({ choices: [{ message: { content: 'ok' } }] })
  }
  class TestSDK extends OpenAI {
    constructor(options) { super({ ...options, fetch: send }) }
  }
  const { AIClient } = loadClient(TestSDK, { '../../shared/roundRobin': load('src/shared/roundRobin.ts') })
  const provider = { id: 'custom-123', type: 'custom', enabled: true, apiKey: 'fixture', baseUrl: 'https://opencode.ai/inference/go/openai/v1' }
  const assignment = { role: 'main', providerId: provider.id, modelId: 'deepseek-v4.1-flash' }
  const data = { providers: [provider], modelAssignments: [assignment], modelParams: { anonymousUserAgent: true } }
  const store = { get: (key, fallback) => data[key] ?? fallback, set: () => assert.fail('single key should never require a store write') }
  const messages = [{ role: 'user', content: 'test' }]
  const client = new AIClient(store)
  const chatId = 'private-chat-A'
  observer.setDefaultAIUsageContext({ chatId })
  try {
    assert.equal(await client.complete(messages, 'main'), 'ok')
    assert.equal(requests.length, 2)
    const session = requests[0].session
    assert.match(session, /^[a-f0-9]{32}$/)
    assert.equal(requests[0].body.model, assignment.modelId)
    assert.equal(requests[0].ua, constants.CLIENT_USER_AGENT)
    let thinking = '', answer = ''
    const callbacks = { onToken: text => { answer += text }, onThinkingToken: text => { thinking += text }, onDone() {}, onError(e) { throw e } }
    await client.streamChat(messages, callbacks)
    assert.equal(thinking, 'onetwothree')
    assert.equal(answer, 'ok')
    assert.equal(requests.length, 3)
    emptyStream = true
    await client.streamChat(messages, callbacks)
    assert.deepEqual(requests.slice(-2).map(r => r.body.stream), [true, false])
    emptyStream = false
    const agent = new AIClient(store, { chatId })
    assert.equal((await agent.chatWithTools(messages, [])).content, '<think>onetwo</think>ok')
    assert.equal(await agent.completeWithTools(messages, [], async () => 'ok'), 'ok')
    provider.id = assignment.providerId = 'opencode-go'
    provider.baseUrl = 'https://opencode.ai/zen/go/v1'
    await agent.complete(messages, 'main', undefined, { model: 'muse-spark-test' })
    assert.match(requests.at(-1).url, /\/responses$/)
    assert.ok(requests.every(r => r.session === session))
    const before = requests.length
    rejectSession = true
    await assert.rejects(agent.complete(messages, 'main'), /x-opencode-session/)
    assert.equal(requests.length, before + 1)
    rejectSession = false
    observer.setDefaultAIUsageContext({})
    data.modelAssignments = []
    data.apiEndpoint = 'https://opencode.ai/inference/go/v1'
    data.apiKey = 'fixture'
    await Promise.all([chatId, 'private-chat-B', chatId].map(id =>
      observer.withAIUsageContext({ chatId: id }, () => client.complete([{ role: 'user', content: id }], 'main'))))
    const concurrent = requests.slice(-3)
    assert.ok(concurrent.every(r => r.session && (r.session === session) === (r.body.messages[0].content === chatId)))
    data.apiEndpoint = 'https://opencode.ai.example.com/inference/go/v1'
    client.reload()
    await client.complete(messages, 'main')
    assert.equal(requests.at(-1).session, null)
  } finally { observer.setDefaultAIUsageContext({}) }
})

test('Go routing recognizes explicit IDs and only the official custom endpoints', () => {
  assert.ok(constants.isOpencodeGo('https://proxy.invalid/v1', 'custom-1', 'opencode-go'))
  assert.ok(constants.isOpencodeGo('https://opencode.ai/inference/go/openai/v1/'))
  assert.ok(constants.isOpencodeGo('https://opencode.ai/zen/go/v1'))
  for (const base of ['https://opencode.ai/zen/v1', 'https://opencode.ai/inference/gone', 'https://example.com/?q=opencode.ai/inference/go', 'http://opencode.ai/inference/go']) {
    assert.equal(constants.isOpencodeGo(base), false)
  }
})

test('JSON negotiation is opt-in: real SDK wire shape, no format on ordinary prompts and no strict without capability', async () => {
  const { OpenAI } = require('openai')
  const bodies = []
  class WireSDK extends OpenAI {
    constructor(options) {
      super({ ...options, fetch: async (_url, init) => {
        const body = JSON.parse(init.body)
        bodies.push(body)
        const msg = { content: '{"status":"met","detail":"ok"}' }
        if (!body.stream) return Response.json({ choices: [{ message: msg }] })
        return new Response('data: ' + JSON.stringify({ choices: [{ delta: msg, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } })
      } })
    }
  }
  const { AIClient } = loadClient(WireSDK)
  const provider = { type: 'custom', id: 'custom-1', enabled: true, baseUrl: 'https://proxy.invalid/v1', apiKey: 'fixture' }
  const data = { providers: [provider], modelAssignments: [{ role: 'main', providerId: provider.id, modelId: 'actual' }] }
  const client = new AIClient({ get: (name, fallback) => data[name] ?? fallback })
  const messages = [{ role: 'user', content: 'Return JSON' }]
  const send = () => client.chatWithTools(messages, [], undefined, 'main', ...Array(8).fill(undefined), { jsonOutput: 'persistence' })
  for (const mode of ['unknown', 'unsupported', 'object', 'schema', 'strict_schema']) {
    provider.jsonCapability = mode
    await send()
    const body = bodies.at(-1)
    assert.equal(body.model, 'actual')
    assert.ok(!('tools' in body) && !('tool_choice' in body))
    if (mode === 'unknown' || mode === 'unsupported') assert.ok(!('response_format' in body))
    else if (mode === 'object') assert.deepEqual(body.response_format, { type: 'json_object' })
    else {
      assert.equal(body.response_format.type, 'json_schema')
      assert.equal(body.response_format.json_schema.strict, mode === 'strict_schema' ? true : undefined)
      assert.deepEqual(body.response_format.json_schema.schema.properties.status.enum, ['met', 'not_met'])
    }
  }
  await client.chatWithTools(messages, [])
  assert.ok(!('response_format' in bodies.at(-1)))
  await client.complete(messages, 'main', undefined, { jsonOutput: 'object' })
  assert.deepEqual(bodies.at(-1).response_format, { type: 'json_object' })
  await client.streamChat(messages, { jsonOutput: 'object', onDone() {}, onToken() {}, onError(e) { throw e } })
  assert.deepEqual(bodies.at(-1).response_format, { type: 'json_object' })
  provider.type = 'openai'; provider.baseUrl = 'https://api.openai.com/v1'; data.modelAssignments[0].modelId = 'gpt-5-mini'
  await send()
  assert.ok(!('temperature' in bodies.at(-1)) && !('max_tokens' in bodies.at(-1)))
  assert.ok(bodies.at(-1).max_completion_tokens > 0)
  assert.equal(bodies.at(-1).response_format.json_schema.strict, true)
})

test('Responses uses the explicit provider, no empty tools, and final argument JSON rather than an invented empty object', async () => {
  const bodies = []
  const events = [
    [{ type: 'response.output_text.delta', delta: 'answer' }, { type: 'response.completed' }],
    [{ type: 'response.output_item.added', item: { type: 'function_call', id: 'item', call_id: 'call', name: 'lookup' } },
      { type: 'response.function_call_arguments.delta', item_id: 'item', delta: '{"q":' },
      { type: 'response.function_call_arguments.done', item_id: 'item', arguments: '{"q":"text"}' }, { type: 'response.completed' }],
  ]
  class SDK {
    constructor() {
      this.chat = { completions: { create: () => assert.fail('wrong route') } }
      this.embeddings = { create() {} }
      this.responses = { create: async body => { bodies.push(body); return packets(events.shift()) } }
    }
  }
  const { AIClient } = loadClient(SDK)
  const provider = { id: 'opencode-free', type: 'opencode-free', baseUrl: 'https://fixture.invalid/v1', enabled: true, apiKey: 'fixture' }
  const client = new AIClient({ get: (name, fallback) => name === 'providers' ? [provider] : fallback })
  const send = tools => client.chatWithTools([], tools, undefined, 'main', ...Array(8).fill(undefined), { providerId: provider.id, modelId: 'muse-spark-demo' })
  assert.equal((await send([])).content, 'answer')
  assert.ok(!('tools' in bodies[0]) && !('tool_choice' in bodies[0]))
  const result = await send([{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }])
  assert.equal(result.tool_calls[0].function.arguments, '{"q":"text"}')
  assert.equal(bodies[1].tools[0].name, 'lookup')
  const added = { type: 'response.output_item.added', item: { type: 'function_call', id: 'item', call_id: 'id', name: 'lookup' } }
  events.push([added, { type: 'response.completed' }], [added, added], [{ type: 'response.incomplete' }],
    [{ type: 'response.output_text.delta', delta: 'partial' }])
  await assert.rejects(send([]), /JSON/)
  await assert.rejects(send([]), /повторный/)
  await assert.rejects(send([]), /не завершён/)
  await assert.rejects(send([]), /оборвался/)
  assert.equal(bodies.length, 6)
})

test('format errors and truncated verification are not paid twice or exposed as success', async () => {
  const replies = [400, 422].map(status => Object.assign(new Error('unsupported response_format: fixture-secret'), { status }))
  replies.push(packets([{ choices: [{ delta: { content: '{"status":"met"}' }, finish_reason: 'length' }] }]))
  replies.push(packets([{ choices: [{ delta: { refusal: '{"status":"met"}' }, finish_reason: 'stop' }] }]))
  let requests = 0
  class SDK {
    constructor() {
      this.chat = { completions: { create: async () => {
        requests++
        const next = replies.shift()
        if (next instanceof Error) throw next
        return next
      } } }
      this.embeddings = this.responses = { create() {} }
    }
  }
  const provider = { id: 'custom-fixture', type: 'custom', enabled: true, baseUrl: 'https://proxy.invalid/v1', jsonCapability: 'object' }
  const data = { providers: [provider], modelAssignments: [{ role: 'main', modelId: 'actual', providerId: provider.id }] }
  const { AIClient } = loadClient(SDK)
  const client = new AIClient({ get: (name, fallback) => data[name] ?? fallback })
  const verify = () => client.chatWithTools([], [], undefined, 'main', ...Array(8).fill(undefined), { jsonOutput: 'persistence', bounded: true })
  for (const status of [400, 422]) {
    await assert.rejects(verify(), e => e.message.includes('JSON') && e.message.includes(String(status)) && !e.message.includes('fixture-secret'))
  }
  await assert.rejects(verify(), /JSON/)
  await assert.rejects(verify(), /JSON/)
  assert.equal(requests, 4)
})

test('plugin tool round validates the entire JSON batch before executing any callback', async () => {
  const valid = { type: 'function', id: 'first', function: { name: 'lookup', arguments: '{}' } }
  const schema = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
  for (const bad of [valid, { ...valid, id: 'second', function: { ...valid.function, name: 'other' } },
    ...['', '[]', 'null', '1', '{"unfinished":'].map(args => ({ ...valid, id: 'second', function: { ...valid.function, arguments: args } }))]) {
    let executions = 0
    class SDK {
      constructor() {
        this.chat = { completions: { create: async () => ({ choices: [{ message: { tool_calls: [valid, bad] } }] }) } }
        this.embeddings = this.responses = { create() {} }
      }
    }
    const { AIClient } = loadClient(SDK)
    await assert.rejects(new AIClient({ get: (_name, fallback) => fallback }).completeWithTools([], schema, async () => { executions++ }), /JSON|инструмент/i)
    assert.equal(executions, 0)
  }
})

test('custom chat does not retry or reroute a partial reasoning stream and omits empty tools', async () => {
  const calls = []
  class Fixture {
    constructor(options) {
      this.baseURL = options.baseURL
      const create = async params => {
        calls.push(params)
        return (async function* () {
          yield { choices: [{ delta: { reasoning: 'thinking' } }] }
          yield { choices: [{ delta: { content: 'partial' } }] }
          throw new Error('socket disconnected')
        })()
      }
      this.chat = { completions: { create } }
      this.responses = { create }
      this.embeddings = { create }
    }
  }
  const { AIClient } = loadClient(Fixture, { '../../shared/roundRobin': load('src/shared/roundRobin.ts') })
  const provider = { id: 'custom-fixture', type: 'custom', enabled: true, isCustom: true,
    baseUrl: 'https://proxy.invalid/v1', apiKey: 'fixture', modelAliases: { actual: 'My favorite' } }
  const assignment = { role: 'main', modelId: 'actual', providerId: provider.id }
  const store = { get: (name, fallback) => ({ providers: [provider], modelAssignments: [assignment] })[name] ?? fallback }
  const client = new AIClient(store)
  const messages = [{ role: 'user', content: 'test' }]
  const events = []
  const callbacks = {
    onThinkingToken: token => events.push(token), onToken: token => events.push(token),
    onDone: () => assert.fail('should signal interruption'), onError: err => events.push(err.message),
  }
  await client.streamChat(messages, callbacks, 'main', undefined, undefined, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'actual')
  assert.equal(calls[0].temperature, 0)
  assert.deepEqual(events.slice(0, 2), ['thinking', 'partial'])
  assert.match(events[2], /прерван/)
  await assert.rejects(client.chatWithTools(messages, []), /socket disconnected/)
  assert.equal(calls.length, 2)
  assert.equal('tools' in calls[1], false)
  assert.equal('tool_choice' in calls[1], false)
  provider.apiKey = ''
  await assert.rejects(client.streamChat(messages, callbacks), /ключ API/)
  provider.enabled = false
  await assert.rejects(client.streamChat(messages, callbacks), /недоступен/)
  assert.equal(calls.length, 2)
})

test('Responses-only discovery is isolated by provider and endpoint even when model IDs match', async () => {
  const calls = []
  class Fixture {
    constructor(options) {
      this.baseURL = options.baseURL
      this.chat = { completions: { create: async () => {
        calls.push(['chat', this.baseURL])
        if (this.baseURL === 'https://a.invalid/v1') throw Object.assign(new Error('unsupported completions'), { status: 501 })
        return { choices: [{ message: { content: 'chat answer' } }] }
      } } }
      this.responses = { create: async () => { calls.push(['responses', this.baseURL]); return { output_text: 'responses answer' } } }
      this.embeddings = { create() {} }
    }
  }
  const provider = { id: 'opencode', type: 'opencode', enabled: true, baseUrl: 'https://a.invalid/v1', apiKey: 'fixture' }
  const assignment = { role: 'main', modelId: 'identical', providerId: provider.id }
  const store = { get: (name, fallback) => ({ providers: [provider], modelAssignments: [assignment] })[name] ?? fallback }
  const { AIClient } = loadClient(Fixture)
  const client = new AIClient(store)
  assert.equal(await client.complete([], 'main'), 'responses answer')
  assert.equal(await client.complete([], 'main'), 'responses answer')
  provider.baseUrl = 'https://b.invalid/v1'
  assert.equal(await client.complete([], 'main'), 'chat answer')
  provider.id = assignment.providerId = 'custom-other'
  provider.type = 'custom'
  assert.equal(await client.complete([], 'main'), 'chat answer')
  assert.deepEqual(calls.map(c => c[0]), ['chat', 'responses', 'responses', 'chat', 'chat'])
})

test('partial Responses fallback never replays text generation in chat or tool mode', async () => {
  let chats = 0, responses = 0
  class Fixture {
    constructor(options) {
      this.baseURL = options.baseURL
      this.chat = { completions: { create: async () => { chats++; throw Object.assign(new Error('server error'), { status: 500 }) } } }
      this.responses = { create: async () => {
        responses++
        return (async function* () {
          yield { type: 'response.output_text.delta', delta: 'paid partial answer' }
          throw new Error('socket disconnected')
        })()
      } }
      this.embeddings = { create() {} }
    }
  }
  const provider = { id: 'opencode', type: 'opencode', enabled: true, baseUrl: 'https://a.invalid/v1', apiKey: 'fixture' }
  const store = { get: (name, fallback) => ({ providers: [provider], modelAssignments: [{ role: 'main', modelId: 'actual', providerId: provider.id }] })[name] ?? fallback }
  const { AIClient } = loadClient(Fixture)
  const client = new AIClient(store)
  let answer = '', error
  await client.streamChat([], { onToken: value => { answer += value }, onError: e => { error = e }, onDone: () => assert.fail('interrupted stream') })
  assert.equal(answer, 'paid partial answer')
  assert.match(error.message, /socket disconnected/)
  assert.equal(chats, 1)
  assert.equal(responses, 1)
  await assert.rejects(client.chatWithTools([], []), /socket disconnected/)
  assert.equal(chats, 2)
  assert.equal(responses, 2)
})

test('array text, nested reasoning and refusal chunks stay readable without requesting a second answer', async () => {
  const shared = load('src/core/ai/shared.ts', { '../logger': { log() {} } })
  assert.equal(shared.extractReasoningText([null, 'a', 7, { content: [{ text: 'b' }] }, { delta: { thinking: 'c' } }]), 'abc')
  let calls = 0
  class Fixture {
    constructor(options) {
      this.baseURL = options.baseURL
      this.chat = { completions: { create: async () => {
        calls++
        return (async function* () {
          yield { choices: [{ delta: { reasoning_details: [null, { text: 'reason' }] } }] }
          yield { choices: [{ delta: { content: [{ type: 'text', text: 'text' }, null] } }] }
          yield { choices: [{ delta: { refusal: 'refusal' } }] }
        })()
      } } }
      this.responses = { create() {} }; this.embeddings = { create() {} }
    }
  }
  const provider = { id: 'custom-fixture', type: 'custom', enabled: true, baseUrl: 'https://a.invalid/v1', apiKey: 'fixture' }
  const store = { get: (name, fallback) => ({ providers: [provider], modelAssignments: [{ role: 'main', modelId: 'actual', providerId: provider.id }] })[name] ?? fallback }
  const { AIClient } = loadClient(Fixture, { './shared': shared })
  let output = '', reasoning = ''
  await new AIClient(store).streamChat([], { onToken: text => { output += text }, onThinkingToken: text => { reasoning += text }, onError: e => { throw e }, onDone() {} })
  assert.equal(output, 'textrefusal')
  assert.equal(reasoning, 'reason')
  assert.equal(calls, 1)
})
