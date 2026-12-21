const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/store/modelFavorites.store.ts'), 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText

function loadStore(api, logger = console) {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'window', 'console', code)(name => {
    if (name === 'zustand') return require('zustand')
    throw new Error(`unexpected dependency: ${name}`)
  }, module, module.exports, { syntee: api }, logger)
  return module.exports
}

test('modelKey не смешивает одинаковые id разных провайдеров', () => {
  const { modelKey } = loadStore({})
  assert.notEqual(modelKey('one', 'same'), modelKey('two', 'same'))
  assert.equal(modelKey('one', 'same'), JSON.stringify(['one', 'same']))
})

test('избранное моделей сохраняется после повторной загрузки и открепляется отдельно', async () => {
  let saved
  const legacy = [{ providerId: 'one', modelId: 'same' }, { providerId: 'two', modelId: 'same' }]
  const api = { models: {
    getPinned: async () => legacy,
    togglePin: async () => legacy,
  }, settings: {
    get: async () => saved,
    set: async (_key, value) => { saved = value },
  } }
  const { useModelFavorites } = loadStore(api)
  await useModelFavorites.getState().load()
  assert.equal(useModelFavorites.getState().keys.size, 2)
  await useModelFavorites.getState().toggle({ modelId: 'same', providerId: 'one' })
  assert.deepEqual(saved, [{ providerId: 'two', modelId: 'same' }])
  assert.deepEqual([...useModelFavorites.getState().keys], [JSON.stringify(['two', 'same'])])
})

test('избранное провайдера хранится отдельно от каталога и восстанавливается после исчезновения', async () => {
  let saved = ['gone-provider']
  const api = { models: { getPinned: async () => [], togglePin: async () => [] }, settings: {
    get: async () => saved,
    set: async (_key, value) => { saved = value },
  } }
  const { useProviderFavorites } = loadStore(api)
  await useProviderFavorites.getState().load()
  assert.deepEqual([...useProviderFavorites.getState().keys], ['gone-provider'])
  await useProviderFavorites.getState().toggle('live-provider')
  assert.deepEqual(saved, ['gone-provider', 'live-provider'])
  await useProviderFavorites.getState().toggle('gone-provider')
  assert.deepEqual(saved, ['live-provider'])
})

test('настройки моделей и провайдеров раздельны и переживают новую загрузку хранилища', async () => {
  const saved = Object.create(null)
  const api = {
    models: { getPinned: async () => [] },
    settings: {
      get: async key => saved[key],
      set: async (key, value) => { saved[key] = structuredClone(value) },
    },
  }
  const first = loadStore(api)
  await first.useModelFavorites.getState().load()
  await first.useProviderFavorites.getState().load()
  await Promise.all([
    first.useModelFavorites.getState().toggle({ providerId: 'p1', modelId: 'shared' }),
    first.useProviderFavorites.getState().toggle('p1'),
  ])
  assert.deepEqual(saved.modelPickerPinnedModels, [{ providerId: 'p1', modelId: 'shared' }])
  assert.deepEqual(saved.modelPickerPinnedProviders, ['p1'])
  const restarted = loadStore(api)
  await restarted.useModelFavorites.getState().load()
  await restarted.useProviderFavorites.getState().load()
  assert.deepEqual([...restarted.useModelFavorites.getState().keys], [JSON.stringify(['p1', 'shared'])])
  assert.deepEqual([...restarted.useProviderFavorites.getState().keys], ['p1'])
})

test('последовательная очередь не теряет два быстрых изменения одного списка', async () => {
  const saved = Object.create(null)
  const api = {
    models: { getPinned: async () => [] },
    settings: {
      get: async key => saved[key],
      set: async (key, value) => { await Promise.resolve(); saved[key] = structuredClone(value) },
    },
  }
  const { useProviderFavorites } = loadStore(api)
  await useProviderFavorites.getState().load()
  await Promise.all([
    useProviderFavorites.getState().toggle('p1'),
    useProviderFavorites.getState().toggle('p2'),
  ])
  assert.deepEqual(saved.modelPickerPinnedProviders, ['p1', 'p2'])
})

test('ошибка записи не подменяет подтверждённый список и не мешает другому виду избранного', async () => {
  const logs = []
  let fail = true
  const api = { settings: {
    get: async key => key === 'modelPickerPinnedProviders' ? ['p'] : [],
    set: async key => {
      if (fail && key === 'modelPickerPinnedProviders') throw new Error('test: write failed')
    },
  } }
  const { useProviderFavorites: providers, useModelFavorites: models } = loadStore(api, { error: (...args) => logs.push(args) })
  await providers.getState().toggle('p')
  assert.equal(providers.getState().state, 'error')
  assert.match(providers.getState().error, /сохранить/)
  assert.deepEqual([...providers.getState().keys], ['p'])
  assert.equal(logs.length, 1)
  await models.getState().toggle({ providerId: 'p', modelId: 'm' })
  assert.equal(models.getState().keys.size, 1)
  fail = false
  await providers.getState().load()
  await providers.getState().toggle('p')
  assert.equal(providers.getState().state, 'ready')
  assert.equal(providers.getState().keys.size, 0)
  assert.equal(models.getState().keys.size, 1)
})

test('пустой список после открепления важнее старых пинов; ошибка чтения не ведёт к записи', async () => {
  let writes = 0
  const api = {
    models: { getPinned: async () => [{ providerId: 'p', modelId: 'old' }] },
    settings: { get: async key => key === 'modelPickerPinnedModels' ? [] : 'invalid', set: async () => { writes++ } },
  }
  const { useModelFavorites: models, useProviderFavorites: providers } = loadStore(api, { error: () => {} })
  await models.getState().load()
  assert.equal(models.getState().keys.size, 0)
  await providers.getState().toggle('unread')
  assert.match(providers.getState().error, /загрузить/)
  assert.equal(writes, 0)
})
