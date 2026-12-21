/* global require, process */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function loadTsModule(relativePath, dependencies = {}) {
  const filename = join(__dirname, '..', relativePath)
  const loaded = new Module(filename, module)
  const nativeRequire = Module.createRequire(filename)
  loaded.require = name => name in dependencies ? dependencies[name] : nativeRequire(name)
  loaded._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, filename)
  return loaded.exports
}

const { McpConnectionScheduler } = loadTsModule('src/core/mcp/mcpConnectionScheduler.ts')
const { McpClient } = loadTsModule('src/core/mcp/McpClient.ts', {
  '../logger': { log() {} },
  '../../shared/mcpTimeout': require('../src/shared/mcpTimeout.ts'),
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fixture(name, overrides = {}) {
  return {
    id: `global:${name}`, name, transport: 'stdio', command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 1000)'], enabled: true,
    scope: { type: 'global' }, source: 'global', ...overrides,
  }
}

test('bounded scheduler lets a fast server pass a slow one and deduplicated callers share a flight', async () => {
  const scheduler = new McpConnectionScheduler(2)
  const slow = deferred()
  let slowStarted = false
  let fastStarted = false
  const slowJob = scheduler.run(async () => { slowStarted = true; await slow.promise; return 'slow' })
  const fastJob = scheduler.run(async () => { fastStarted = true; return 'fast' })
  assert.equal(await fastJob, 'fast')
  assert.equal(slowStarted, true)
  assert.equal(fastStarted, true)
  slow.resolve()
  assert.equal(await slowJob, 'slow')
  assert.equal(scheduler.activeCount, 0)

  const oneSlot = new McpConnectionScheduler(1)
  const blocker = deferred()
  const active = oneSlot.run(() => blocker.promise)
  const abort = new AbortController()
  const queued = oneSlot.run(async () => 'should not run', abort.signal)
  assert.equal(oneSlot.queuedCount, 1)
  abort.abort(new Error('disable'))
  await assert.rejects(queued, /disable/)
  assert.equal(oneSlot.queuedCount, 0)
  blocker.resolve('done')
  assert.equal(await active, 'done')
})

test('client reuses pending connect, closes once on cancellation, then reconnects cleanly', async () => {
  const client = new McpClient(fixture('cancel'))
  const cancel = new AbortController()
  const first = client.connect({ signal: cancel.signal })
  const second = client.connect()
  assert.equal(client.status, 'connecting')
  cancel.abort(new Error('test cancellation'))
  await Promise.all([first, second])
  assert.equal(client.status, 'disconnected')

  const reconnect = new McpClient(fixture('retry', {
    args: ['-e', `
      const input = require('node:readline').createInterface({ input: process.stdin })
      input.on('line', line => {
        const message = JSON.parse(line)
        if (message.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'retry', version: '1' }, capabilities: { tools: {} } } }))
        if (message.method === 'tools/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ready', inputSchema: { type: 'object' } }] } }))
      })
    `],
  }))
  const pending = reconnect.connect()
  const duplicate = reconnect.connect()
  await Promise.all([pending, duplicate])
  assert.equal(reconnect.status, 'connected', reconnect.error)
  assert.equal(reconnect.tools.length, 1)
  assert.equal(reconnect.tools[0].shortName, 'ready')
  await Promise.all([reconnect.disconnect(), reconnect.disconnect()])
  assert.equal(reconnect.status, 'disconnected')
})

test('tools/list_changed refreshes the cached tool catalog without reconnecting', async t => {
  const client = new McpClient(fixture('refresh', {
    args: ['-e', `
      const input = require('node:readline').createInterface({ input: process.stdin })
      let revision = 0
      input.on('line', line => {
        const message = JSON.parse(line)
        if (message.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'refresh', version: '1' }, capabilities: { tools: { listChanged: true } } } }))
        if (message.method === 'tools/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: revision ? 'updated' : 'initial', inputSchema: { type: 'object' } }] } }))
      })
      setTimeout(() => {
        revision = 1
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }))
      }, 50)
      setTimeout(() => {}, 1000)
    `],
  }))
  t.after(() => client.disconnect())
  await client.connect()
  assert.equal(client.tools[0]?.shortName, 'initial')
  await delay(450)
  assert.equal(client.status, 'connected')
  assert.equal(client.tools[0]?.shortName, 'updated')
})

test('a server transport failure invalidates its tool catalog', async t => {
  const client = new McpClient(fixture('catalog', {
    args: ['-e', `
      const input = require('node:readline').createInterface({ input: process.stdin })
      input.on('line', line => {
        const message = JSON.parse(line)
        if (message.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, serverInfo: { name: 'catalog', version: '1' }, capabilities: { tools: {} } } }))
        if (message.method === 'tools/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'present', inputSchema: { type: 'object' } }] } }))
      })
      setTimeout(() => process.exit(0), 180)
    `],
  }))
  t.after(() => client.disconnect())
  await client.connect()
  assert.equal(client.status, 'connected', client.error)
  assert.equal(client.tools.length, 1)
  await delay(300)
  assert.notEqual(client.status, 'connected')
  assert.deepEqual(client.tools, [])
})
