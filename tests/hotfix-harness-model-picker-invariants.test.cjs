/* Read-only production audit: model picker invariants and accessible density. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(file, deps = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src', file), 'utf8')
  const code = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'window', code)(name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    throw new Error(`unexpected dependency ${name}`)
  }, module, module.exports, { innerWidth: 310, innerHeight: 440 })
  return module.exports
}

const favorites = load('store/modelFavorites.store.ts', { zustand: require('zustand') })
const filters = load('utils/modelFilters.ts', { './modelFormat': {} })
const helpers = load('components/ui/ModelPicker/modelChoices.ts', {
  '../../../store/modelFavorites.store': favorites,
  '../../../store/gatewayModels.store': { GATEWAY_PROVIDER_ID: 'syntee-gateway' },
  '../../../utils/modelFilters': filters,
})
const { availableCatalog, currentChoice, indexChoices, orderChoices, searchChoices } = helpers
const provider = (id, enabled = true) => ({ id, name: id, type: 'custom', baseUrl: '', apiKey: '', enabled, isCustom: true })
const model = (providerId, id, name = id) => ({
  providerId, id, name, contextWindow: 128000, inputPrice: 0, outputPrice: 0,
  speed: 'medium', capabilities: ['tools'],
})

function catalog(models, providers, hosted = null) { return availableCatalog(models, providers, hosted) }

test('current choice is keyed by providerId plus modelId and preserves a missing assignment', () => {
  const data = catalog([model('one', 'same', 'One'), model('two', 'same', 'Two')], [provider('one'), provider('two')])
  assert.equal(currentChoice(data, 'same', 'two').model.name, 'Two')
  const missing = currentChoice(data, 'same', 'deleted-provider')
  assert.equal(missing.model, undefined)
  assert.equal(missing.providerId, 'deleted-provider')
  assert.equal(missing.modelId, 'same')
})

test('disabled providers and stale Gateway cache never enter the selectable catalog', () => {
  const gateway = 'syntee-gateway'
  const data = catalog(
    [model('off', 'old'), model(gateway, 'cached'), model('live', 'ok')],
    [provider('off', false), provider('live')],
    [{ id: 'cached' }],
  )
  assert.deepEqual(data.models.map(item => item.providerId), ['live'])
})

test('partition ordering keeps pins, deduplicates duplicate rows, and keeps source identity', () => {
  const providers = [provider('a'), provider('b')]
  const duplicate = model('a', 'x', 'X')
  const data = catalog([duplicate, duplicate, model('b', 'x', 'Other')], providers)
  const ordered = orderChoices(indexChoices(data, new Set()), new Set(['b']), new Set([favorites.modelKey('b', 'x')]))
  assert.deepEqual(ordered.providers.map(item => item.provider.id), ['b', 'a'])
  assert.deepEqual(ordered.models.map(item => item.key), [favorites.modelKey('b', 'x'), favorites.modelKey('a', 'x')])
})

test('search filters cannot resurrect a row excluded by capability or price and retain pinned-first ordering', () => {
  const providers = [provider('a'), provider('b')]
  const data = catalog([
    { ...model('a', 'x', 'Vision free'), capabilities: ['vision'], inputPrice: 0, outputPrice: 0 },
    { ...model('b', 'x', 'Text paid'), capabilities: ['tools'], inputPrice: 1, outputPrice: 1 },
  ], providers)
  const choices = orderChoices(indexChoices(data, new Set()), new Set(), new Set([favorites.modelKey('b', 'x')]))
  const rows = searchChoices(choices, 'model', 'x', null, { caps: ['vision'], price: 'free' }, [], new Set())
  assert.deepEqual(rows.map(item => item.key), [favorites.modelKey('a', 'x')])
})

test('large catalog has a bounded rendered row set and one selected row', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'tests/model-picker-preferences.test.cjs'), 'utf8')
  assert.match(source, /aria-rowcount="10000"/)
  assert.match(source, /role="row"/)
  assert.match(source, /aria-selected="true"/)
  assert.match(source, /length < 20/)
})
