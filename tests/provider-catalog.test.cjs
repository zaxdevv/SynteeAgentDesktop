const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { OpenAI } = require('openai')

function load(file, dependencies = {}, globals = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', ...Object.keys(globals), code)(
    name => dependencies[name] ?? require(name), module, module.exports, ...Object.values(globals))
  return module.exports
}

const route = load('src/shared/modelEndpoint.ts')
const constants = load('src/shared/constants.ts')
const rotation = load('src/shared/roundRobin.ts')
const list = load('src/main/services/modelList.ts')
const { listProviderModels } = load('src/main/services/providerModels.ts', {
  '../../shared/modelEndpoint': route, '../../shared/constants': constants, '../../shared/roundRobin': rotation, './modelList': list,
})
const { customChatFetch } = load('src/core/ai/customChat.ts', { '../../shared/modelEndpoint': route })
const { KeyFailover } = load('src/core/ai/keyFailover.ts', {
  '../../shared/roundRobin': rotation, './customChat': { customChatFetch },
})
const p = { id: 'custom-test', type: 'custom', enabled: true, isCustom: true, name: 'Test',
  baseUrl: 'https://proxy.example/v1', modelsEndpoint: 'GET /v1/models', apiKey: 'fixture' }
const ids = result => result.map(m => m.id)

test('pasted GET, SDK roots and proxy paths resolve without doubling /v1 or leaking the query in previews', () => {
  for (const [base, path, expected] of [
    ['/v1', 'GET /v1/models', '/v1/models'],
    ['/v1/', '/GET /v1/models', '/v1/models'],
    ['/v1', 'get models HTTP/1.1', '/v1/models'],
    ['/openai/v1/', '/v1/models?limit=20', '/openai/v1/models?limit=20'],
    ['/inference/go/openai/v1', '/inference/go/openai/v1/models', '/inference/go/openai/v1/models'],
    ['/v1/chat/completions', '', '/v1/models'],
    ['/v1/models', '/models', '/v1/models'],
    ['/v1', 'GET https://proxy.example/custom/models?q=abc', '/custom/models?q=abc'],
    ['/v1', '/v2/models', '/v2/models'],
    ['/v1', 'models', '/v1/models'],
  ]) {
    const { method, urls, body } = route.modelRequest({ ...p, baseUrl: 'https://proxy.example' + base, modelsEndpoint: path })
    assert.equal(method, 'GET')
    assert.equal(body, undefined)
    assert.equal(urls[0].href, 'https://proxy.example' + expected)
  }
  assert.equal(route.modelEndpointLabel({ ...p, modelsEndpoint: '/models?access_token=secret' }), 'GET https://proxy.example/v1/models?…')
  assert.throws(() => route.modelRequest({ ...p, modelsEndpoint: 'DELETE /v1/models' }), /GET/)
  assert.throws(() => route.modelRequest({ ...p, modelsEndpoint: 'file:///path' }), /HTTP/)
  assert.throws(() => route.modelRequest({ ...p, modelsEndpoint: 'https://user:pass@proxy.example/models' }), /пароля/)
  assert.throws(() => route.modelRequest({ ...p, modelsEndpoint: '//different.example/models' }), /протоколом/)
  assert.throws(() => route.chatRequestUrl({ ...p, chatEndpoint: 'GET /completions' }), /POST/)
})

