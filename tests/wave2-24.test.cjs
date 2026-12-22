const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { create } = require('zustand')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function transpile(file) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

function loadGatewayStore(gateway) {
  const auth = create(() => ({ user: { id: 'account-a' } }))
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'window', 'document', transpile('src/renderer/src/store/gatewayModels.store.ts'))(
    name => {
      if (name === 'zustand') return require('zustand')
      if (name === './auth.store') return { useAuthStore: auth }
      throw new Error(`unexpected dependency: ${name}`)
    },
    module,
    module.exports,
    { syntee: { gateway } },
    { hidden: false },
  )
  return { auth, ...module.exports }
}

function loadFavorites(api) {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'window', 'console', transpile('src/renderer/src/store/modelFavorites.store.ts'))(
    name => {
      if (name === 'zustand') return require('zustand')
      throw new Error(`unexpected dependency: ${name}`)
    },
    module,
    module.exports,
    { syntee: api },
    { error: () => {} },
  )
  return module.exports
}

test('устаревший ответ каталога после logout и нового входа не перезаписывает текущий каталог', async () => {
  const requests = []
  const stores = loadGatewayStore({
    fetchModels: () => {
      const request = deferred()
      requests.push(request)
      return request.promise
    },
    fetchModelStatus: async () => [],
    fetchProviderStatus: async () => [],
  })

  const oldLoad = stores.useGatewayModelsStore.getState().load()
  await Promise.resolve()
  stores.auth.setState({ user: null })
  stores.auth.setState({ user: { id: 'account-a' } })
  const currentLoad = stores.useGatewayModelsStore.getState().load()
  await Promise.resolve()

  assert.equal(requests.length, 2)
  requests[1].resolve({ models: [{ id: 'current', status: 'available' }], error: null })
  await currentLoad
  requests[0].resolve({ models: [{ id: 'stale', status: 'down' }], error: null })
  await oldLoad

  const state = stores.useGatewayModelsStore.getState()
  assert.deepEqual(state.models.map(model => model.id), ['current'])
  assert.deepEqual(state.statusByModel, { current: 'available' })
  assert.equal(state.loading, false)
})

test('более поздний ответ polling статусов побеждает медленный устаревший ответ', async () => {
  const modelRequests = []
  const providerRequests = []
  const stores = loadGatewayStore({
    fetchModels: async () => ({ models: [], error: null }),
    fetchModelStatus: () => {
      const request = deferred()
      modelRequests.push(request)
      return request.promise
    },
    fetchProviderStatus: () => {
      const request = deferred()
      providerRequests.push(request)
      return request.promise
    },
  })

  const oldPoll = stores.useGatewayModelsStore.getState().loadStatus()
  await Promise.resolve()
  const currentPoll = stores.useGatewayModelsStore.getState().loadStatus()
  await Promise.resolve()
  assert.equal(modelRequests.length, 2)

  modelRequests[1].resolve([{ model: 'current', buckets: [] }])
  providerRequests[1].resolve([{ provider_id: 'current', name: 'current' }])
  await currentPoll
  modelRequests[0].resolve([{ model: 'stale', buckets: [] }])
  providerRequests[0].resolve([{ provider_id: 'stale', name: 'stale' }])
  await oldPoll

  const state = stores.useGatewayModelsStore.getState()
  assert.deepEqual(state.modelStatusBuckets.map(row => row.model), ['current'])
  assert.deepEqual(state.providerStatus.map(row => row.provider_id), ['current'])
})

test('ответ polling старого каталога игнорируется после начала новой загрузки каталога', async () => {
  const modelStatus = deferred()
  const providerStatus = deferred()
  const modelCatalog = deferred()
  const stores = loadGatewayStore({
    fetchModels: () => modelCatalog.promise,
    fetchModelStatus: () => modelStatus.promise,
    fetchProviderStatus: () => providerStatus.promise,
  })

  const poll = stores.useGatewayModelsStore.getState().loadStatus()
  await Promise.resolve()
  const catalog = stores.useGatewayModelsStore.getState().load()
  await Promise.resolve()
  modelStatus.resolve([{ model: 'old-catalog', buckets: [] }])
  providerStatus.resolve([{ provider_id: 'old-catalog', name: 'old-catalog' }])
  await poll
  modelCatalog.resolve({ models: [{ id: 'new-catalog' }], error: null })
  await catalog

  const state = stores.useGatewayModelsStore.getState()
  assert.deepEqual(state.models.map(model => model.id), ['new-catalog'])
  assert.deepEqual(state.modelStatusBuckets, [])
  assert.deepEqual(state.providerStatus, [])
})

test('ответы polling после logout не восстанавливают статусы прежнего аккаунта', async () => {
  const modelStatus = deferred()
  const providerStatus = deferred()
  const stores = loadGatewayStore({
    fetchModels: async () => ({ models: [], error: null }),
    fetchModelStatus: () => modelStatus.promise,
    fetchProviderStatus: () => providerStatus.promise,
  })

  const poll = stores.useGatewayModelsStore.getState().loadStatus()
  await Promise.resolve()
  stores.auth.setState({ user: null })
  modelStatus.resolve([{ model: 'old-account', buckets: [] }])
  providerStatus.resolve([{ provider_id: 'old-account', name: 'old-account' }])
  await poll

  const state = stores.useGatewayModelsStore.getState()
  assert.deepEqual(state.modelStatusBuckets, [])
  assert.deepEqual(state.providerStatus, [])
})

test('быстрые toggles перечитывают подтверждённое хранилище после неопределённой ошибки записи и сохраняют точную пару', async () => {
  let saved = []
  let reads = 0
  let writes = 0
  const { useModelFavorites } = loadFavorites({
    models: { getPinned: async () => [] },
    settings: {
      get: async () => {
        reads++
        return structuredClone(saved)
      },
      set: async (_key, value) => {
        writes++
        saved = structuredClone(value)
        if (writes === 1) throw new Error('write result unknown')
      },
    },
  })

  await Promise.all([
    useModelFavorites.getState().toggle({ providerId: 'provider:/one', modelId: 'shared:id' }),
    useModelFavorites.getState().toggle({ providerId: 'provider:/two', modelId: 'shared:id' }),
  ])

  const state = useModelFavorites.getState()
  assert.equal(reads, 2, 'second queued toggle must re-read after a failed write')
  assert.equal(writes, 2)
  assert.deepEqual(state.keys, new Set([
    JSON.stringify(['provider:/one', 'shared:id']),
    JSON.stringify(['provider:/two', 'shared:id']),
  ]))
  assert.deepEqual(saved, [
    { providerId: 'provider:/one', modelId: 'shared:id' },
    { providerId: 'provider:/two', modelId: 'shared:id' },
  ])
  assert.equal(state.state, 'ready')
})
