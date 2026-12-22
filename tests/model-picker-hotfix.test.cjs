const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function loadChoices() {
  const file = 'components/ui/ModelPicker/modelChoices.ts'
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src', file), 'utf8')
  const code = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  const favorites = { modelKey: (providerId, modelId) => JSON.stringify([providerId, modelId]) }
  const gateway = { GATEWAY_PROVIDER_ID: 'syntee-gateway' }
  const filters = {
    matchesCaps: () => true,
    matchesModelRole: () => true,
    matchesPriceFilter: () => true,
  }
  new Function('require', 'module', 'exports', code)(name => {
    if (name === '../../../store/modelFavorites.store') return favorites
    if (name === '../../../store/gatewayModels.store') return gateway
    if (name === '../../../utils/modelFilters') return filters
    throw new Error(`unexpected dependency: ${name}`)
  }, module, module.exports)
  return module.exports
}

const choices = loadChoices()
const provider = (id, type, baseUrl = '') => ({
  id, name: id, type, baseUrl, apiKey: '', enabled: true, isCustom: true,
})
const model = (providerId, id, name, displayAlias) => ({
  providerId, id, name, displayAlias, contextWindow: 8192, capabilities: [],
})
const catalog = (models, providers) => choices.availableCatalog(models, providers, providers.find(p => p.id === 'syntee-gateway') ? [] : null)
const search = (indexed, query, scope = null, recent = [], pins = new Set()) => choices.searchChoices(
  choices.orderChoices(indexed, new Set(), pins), 'model', query, scope,
  { caps: [], price: 'any' }, recent, pins,
)

test('model search matches alias and exact provider identity without merging duplicate IDs', () => {
  const models = [
    model('local-instance', 'shared', 'llama-3', 'Friendly Local'),
    model('remote-api', 'shared', 'remote-model', 'Friendly Remote'),
  ]
  const providers = [provider('local-instance', 'ollama'), provider('remote-api', 'openai')]
  const indexed = choices.indexChoices(catalog(models, providers), new Set())

  assert.deepEqual(search(indexed, 'friendly').map(row => [row.provider.id, row.model.id]), [
    ['local-instance', 'shared'], ['remote-api', 'shared'],
  ])
  assert.deepEqual(search(indexed, 'ollama').map(row => row.provider.id), ['local-instance'])
  assert.deepEqual(search(indexed, 'friendly', 'remote-api').map(row => row.provider.id), ['remote-api'])
})

test('favorites and recent picks are promoted only in the unfiltered default list', () => {
  const providers = [provider('p', 'openai')]
  const indexed = choices.indexChoices(catalog([
    model('p', 'first', 'First'), model('p', 'second', 'Second'), model('p', 'third', 'Third'),
  ], providers), new Set())
  const recent = [{ providerId: 'p', modelId: 'third' }, { providerId: 'p', modelId: 'second' }]
  const pins = new Set([JSON.stringify(['p', 'first'])])

  assert.deepEqual(search(indexed, '', null, recent, pins).map(row => row.model.id), ['first', 'third', 'second'])
  assert.deepEqual(search(indexed, 'third', null, recent, pins).map(row => row.model.id), ['third'])
  assert.deepEqual(search(indexed, '', 'p', recent, pins).map(row => row.model.id), ['first', 'second', 'third'])
})

test('provider categories distinguish hosted Gateway, local inference and API providers', () => {
  const gateway = provider('syntee-gateway', 'syntee-gateway')
  const local = provider('custom-local', 'custom', 'http://127.0.0.1:1234/v1')
  const api = provider('openai', 'openai', 'https://api.openai.com/v1')

  assert.equal(choices.providerCategoryLabel(gateway), 'Syntee Gateway')
  assert.equal(choices.providerCategoryLabel(local), 'Локально')
  assert.equal(choices.providerCategoryLabel(api), 'API')
})

test('current selection requires providerId and modelId as one identity', () => {
  const providers = [provider('first', 'openai'), provider('second', 'anthropic')]
  const indexed = catalog([
    model('first', 'shared', 'First'),
    model('second', 'shared', 'Second'),
  ], providers)

  assert.equal(choices.currentChoice(indexed, 'shared', 'second').model.name, 'Second')
  assert.equal(choices.currentChoice(indexed, 'shared', 'missing').model, undefined)
})
