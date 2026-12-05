/* global require, __dirname, Response, Headers, AbortController */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise the installed OpenAI SDK against synthetic provider replies. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { OpenAI } = require('openai')

function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', output)(name => dependencies[name], module, module.exports)
  return module.exports
}

const rotation = load('src/shared/roundRobin.ts')
const { KeyFailover } = load('src/core/ai/keyFailover.ts', { '../../shared/roundRobin': rotation })
const provider = { id: 'dahl-fixture', baseUrl: 'https://provider.example/v1', apiKeys: ['key-a', ' key-a ', 'key-b'] }
const request = { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] }
const reply = { choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] }

test('OpenAI SDK retries an exhausted key on the next distinct key and remembers the rejection', async () => {
  const seen = []
  const failover = new KeyFailover(async (url, init) => {
    assert.equal(String(url), provider.baseUrl + '/chat/completions')
    assert.equal(JSON.parse(init.body).messages[0].content, 'hello')
    const key = new Headers(init.headers).get('authorization')
    seen.push(key)
    return key === 'Bearer key-a'
      ? Response.json({ error: { message: 'Token exhausted' } }, { status: 403 })
      : Response.json(reply)
  })
  const client = new OpenAI({ apiKey: 'key-a', baseURL: provider.baseUrl, fetch: failover.forProvider(provider, 'key-a'), maxRetries: 0 })
  assert.equal((await client.chat.completions.create(request)).choices[0].message.content, 'ok')
  await client.chat.completions.create(request)
  assert.deepEqual(seen, ['Bearer key-a', 'Bearer key-b', 'Bearer key-b'])
})

test('streaming request handles an exhausted-key error in a 200 JSON envelope and consumes the next SSE once', async () => {
  let calls = 0
  const failover = new KeyFailover(async () => ++calls === 1
    ? Response.json({ error: { code: 'insufficient_quota' } })
    : new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
  const client = new OpenAI({ apiKey: 'key-a', baseURL: provider.baseUrl, fetch: failover.forProvider(provider, 'key-a'), maxRetries: 0 })
  const stream = await client.chat.completions.create({ ...request, stream: true })
  let text = ''
  for await (const chunk of stream) text += chunk.choices[0].delta.content
  assert.equal(text, 'ok')
  assert.equal(calls, 2)
})

test('all rejected keys are tried once and ordinary model errors stay on the current key', async () => {
  let status = 400
  let calls = 0
  const failover = new KeyFailover(async () => {
    calls++
    return Response.json({ error: { message: 'Context token limit exceeded' } }, { status })
  })
  const send = failover.forProvider(provider, 'key-a')
  assert.equal((await send(provider.baseUrl)).status, 400)
  assert.equal(calls, 1)
  status = 429
  assert.equal((await send(provider.baseUrl)).status, 429)
  assert.equal(calls, 3)
  const control = new AbortController()
  control.abort()
  await assert.rejects(send(provider.baseUrl, { signal: control.signal }), { name: 'AbortError' })
  assert.equal(calls, 3)
})

test('a racing worker cannot replace newly saved keys or reinsert a deleted provider', () => {
  const current = [{ ...provider, rrIndex: 0, apiKeys: ['key-a', 'key-b', 'key-c'] }]
  const stale = [{ ...provider, rrIndex: 1 }, { id: 'deleted' }]
  assert.equal(rotation.mergeProviderRotation(current, stale), current)
  const fresh = [{ ...current[0], rrIndex: 2, name: 'stale name' }]
  assert.deepEqual(rotation.mergeProviderRotation(current, fresh), [{ ...current[0], rrIndex: 2 }])
})