test('strings, mixed arrays, maps, popular shapes and custom field paths retain provider IDs and limits', () => {
  assert.deepEqual(ids(list.parseModelList(['a', 'b', '', 'a', {}, null])), ['a', 'b'])
  assert.deepEqual(ids(list.parseModelList({ data: { models: ['foo', { id: 'Bar' }, { model_id: 'a/b' }] } })), ['foo', 'Bar', 'a/b'])
  assert.deepEqual(ids(list.parseModelList({ models: { 'a/b': { name: 'Nice' }, other: 'Other' } })), ['a/b', 'other'])
  assert.deepEqual(ids(list.parseModelList({ models: [{ model: 'qwen:4b', name: 'Qwen' }] })), ['qwen:4b'])
  assert.deepEqual(list.parseModelList({ models: [{ name: 'models/gemini', displayName: 'Gemini', inputTokenLimit: 65536 }] }),
    [{ id: 'gemini', name: 'Gemini', contextWindow: 65536 }])
  assert.deepEqual(list.parseModelList({ result: { pages: [{ output: [{ props: { code: 'a', alias: 'A' }, context_length: '12000' }] }] } },
    { listPath: '$.result.pages.0.output', idField: 'props.code', nameField: 'props.alias' }),
    [{ id: 'a', name: 'A', contextWindow: 12000 }])
  for (const invalid of [{ error: { message: 'do not display' } }, { data: [] }, { results: [{}] }, { message: 'hello' }, null]) {
    assert.throws(() => list.parseModelList(invalid))
  }
})

test('GET test and refresh use auth, retry rejected keys only, and follow same-origin pages', async () => {
  const seen = []
  const result = await listProviderModels({ ...p, apiKeys: ['bad', 'good'] }, async (url, init) => {
    const key = new Headers(init.headers).get('authorization')
    seen.push([url.pathname + url.search, init.method, key])
    assert.equal(init.redirect, 'manual')
    assert.equal(init.body, undefined)
    if (key === 'Bearer bad') return new Response('denied', { status: 401 })
    return Response.json(url.search ? { data: ['a', 'b'] } : { data: ['a'], nextPageToken: '2' })
  })
  assert.deepEqual(ids(result), ['a', 'b'])
  assert.deepEqual(seen, [['/v1/models', 'GET', 'Bearer bad'], ['/v1/models', 'GET', 'Bearer good'], ['/v1/models?pageToken=2', 'GET', 'Bearer good']])
})

test('catalog redirects, absolute URLs and pagination never forward credentials to a different origin', async () => {
  const external = 'https://catalog.example/models'
  let calls = 0
  await assert.rejects(listProviderModels({ ...p, modelsEndpoint: external }, () => { calls++ }), /Без ключа/)
  assert.equal(calls, 0)
  for (const response of [
    new Response(null, { status: 302, headers: { location: external } }),
    Response.json({ data: ['ok'], next: external }),
  ]) {
    await assert.rejects(listProviderModels(p, async () => { calls++; return response }), /другой сервер/)
  }
  assert.equal(calls, 2)
  await listProviderModels({ ...p, modelsEndpoint: external, modelsCatalog: { auth: 'none' } }, async (url, init) => {
    assert.equal(url.href, external)
    assert.deepEqual(Object.keys(init.headers), ['Accept'])
    return Response.json({ data: ['public'] })
  })
  await assert.rejects(listProviderModels(p, async () => Response.json({ data: ['ok'], next: '/v1/models' })), /повтор/)
})

test('POST is explicit, custom auth and dotted paths work, and invalid JSON never leaves the client', async () => {
  const options = { method: 'POST', auth: 'api-key', listPath: 'result.choices', idField: 'value', body: '{"scope":"chat"}' }
  const provider = { ...p, modelsEndpoint: '/catalog', modelsCatalog: options }
  const result = await listProviderModels(provider, async (url, init) => {
    assert.equal(url.pathname, '/v1/catalog')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers['api-key'], 'fixture')
    assert.equal(init.headers.Authorization, undefined)
    assert.equal(init.body, options.body)
    return Response.json({ result: { choices: [{ value: 'routeA' }] } })
  })
  assert.deepEqual(ids(result), ['routeA'])
  await assert.rejects(listProviderModels({ ...provider, modelsCatalog: { ...options, body: '{' } }, () => assert.fail()), /JSON/)
})

