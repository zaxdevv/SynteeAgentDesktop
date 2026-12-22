/* global require, __dirname */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const helperPath = path.join(root, 'src/renderer/src/components/settings/SettingsPreferences/settingsViewMode.ts')
const pagePath = path.join(root, 'src/renderer/src/pages/Settings/SettingsPage.tsx')
const source = fs.readFileSync(helperPath, 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperModule = { exports: {} }
new Function('exports', 'module', js)(helperModule.exports, helperModule)
const mode = helperModule.exports

test('simple settings mode keeps the mini-agents path discoverable for Persistence', () => {
  const groups = [{
    title: 'AI',
    items: [{ id: 'ai' }, { id: 'assistants' }, { id: 'modelStatus' }],
  }]

  assert.deepEqual(mode.filterSettingsGroupsForMode(groups, 'simple'), [{
    title: 'AI',
    items: [{ id: 'ai' }, { id: 'assistants' }],
  }])
  assert.equal(mode.resolveVisibleSettingsSection('assistants', new Set(['assistants'])), 'assistants')
})

test('settings page exposes the mini-agents entry and renders its existing tab', () => {
  const page = fs.readFileSync(pagePath, 'utf8')
  assert.match(page, /id: 'assistants', label: 'Мини-агенты'/)
  assert.match(page, /visibleSection === 'assistants' && <AssistantsSettingsTab \/>/)
})
