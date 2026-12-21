/* global require, __dirname, module */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { setTimeout: delay } = require('node:timers/promises')

function loadManager(dependencies) {
  const filename = join(__dirname, '..', 'src/core/mcp/McpManager.ts')
  const loaded = new Module(filename, module)
  const nativeRequire = Module.createRequire(filename)
  const scheduler = require('../src/core/mcp/mcpConnectionScheduler.ts')
  const dependenciesWithScheduler = {
    ...dependencies,
    './mcpConnectionScheduler': scheduler,
    '../../shared/mcpTimeout': require('../src/shared/mcpTimeout.ts'),
  }
  loaded.require = name => name in dependenciesWithScheduler ? dependenciesWithScheduler[name] : nativeRequire(name)
  loaded._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, filename)
  return loaded.exports.McpManager
}

function makeHarness(configs, behavior = {}) {
  const created = []
  const mcpClient = {
    McpClient: class {
      constructor(config) {
        this.config = config
        this.status = 'disconnected'
        this.error = undefined
        this.tools = []
        this.disconnectCalls = 0
        created.push(this)
      }
      async connect(options) {
        this.status = 'connecting'
        try {
          await behavior.connect?.(this.config, options)
          if (options?.signal.aborted) { this.status = 'disconnected'; return }
          this.status = 'connected'
          this.tools = [{ serverId: this.config.id, serverName: this.config.name, name: `mcp__${this.config.name}__tool`, shortName: 'tool', description: '', inputSchema: { type: 'object' } }]
        } catch (error) {
          this.status = 'error'
          this.error = error.message
        }
      }
      async disconnect() {
        if (this.status === 'disconnected') return
        this.disconnectCalls++
        this.status = 'disconnected'
        this.tools = []
      }
    },
  }
  const configApi = {
    loadAllServers: () => configs,
    getProjectToolStates: () => ({}),
    getGlobalToolStates: () => ({}),
    defaultToolState: () => ({ enabled: true, requireApproval: true }),
    saveGlobalServerToFile() {}, deleteGlobalServerFromFile() {}, saveProjectServerToFile() {},
  }
  const Manager = loadManager({
    'electron-store': class {},
    electron: { BrowserWindow: class {} },
    './McpClient': mcpClient,
    './mcpConfig': configApi,
    '../../shared/constants': { IPC_EVENTS: {} },
    '../logger': { log() {} },
  })
  const values = new Map()
  const store = {
    get: key => values.get(key),
    set: (key, value) => values.set(key, value),
    delete: key => values.delete(key),
  }
  return { manager: new Manager(store), created }
}

const config = name => ({ id: `global:${name}`, name, source: 'global', transport: 'stdio', command: 'fixture', args: [name], enabled: true, scope: { type: 'global' } })
function latch() {
  let resolve
  const promise = new Promise(res => { resolve = res })
  return { promise, resolve }
}

test('manager warms enabled servers with bounded concurrency and shares concurrent connect requests', async () => {
  const slowGate = latch()
  const fastGate = latch()
  let active = 0
  let maxActive = 0
  const { manager, created } = makeHarness([
    config('slow'), config('fast'), config('fast-two'), config('queued-one'), config('queued-two'),
  ], {
    async connect(current) {
      active++
      maxActive = Math.max(maxActive, active)
      if (current.name === 'slow') await slowGate.promise
      if (current.name === 'fast' || current.name === 'fast-two') await fastGate.promise
      active--
    },
  })
  const initial = manager.connect('global:slow')
  await delay(0)
  const duplicate = manager.connect('global:slow')
  manager.warmupGlobalServers()
  await delay(10)
  assert.equal(created.filter(client => client.config.name === 'slow').length, 1)
  assert.equal(manager.getAllServers().find(server => server.name === 'fast').status, 'connecting')
  assert.equal(manager.getAllServers().find(server => server.name === 'fast-two').status, 'connecting')
  assert.ok(maxActive <= 3)
  assert.equal(manager.getAllServers().find(server => server.name === 'queued-one').status, 'disconnected')
  fastGate.resolve()
  slowGate.resolve()
  await Promise.all([initial, duplicate])
  await delay(20)
})

test('disconnect during a handshake cancels it and shutdown is shared and idempotent', async () => {
  const gate = latch()
  const { manager, created } = makeHarness([config('blocked')], {
    async connect(_current, options) {
      await Promise.race([gate.promise, new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))])
    },
  })
  manager.getAllServers()
  const connecting = manager.connect('global:blocked')
  await delay(0)
  await manager.disconnect('global:blocked')
  await connecting
  assert.notEqual(manager.getAllServers().find(server => server.name === 'blocked').status, 'connected')
  assert.equal(created[0].disconnectCalls, 1)
  const first = manager.disconnectAll()
  const second = manager.disconnectAll()
  assert.equal(first, second)
  await Promise.all([first, second])
})

test('disable cancels a queued connection without starting its server', async () => {
  const gate = latch()
  const configs = [config('first'), config('second'), config('third'), config('disabled')]
  const { manager, created } = makeHarness(configs, {
    async connect(current) { if (current.name !== 'disabled') await gate.promise },
  })
  manager.getAllServers()
  const blockers = configs.slice(0, 3).map(item => manager.connect(item.id))
  await delay(0)
  const queued = manager.connect('global:disabled')
  await delay(0)
  manager.setServerEnabled(configs[3], false)
  await queued
  assert.equal(created.some(client => client.config.name === 'disabled'), false)
  gate.resolve()
  await Promise.all(blockers)
})

test('manual reconnect and config reload replace one server without leaving an old client', async () => {
  const configs = [config('reload')]
  const { manager, created } = makeHarness(configs)
  manager.getAllServers()
  await manager.connect('global:reload')
  assert.equal(created.length, 1)
  await manager.reconnect('global:reload')
  assert.equal(created.length, 2)
  assert.equal(created[0].status, 'disconnected')
  assert.equal(created[1].status, 'connected')

  configs[0] = { ...configs[0], args: ['updated'] }
  manager.reloadGlobalServers()
  await delay(10)
  assert.equal(created.length, 3)
  assert.equal(created[1].status, 'disconnected')
  assert.equal(created[2].status, 'connected')

  configs.length = 0
  manager.reloadGlobalServers()
  await delay(0)
  assert.equal(manager.getAllServers().length, 0)
  assert.equal(created[2].status, 'disconnected')
})

test('a failed connection does not block a fast peer, and removed config cannot return connected', async () => {
  const configs = [config('fails'), config('ready')]
  const { manager } = makeHarness(configs, {
    async connect(current) {
      if (current.name === 'fails') throw new Error('simulated failure')
    },
  })
  manager.warmupGlobalServers()
  await delay(10)
  assert.equal(manager.getAllServers().find(server => server.name === 'ready').status, 'connected')
  assert.equal(manager.getAllServers().find(server => server.name === 'fails').status, 'error')
})
