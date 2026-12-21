const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', code)(name => dependencies[name] ?? require(name), module, module.exports)
  return module.exports
}

const state = load('src/main/services/synteeGatewayProviderState.ts')
const gatewayId = 'syntee-gateway'
const baseUrl = 'https://gateway.example/v1'

function temporaryStore() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-gateway-')), 'store.json')
  let data = {}
  const persist = () => fs.writeFileSync(file, JSON.stringify(data), 'utf8')
  return {
    file,
    get(key, defaultValue) { return Object.hasOwn(data, key) ? data[key] : defaultValue },
    set(key, value) { data[key] = value; persist() },
    restart() { data = JSON.parse(fs.readFileSync(file, 'utf8')) },
  }
}

test('Syntee Gateway removal is explicit and survives provider IPC re-registration', () => {
  const store = temporaryStore()
  state.ensureSynteeGatewayProvider(store, gatewayId, baseUrl)
  assert.equal(store.get('providers', []).length, 1)
  state.removeSynteeGatewayProvider(store, gatewayId)
  store.restart()
  state.ensureSynteeGatewayProvider(store, gatewayId, baseUrl)
  assert.equal(state.isSynteeGatewayRemoved(store), true)
  assert.deepEqual(store.get('providers', []), [])
})

test('gateway restoration preserves other providers and leaves assignments untouched', () => {
  const store = temporaryStore()
  const other = { id: 'other', name: 'Другой', enabled: true }
  store.set('providers', [other])
  store.set('modelAssignments', [{ role: 'main', providerId: 'other', modelId: 'model' }])
  state.restoreSynteeGatewayProvider(store, gatewayId, baseUrl)
  store.restart()
  state.ensureSynteeGatewayProvider(store, gatewayId, baseUrl)
  assert.equal(state.isSynteeGatewayRemoved(store), false)
  assert.deepEqual(store.get('providers', []).map(p => p.id), ['other', gatewayId])
  assert.deepEqual(store.get('modelAssignments', []), [{ role: 'main', providerId: 'other', modelId: 'model' }])
})

test('provider UI exposes confirmation, removal and user-triggered restoration', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/settings/AISettingsTab/AISettingsTab.tsx'), 'utf8')
  assert.match(ui, /window\.confirm\(message\)/)
  assert.match(ui, /Удалить Syntee Gateway из списка провайдеров\?/)
  assert.match(ui, /window\.syntee\.providers\.restoreGateway\(\)/)
  assert.match(ui, /Восстановить/)
})
