const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(file, deps) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src', file), 'utf8')
  const code = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'window', code)(name => {
    if (Object.hasOwn(deps, name)) return deps[name]
    throw new Error(`unexpected dependency: ${name}`)
  }, module, module.exports, { innerWidth: 310, innerHeight: 440 })
  return module.exports
}

const favorites = load('store/modelFavorites.store.ts', { zustand: require('zustand') })
const filters = load('utils/modelFilters.ts', { './modelFormat': {} })
const gateway = { GATEWAY_PROVIDER_ID: 'syntee-gateway' }
const pickerDeps = {
  '../../../store/modelFavorites.store': favorites,
  '../../../store/gatewayModels.store': gateway,
  '../../../utils/modelFilters': filters,
}
const helpers = load('components/ui/ModelPicker/modelChoices.ts', pickerDeps)
const { availableCatalog, currentChoice, indexChoices, orderChoices, searchChoices, nextIndex, visibleRange, modelFacts } = helpers

const provider = (id, name = id, enabled = true) => ({ id, name, type: 'custom', baseUrl: '', apiKey: '', enabled, isCustom: true })
const model = (providerId, id, name = id, price = 0) => ({
  providerId, id, name, contextWindow: 128000, inputPrice: price, outputPrice: price,
  speed: 'medium', capabilities: ['tools'],
})

function catalog(models, providers, hosted = null) {
  return availableCatalog(models, providers, hosted)
}

test('одинаковый model id различается по providerId и не подменяет выбор', () => {
  const models = [model('one', 'shared', 'Первая'), model('two', 'shared', 'Вторая')]
  const providers = [provider('one', 'Первый'), provider('two', 'Второй')]
  const actual = currentChoice(catalog(models, providers), 'shared', 'two')
  assert.equal(actual.model.name, 'Вторая')
  assert.equal(actual.providerId, 'two')
  assert.equal(currentChoice(catalog(models, providers), 'shared', 'missing').model, undefined)
})

test('закрепленные провайдеры и модели получают стабильную partition-сортировку', () => {
  const providers = [provider('one'), provider('two'), provider('three')]
  const models = [model('one', 'a'), model('two', 'b'), model('three', 'c')]
  const index = indexChoices(catalog(models, providers), new Set())
  const ordered = orderChoices(index, new Set(['three']), new Set([JSON.stringify(['two', 'b'])]))
  assert.deepEqual(ordered.providers.map(x => x.provider.id), ['three', 'one', 'two'])
  assert.deepEqual(ordered.models.map(x => x.key), [JSON.stringify(['two', 'b']), JSON.stringify(['three', 'c']), JSON.stringify(['one', 'a'])])
})

test('закрепление переживает исчезновение провайдера и применяется после его возвращения', () => {
  const providers = [provider('one'), provider('two')]
  const models = [model('one', 'same'), model('two', 'same')]
  const pinned = new Set(['two'])
  const missing = orderChoices(indexChoices(catalog([models[0]], [providers[0]]), new Set()), pinned, new Set())
  assert.deepEqual(missing.providers.map(x => x.provider.id), ['one'])
  const restored = orderChoices(indexChoices(catalog(models, providers), new Set()), pinned, new Set())
  assert.deepEqual(restored.providers.map(x => x.provider.id), ['two', 'one'])
  assert.equal(restored.models[0].model.providerId, 'two')
})

test('поиск учитывает id, имя, источник и фильтр, не ломая порядок избранного', () => {
  const providers = [provider('alpha', 'Альфа'), provider('beta', 'Бета')]
  const models = [model('alpha', 'same', 'Общая', 0), model('beta', 'same', 'Общая', 2)]
  const index = indexChoices(catalog(models, providers), new Set())
  const choices = orderChoices(index, new Set(), new Set([JSON.stringify(['beta', 'same'])]))
  const rows = searchChoices(choices, 'model', 'same', null, { caps: [], price: 'any' }, [], new Set([JSON.stringify(['beta', 'same'])]))
  assert.deepEqual(rows.map(x => x.provider.id), ['beta', 'alpha'])
  assert.equal(searchChoices(choices, 'model', 'альфа', null, { caps: [], price: 'any' }, [], new Set()).length, 1)
  assert.equal(searchChoices(choices, 'model', '', null, { caps: [], price: 'free' }, [], new Set()).length, 1)
})

test('отключенный провайдер исключает его модели, а пустой список не падает', () => {
  const result = availableCatalog([model('off', 'x')], [provider('off', 'Отключен', false)], null)
  assert.equal(result.models.length, 0)
  assert.equal(indexChoices(result, new Set()).sources.length, 0)
})

test('виртуализированный диапазон и характеристики не выдумывают неизвестные значения', () => {
  assert.deepEqual(visibleRange(1000, 68, 6800, 340), { start: 95, end: 110 })
  assert.deepEqual(visibleRange(0, 68, 0, 340), { start: 0, end: 0 })
  assert.deepEqual(modelFacts({ ...model('one', 'x'), inputPrice: undefined, outputPrice: undefined, contextWindow: 0 }), [])
  assert.ok(modelFacts(model('one', 'x')).some(fact => fact.includes('Контекст')))
  assert.deepEqual(modelFacts({ providerId: 'ollama', contextWindow: 0 }), [])
  assert.deepEqual(modelFacts({ inputPrice: 0.0001 }), ['вход $0,0001 за 1 млн токенов'])
  assert.deepEqual(modelFacts({ inputPrice: 0, outputPrice: 0 }), ['Бесплатно'])
  assert.deepEqual(visibleRange(1, 68, 68000, 340), { start: 0, end: 1 })
})