test('auto discovery handles root HTML, native auth and anonymous Zen filtering', async () => {
  const paths = []
  const root = { ...p, baseUrl: 'https://proxy.example', modelsEndpoint: '' }
  const models = await listProviderModels(root, async url => {
    paths.push(url.pathname)
    return url.pathname === '/models' ? new Response('<html/>') : Response.json(['ready'])
  })
  assert.deepEqual(paths, ['/models', '/v1/models'])
  assert.deepEqual(ids(models), ['ready'])
  for (const [type, header] of [['anthropic', 'x-api-key'], ['google', 'x-goog-api-key']]) {
    await listProviderModels({ ...root, type }, async (url, init) => {
      assert.equal(init.headers[header], 'fixture')
      if (type === 'anthropic') {
        assert.ok(init.headers['anthropic-version'])
        assert.equal(url.pathname, '/v1/models')
      }
      return Response.json([{ id: 'a' }])
    })
  }
  assert.deepEqual(ids(await listProviderModels({ ...p, id: 'opencode-free', anonymous: true, apiKey: '' }, async (_, init) => {
    assert.equal(init.headers.Authorization, 'Bearer public')
    return Response.json({ data: ['paid', 'real-free', 'big-pickle', 'deepseek-v4-flash-free'] })
  })), ['real-free', 'big-pickle'])
  await assert.rejects(listProviderModels(p, async () => new Response('secret details', { status: 403 })),
    error => !/secret details/.test(error.message) && /403/.test(error.message))
  await assert.rejects(listProviderModels(p, async () => new Response('[]', { headers: { 'content-length': '20000000' } })), /12 МБ/)
})

function ipcFixture(getModels, catalog = {}) {
  const handlers = {}
  const data = { providers: [p, { ...p, id: 'custom-b' }], cachedModels: [
    { id: 'same', providerId: 'custom-b', name: 'Other', capabilities: [] },
  ] }
  const store = {
    get: (name, fallback) => structuredClone(data[name] ?? fallback),
    set: (name, value) => { data[name] = structuredClone(value) },
  }
  const timer = () => ({ unref() {} })
  const { registerProviderIPC } = load('src/main/ipc/providers.ipc.ts', {
    electron: { ipcMain: { handle: (name, fn) => { handlers[name] = (...args) => fn(null, ...args) } }, BrowserWindow: { getAllWindows: () => [] } },
    '../../shared/constants': constants,
    '../../shared/modelEndpoint': route,
    '../../shared/data/builtinModels': { BUILTIN_MODELS: [] },
    '../../core/tokens/modelCatalog': { getCatalogStatus: () => ({ lastFetch: 1 }), getCatalogModel: () => null, getExactCatalogModel: () => null, inferSpeed: () => 'medium', ...catalog },
    '../../core/tokens/gatewayModelsCache': { GATEWAY_PROVIDER_ID: 'gateway' },
    '../services/codexAuth': {}, '../services/tokenStore': { hasTokens: () => false },
    './gateway.ipc': {}, '../services/gatewayClient': { getGatewayApiUrl: () => 'https://gateway.invalid' },
    '../services/lmStudioCatalog': { createLmStudioCatalog: () => ({}), LM_STUDIO_ID: 'lm-studio' },
    '../services/synteeGatewayProviderState': load('src/main/services/synteeGatewayProviderState.ts'),
    '../services/providerModels': { listProviderModels: getModels },
  }, { setInterval: timer, setTimeout: timer })
  registerProviderIPC(store)
  return { handlers, data }
}

