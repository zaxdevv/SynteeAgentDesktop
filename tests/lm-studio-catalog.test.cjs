/* global require, __dirname, Response */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise catalog discovery with mocked local HTTP. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', output)(name => dependencies[name], module, module.exports)
  return module.exports
}

const { createLmStudioCatalog } = load('src/main/services/lmStudioCatalog.ts', {
  '../../shared/localInference': load('src/shared/localInference.ts'),
  '../../shared/roundRobin': load('src/shared/roundRobin.ts'),
})

const nativeCatalog = { models: [{ key: 'local/test', type: 'llm', display_name: 'Local test', max_context_length: 128000 }] }
const visibleCatalog = { data: [{ id: 'local/test' }, { id: 'local/test' }] }

function harness(initial, request) {
  const map = new Map(Object.entries(initial))
  const writes = []
  let notifications = 0
  const catalog = createLmStudioCatalog({
    get: (key, fallback) => map.get(key) ?? fallback,
    set: (key, value) => { map.set(key, value); writes.push(key) },
  }, () => { notifications++ }, request)
  return { map, writes, catalog, notifications: () => notifications }
}

test('discovers and assigns a sole model once, sharing probes and leaving unchanged cache untouched', async () => {
  const calls = []
  const { map, writes, catalog, notifications } = harness({}, async (url, init) => {
    calls.push(url.href)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(init.redirect, 'error')
    return Response.json(url.pathname === '/api/v1/models' ? nativeCatalog : visibleCatalog)
  })
  const first = catalog.refresh()
  assert.equal(first, catalog.refresh())
  assert.equal((await first).count, 1)
  assert.equal(map.get('providers')[0].id, 'lm-studio')
  assert.equal(map.get('cachedModels')[0].contextWindow, 128000)
  assert.deepEqual(map.get('modelAssignments'), [{ role: 'local-subagent', modelId: 'local/test', providerId: 'lm-studio' }])
  assert.equal(calls.length, 2)
  const before = writes.length
  await catalog.refresh()
  assert.equal(writes.length, before)
  assert.equal(notifications(), 1)
})

test('does not register an unrelated compatible endpoint or revive a deleted connection', async () => {
  const { map, catalog } = harness({}, async (url) => url.pathname === '/api/v1/models'
    ? new Response(null, { status: 404 }) : Response.json(visibleCatalog))
  assert.equal((await catalog.refresh()).ok, false)
  assert.equal(map.has('providers'), false)

  let finish
  const racing = harness({}, async (url) => {
    if (url.pathname === '/api/v1/models') return new Promise(resolve => { finish = resolve })
    return Response.json(visibleCatalog)
  })
  const pending = racing.catalog.refresh()
  racing.catalog.configure(false)
  finish(Response.json(nativeCatalog))
  assert.equal((await pending).ok, false)
  assert.equal(racing.map.has('providers'), false)
  assert.equal((await racing.catalog.refresh()).ok, false)
})

test('uses saved auth on a custom loopback address and preserves edits when offline', async () => {
  let online = true
  const provider = { id: 'lm-studio', name: 'Local', type: 'lm-studio', baseUrl: 'http://localhost:9000/v1', enabled: true, apiKey: 'fixture' }
  const { map, catalog } = harness({
    providers: [provider],
    modelAssignments: [{ role: 'local-subagent', providerId: 'other', modelId: 'chosen' }],
  }, async (url, init) => {
    assert.equal(url.port, '9000')
    assert.equal(init.headers.Authorization, 'Bearer fixture')
    if (!online) throw new Error('test connection loss')
    return Response.json(url.pathname === '/api/v1/models' ? nativeCatalog : visibleCatalog)
  })
  assert.equal((await catalog.refresh()).ok, true)
  online = false
  assert.equal((await catalog.refresh()).ok, false)
  assert.equal(catalog.isConnected(), false)
  assert.equal(map.get('providers')[0], provider)
  assert.equal(map.get('cachedModels').length, 1)
  assert.equal(map.get('modelAssignments')[0].modelId, 'chosen')
})