test('клавиатура ограничивается доступным списком', () => {
  assert.equal(nextIndex('ArrowDown', -1, 3, 2), 0)
  assert.equal(nextIndex('ArrowUp', 0, 3, 2), 0)
  assert.equal(nextIndex('End', 0, 3, 2), 2)
  assert.equal(nextIndex('PageDown', 0, 3, 2), 2)
  assert.equal(nextIndex('ArrowDown', 0, 0, 2), undefined)
  assert.equal(nextIndex('ArrowUp', -1, 10000, 5), 9999)
  assert.equal(nextIndex('PageUp', 1, 10000, 5), 0)
  assert.equal(nextIndex('Home', 9999, 10000, 5), 0)
})

test('кеш не воскрешает удалённый Gateway; после восстановления возвращается только точная пара', () => {
  const id = gateway.GATEWAY_PROVIDER_ID
  const providers = [provider('local'), provider(id)]
  const models = [model('local', 'same'), model(id, 'same'), model(id, 'stale')]
  const hosted = [{ id: 'same' }]
  const pins = new Set([favorites.modelKey(id, 'same')])
  for (const data of [catalog(models, [providers[0]], hosted), catalog(models, providers, null)]) {
    assert.deepEqual(data.models, [models[0]])
    assert.equal(currentChoice(data, 'same', id).model, undefined)
    assert.equal(currentChoice(data, 'same', id).providerId, id)
  }
  const restored = catalog(models, providers, hosted)
  const rows = orderChoices(indexChoices(restored, new Set()), new Set(['local']), pins)
  assert.deepEqual(rows.models.map(r => r.model), [models[1], models[0]])
  assert.equal(currentChoice(restored, 'same', id).model, models[1])
})

test('поиск по псевдониму, ё/е, роли и источнику не дублирует недавние и не меняет исходный каталог', () => {
  const alias = { ...model('a:b', 'c'), displayAlias: 'Ёж', inputModalities: ['image'] }
  const other = model('a', 'b:c')
  const providers = [provider('a', 'Сеть'), provider('a:b', 'Локальный')]
  const data = catalog([other, alias, alias], providers)
  const choices = orderChoices(indexChoices(data, new Set()), new Set(), new Set())
  const history = [{ providerId: 'a:b', modelId: 'c' }]
  const search = (query, scope, caps) => searchChoices(choices, 'model', query, scope, { price: 'any', caps }, history, new Set())
  assert.deepEqual(search('', null, []).map(r => r.model), [alias, other])
  assert.deepEqual(search('еж ЛОКАЛЬНЫЙ', null, ['vision']).map(r => r.model), [alias])
  assert.deepEqual(search('', 'a', ['vision']), [])
  assert.deepEqual(indexChoices(data, new Set(), 'vision').bySource.get('a').models, [])
  assert.deepEqual(data.models, [other, alias, alias])
})

test('синтетическая отрисовка меню: узкое окно, длинный список, текущее значение и состояния', () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const Menu = load('components/ui/ModelPicker/ModelMenu.tsx', {
    ...pickerDeps, react: { ...React, useLayoutEffect: React.useEffect }, 'react/jsx-runtime': require('react/jsx-runtime'),
    '../../../store/auth.store': { useAuthStore: fn => fn({ user: null }) },
    '../../../store/gatewayModels.store': { ...gateway, normalizeStatus: () => 'unknown', useGatewayModelsStore: fn => fn({ models: [] }) },
    '../../../utils/modelFormat': { getBrandLogo: () => null, getProviderColor: () => '' },
    '../ModelFilterBar/ModelFilterBar': { CAP_NAMES: { tools: 'Инструменты' } },
    '../AppIcon/AppIcon': { default: () => null }, '../BrandAvatar/BrandAvatar': { default: () => null },
    './modelChoices': helpers,
  }).default
  const data = catalog(Array.from({ length: 10000 }, (_, i) => model('p', `m-${i}`)), [provider('p')])
  const render = overrides => renderToStaticMarkup(React.createElement(Menu, {
    id: 'menu', anchor: { getBoundingClientRect: () => ({ top: 390, bottom: 418, right: 310, width: 96 }) },
    chat: true, filters: { caps: [], price: 'any' }, catalog: data, current: { providerId: 'p', modelId: 'm-2' },
    onChange: () => assert.fail('рендер не должен менять выбор'), reload: () => {}, ...overrides,
  }))
  const html = render({})
  assert.match(html, /width:294px/)
  assert.match(html, /aria-rowcount="10000"/)
  assert.ok((html.match(/role="row"/g) || []).length < 20)
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1)
  assert.match(html, /Закрепить модель: m-2/)
  assert.match(render({ loading: true }), /Загрузка каталога/)
  assert.match(render({ error: true }), /Повторить/)
  assert.match(render({ catalog: catalog([], []), missing: true }), /Текущий выбор недоступен/)
  assert.match(render({ catalog: catalog([], []) }), /Нет доступных моделей/)
})