test('aliases stay scoped by provider, preserve IDs across refresh, reset, and work for manual entries', async () => {
  let response = [{ id: 'same', name: 'Original', contextWindow: 12345 }]
  const { handlers: h, data } = ipcFixture(async () => response)
  assert.deepEqual(await h['providers:testKey'](p.id), { ok: true, count: 1 })
  await h['providers:fetchModels'](p.id)
  h['models:setAlias'](p.id, 'same', ' My chat ')
  h['models:saveCustom']({ id: 'manual', name: 'manual', providerId: p.id, capabilities: [] }, 'My manual')
  h['providers:save']({ ...p, name: 'New name' })
  response = [{ id: 'same', name: 'New default' }, { id: 'manual', contextWindow: 9999 }]
  const result = await h['providers:fetchModels'](p.id)
  assert.equal(result.models[0].name, 'My chat')
  const rows = h['models:getAll']()
  assert.equal(rows.length, 3)
  assert.equal(rows.find(m => m.providerId === 'custom-b').name, 'Other')
  assert.equal(rows.find(m => m.id === 'manual').name, 'My manual')
  assert.equal(rows.find(m => m.id === 'manual').contextWindow, 9999)
  assert.equal(rows.find(m => m.id === 'manual').isCustom, true)
  assert.equal(data.cachedModels.find(m => m.providerId === p.id).name, 'New default')
  h['models:setAlias'](p.id, 'same', '')
  assert.equal(h['models:getAll']().find(m => m.providerId === p.id).name, 'New default')
  h['models:deleteCustom']('manual', p.id)
  assert.equal(h['models:getAll']().find(m => m.id === 'manual').name, 'manual')
  h['models:setAlias'](p.id, '__proto__', 'safe')
  assert.equal(Object.prototype.safe, undefined)
})

test('coalesces concurrent refreshes, keeps good cache on failure and discards late results after edits and deletion', async () => {
  let resolve, reject, calls = 0
  const { handlers: h, data } = ipcFixture(() => new Promise((ok, fail) => { resolve = ok; reject = fail; calls++ }))
  const refresh = () => h['providers:fetchModels'](p.id)
  const first = refresh(), same = refresh()
  resolve([{ id: 'saved' }])
  assert.equal((await first).ok, true)
  assert.equal((await same).ok, true)
  assert.equal(calls, 1)
  const failed = refresh()
  reject(new Error('offline'))
  assert.equal((await failed).ok, false)
  const pending = refresh()
  h['providers:save']({ ...p, modelsEndpoint: '/other' })
  resolve([{ id: 'stale' }])
  assert.equal((await pending).ok, false)
  assert.deepEqual(ids(data.cachedModels), ['same', 'saved'])
  const late = refresh()
  h['providers:delete'](p.id)
  resolve([{ id: 'removed' }])
  assert.equal((await late).ok, false)
  assert.deepEqual(ids(data.cachedModels), ['same'])
})

test('proxy metadata never inherits a vendor tariff and keeps explicitly entered prices and limits', async () => {
  const inferred = { displayName: 'Canonical model', hasPricing: true, inputPricePerM: 123, outputPricePerM: 456, contextWindow: 8192 }
  const { handlers: h, data } = ipcFixture(async () => [{ id: 'real-id' }], { getCatalogModel: () => inferred })
  const fetched = await h['providers:fetchModels'](p.id)
  assert.equal(fetched.models[0].contextWindow, 8192)
  assert.equal(fetched.models[0].inputPrice, undefined)
  data.cachedModels.push({ id: 'legacy', providerId: p.id, contextWindow: 8192, capabilities: [], inputPrice: 1.23, outputPrice: 4.56 })
  assert.equal(h['models:getAll']().find(m => m.id === 'legacy').inputPrice, undefined)
  h['models:saveCustom']({ id: 'real-id', providerId: p.id, name: 'Budget', contextWindow: 4096, capabilities: [], inputPrice: 0.02, outputPrice: 0.05 })
  const saved = h['models:getAll']().find(m => m.id === 'real-id')
  assert.equal(saved.inputPrice, 0.02)
  assert.equal(saved.outputPrice, 0.05)
  assert.equal(saved.contextWindow, 4096)
})

const chatBody = { model: 'real-id', messages: [{ role: 'user', content: 'hello' }], stream: true, stream_options: { include_usage: true } }

