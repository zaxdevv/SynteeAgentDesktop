/* global require, __dirname, AbortSignal */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

// Exercise the real Zustand actions and Electron handlers, with only the edges stubbed.
function load(file, imports, window = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } })
  const exports = {}
  new Function('require', 'exports', 'window', outputText)(id => imports[id] ?? (id.startsWith('.') ? {} : require(id)), exports, window)
  return exports
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('MCP catalog: old pagination cannot replace a new search and double clicks do not duplicate pages', async () => {
  const old = deferred(), latest = deferred()
  let calls = 0
  const marketplace = {
    searchMcp: ({ query, cursor }) => {
      calls++
      if (cursor) return old.promise
      if (query === 'B') return latest.promise
      return Promise.resolve({ servers: [{ id: 'a' }], nextCursor: 'page' })
    }, cancelMcpSearch() {},
  }
  const { useExtensionsStore } = load('src/renderer/src/store/extensions.store.ts', {}, { syntee: { marketplace } })
  const state = useExtensionsStore.getState
  await state().searchMcpCatalog('A')
  const more = state().loadMoreMcpCatalog()
  const duplicate = state().loadMoreMcpCatalog()
  assert.equal(calls, 2)
  state().cancelMcpCatalogSearch()
  const pending = state().searchMcpCatalog('B')
  assert.deepEqual(state().mcpCatalogResults, [])
  latest.resolve({ servers: [{ id: 'b' }] })
  await pending
  old.resolve({ servers: [{ id: 'late' }], nextCursor: 'stale' })
  await Promise.all([more, duplicate])
  assert.deepEqual(state().mcpCatalogResults, [{ id: 'b' }])
  assert.equal(state().mcpCatalogCursor, undefined)
  assert.equal(state().mcpCatalogLoading, false)
})

test('MCP catalog: a previous request completing cannot detach cancellation of the current search', async () => {
  const handlers = {}, requests = []
  const { registerMarketplaceIPC } = load('src/main/ipc/marketplace.ipc.ts', {
    electron: { ipcMain: { handle: (name, fn) => { handlers[name] = fn } } },
    '../../core/marketplace/mcpRegistry': { searchMcpServers: (_q, _limit, _cursor, signal) => {
      const work = deferred()
      requests.push({ signal, ...work })
      return work.promise
    } },
  })
  registerMarketplaceIPC({})
  const first = handlers['marketplace:searchMcp'](null, { query: 'A' })
  const second = handlers['marketplace:searchMcp'](null, { query: 'B' })
  assert.ok(requests[0].signal instanceof AbortSignal)
  assert.equal(requests[0].signal.aborted, true)
  requests[0].resolve({ servers: [] })
  await first
  handlers['marketplace:cancelMcpSearch']()
  assert.equal(requests[1].signal.aborted, true)
  requests[1].resolve({ servers: [] })
  await second
})