test('custom chat JSON survives real SDK serialization for stream, non-stream and negotiated fallback, not catalog requests', async () => {
  const extra = { top_p: 0.8, temperature: 0, vendor: { tags: ['Русский', '🧪'], flag: false, value: null } }
  const provider = { ...p, chatBody: JSON.stringify(extra), modelsEndpoint: '/v1/models', modelsCatalog: { method: 'POST', body: '{"catalog":true}' } }
  const requests = []
  const transport = customChatFetch(provider, async (_, init) => {
    const body = JSON.parse(init.body)
    const size = new Headers(init.headers).get('content-length')
    if (size) assert.equal(Number(size), Buffer.byteLength(init.body))
    requests.push(body)
    if (body.stream_options) return Response.json({ error: 'unsupported stream_options' }, { status: 422 })
    return Response.json(reply)
  }, new Set())
  const client = new OpenAI({ baseURL: route.sdkBaseUrl(provider), apiKey: 'fixture', fetch: transport, maxRetries: 0 })
  const messages = [{ role: 'user', content: '{"stream":true,"model":"not-the-model"}' }]
  const params = { ...chatBody, temperature: 0.7, messages }
  for await (const packet of await client.chat.completions.create(params)) assert.equal(packet.choices[0].delta.content, 'Answer')
  await client.chat.completions.create({ model: params.model, messages, stream: false })
  assert.deepEqual(requests[0], { ...params, ...extra })
  const retryBody = { ...requests[0] }
  delete retryBody.stream_options
  assert.deepEqual(requests[1], retryBody, 'retry should omit stream_options')
  assert.deepEqual(requests[2], { model: params.model, messages, stream: false, ...extra })
  assert.equal(route.modelRequest(provider).body, provider.modelsCatalog.body)
  assert.equal(params.temperature, 0.7)
})

test('provider IPC validates extra JSON and capability before writes; invalid bodies never reach transport', async () => {
  const { handlers, data } = ipcFixture(async () => [])
  const original = structuredClone(data.providers)
  const invalid = ['null', '[]', '1', '{', '{"n":1e999}', '{"x":{"__proto__":{}}}', '{"x":"' + 'я'.repeat(17000) + '"}',
    ...['model', 'messages', 'input', 'tools', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'tool_choice',
      'reasoning_effort', 'response_format', 'n', 'api_key', 'Authorization'].map(key => JSON.stringify({ [key]: 'fixture-secret' }))]
  for (const chatBody of invalid) {
    const invalidProvider = { ...p, chatBody }
    const safe = error => /JSON/.test(error.message) && !error.message.includes('fixture-secret')
    assert.throws(() => handlers['providers:save'](invalidProvider), safe)
    await assert.rejects(async () => customChatFetch(invalidProvider, () => assert.fail('transport called'), new Set())(
      'https://proxy.example/v1/chat/completions', { body: JSON.stringify({ model: 'm', stream: false }) }), safe)
  }
  assert.throws(() => handlers['providers:save']({ ...p, jsonCapability: 'always' }), /JSON/)
  assert.deepEqual(data.providers, original)
  handlers['providers:save']({ ...p, chatBody: '{"top_p":0.5}', jsonCapability: 'schema' })
  assert.equal(data.providers[0].jsonCapability, 'schema')
  assert.deepEqual(JSON.parse(data.providers[0].chatBody), { top_p: 0.5 })
})
const reply = { choices: [{ message: { content: 'Answer', reasoning: 'Reason' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } }
test('real SDK sends the API ID to a custom POST route, rotates the configured header and consumes JSON once', async () => {
  const provider = { ...p, baseUrl: 'https://proxy.example/v1/chat/completions', chatEndpoint: 'POST /v1/generate',
    chatAuth: 'x-api-key', apiKeys: ['bad', 'good'] }
  const seen = []
  const failover = new KeyFailover(async (url, init) => {
    const headers = new Headers(init.headers)
    assert.equal(url.href, 'https://proxy.example/v1/generate')
    assert.equal(init.redirect, 'error')
    assert.equal(headers.has('authorization'), false)
    assert.equal(JSON.parse(init.body).model, 'real-id')
    seen.push(headers.get('x-api-key'))
    return seen.length === 1 ? new Response('', { status: 401 }) : Response.json(reply)
  })
  const client = new OpenAI({ baseURL: route.sdkBaseUrl(provider), apiKey: 'bad', fetch: failover.forProvider(provider, 'bad'), maxRetries: 0 })
  const packets = []
  for await (const packet of await client.chat.completions.create(chatBody)) packets.push(packet)
  assert.deepEqual(seen, ['bad', 'good'])
  assert.equal(packets.length, 1)
  assert.equal(packets[0].choices[0].delta.reasoning, 'Reason')
  assert.equal(packets[0].choices[0].delta.content, 'Answer')
  assert.equal(packets[0].usage.completion_tokens, 4)
})

test('only explicit unsupported parameter errors negotiate streaming, then reuse the setting', async () => {
  const requests = []
  const send = customChatFetch({ ...p, chatAuth: 'none' }, async (url, init) => {
    assert.equal(url.pathname, '/v1/chat/completions')
    assert.equal(new Headers(init.headers).get('authorization'), null)
    const body = JSON.parse(init.body)
    requests.push(body)
    if (body.stream_options) return Response.json({ error: 'unknown field stream_options' }, { status: 422 })
    if (body.stream) return Response.json({ error: 'streaming is not supported' }, { status: 400 })
    return Response.json(reply)
  }, new Set())
  for (let i = 0; i < 2; i++) {
    const response = await send('https://proxy.example/v1/chat/completions', { body: JSON.stringify(chatBody), headers: { authorization: 'Bearer fixture' } })
    assert.match(await response.text(), /data: .*Answer/)
  }
  assert.equal(requests.length, 4)
  assert.deepEqual(requests.map(r => r.stream), [true, true, false, false])
  assert.equal(requests[1].stream_options, undefined)
  assert.throws(() => customChatFetch({ ...p, chatEndpoint: 'https://other.invalid/chat' }, send, new Set()), /Без ключа|сервер/)
})

test('no replay of generic errors, HTML or cancelled generations', async () => {
  let requests = 0
  const send = customChatFetch(p, async () => ++requests === 1
    ? Response.json({ error: 'Bad model' }, { status: 400 })
    : new Response('<html/>', { headers: { 'Content-Type': 'text/html' } }), new Set())
  const target = new URL('https://proxy.example/v1/chat/completions')
  const init = { body: JSON.stringify(chatBody) }
  assert.equal((await send(target, init)).status, 400)
  assert.equal((await send(target, init)).status, 422)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(send(target, { ...init, signal: controller.signal }), /abort/i)
  assert.equal(requests, 2)
})

test('JSON refusal is rendered once and malformed tool calls fail without another generation', async () => {
  let requests = 0
  const send = customChatFetch(p, async () => {
    requests++
    return Response.json({ choices: [{ message: requests === 1 ? { refusal: 'Cannot answer this.' } : { tool_calls: [7] } }] })
  }, new Set())
  const target = new URL('https://proxy.example/v1/chat/completions')
  const response = await send(target, { body: JSON.stringify(chatBody) })
  assert.match(await response.text(), /"content":"Cannot answer this\."/)
  assert.equal((await send(target, { body: JSON.stringify(chatBody) })).status, 422)
  assert.equal(requests, 2)
})

test('stream speed counts text, not packets, starts during thinking, stays isolated, and resets on idle/tool boundaries', () => {
  const { StreamSpeed } = load('src/core/tokens/streamSpeed.ts')
  const a = new StreamSpeed(text => text.length)
  const b = new StreamSpeed(text => text.length)
  assert.equal(a.update('first', 0), undefined)
  assert.equal(a.update('th', 100), undefined)
  assert.equal(b.update('another chat', 150), undefined)
  assert.equal(a.update('ink', 250), 20)
  assert.equal(b.update('abc', 450), 10)
  assert.equal(a.update('reply', 500), 20)
  assert.equal(a.update('first after pause', 3000), undefined)
  assert.equal(a.update('abc', 3300), 10)
  a.reset()
  assert.equal(a.update('after tool', 3400), undefined)
  assert.equal(a.update('x'.repeat(10000), 3700), undefined)
  for (let i = 0; i < 1000; i++) a.update('1234', 4000 + i * 250)
  assert.ok(a.samples.length <= 10)
})
