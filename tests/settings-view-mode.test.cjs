/* global require, __dirname */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const helperPath = path.join(root, 'src/renderer/src/components/settings/SettingsPreferences/settingsViewMode.ts')
const source = fs.readFileSync(helperPath, 'utf8')
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helperModule = { exports: {} }
new Function('exports', 'module', js)(helperModule.exports, helperModule)
const mode = helperModule.exports

const groups = [
  { title: 'Application', items: [{ id: 'general' }, { id: 'profile' }, { id: 'appearance' }] },
  { title: 'AI', items: [{ id: 'ai' }, { id: 'autoReview' }, { id: 'assistants' }, { id: 'security' }, { id: 'modelStatus' }] },
  { title: 'Work', items: [{ id: 'preferences' }, { id: 'context' }, { id: 'tools' }, { id: 'projectMap' }] },
  { title: 'System', items: [{ id: 'voice' }, { id: 'notifications' }, { id: 'integrations' }] },
]

test('simple mode shows common settings, providers, security, voice, notifications and auto-review', () => {
  assert.deepEqual(mode.filterSettingsGroupsForMode(groups, 'simple'), [
    { title: 'Application', items: [{ id: 'general' }, { id: 'profile' }, { id: 'appearance' }] },
    { title: 'AI', items: [{ id: 'ai' }, { id: 'autoReview' }, { id: 'assistants' }, { id: 'security' }] },
    { title: 'Work', items: [{ id: 'preferences' }] },
    { title: 'System', items: [{ id: 'voice' }, { id: 'notifications' }] },
  ])
  assert.equal(mode.resolveVisibleSettingsSection('auto-review', new Set(['autoReview'])), 'autoReview')
  assert.equal(mode.resolveVisibleSettingsSection('autoReview', new Set(['autoReview'])), 'autoReview')
  assert.equal(mode.resolveVisibleSettingsSection('models', new Set(['ai'])), 'ai')
  assert.equal(mode.resolveVisibleSettingsSection('tools', new Set(['ai'])), 'general')
})

test('detailed mode shows all groups, fields and installed plugin sections', () => {
  assert.equal(mode.filterSettingsGroupsForMode(groups, 'detailed'), groups)
  assert.equal(mode.resolveVisibleSettingsSection('plugin:test:settings', new Set(['plugin:test:settings'])), 'plugin:test:settings')
  assert.deepEqual(mode.filterSettingsFieldsForMode([
    { section: 'preferences', id: 'autosaveFiles', detailedOnly: false },
    { section: 'context', id: 'ctx-truncation' },
  ], 'detailed'), [
    { section: 'preferences', id: 'autosaveFiles', detailedOnly: false },
    { section: 'context', id: 'ctx-truncation' },
  ])
})

test('settings mode persists under the stable settings key', async () => {
  const writes = []
  await mode.persistSettingsViewMode('detailed', async (...args) => { writes.push(args) })
  assert.deepEqual(writes, [['settingsViewMode', 'detailed']])
  assert.equal(mode.resolveSettingsViewMode(undefined), 'simple')
  assert.equal(mode.resolveSettingsViewMode('invalid'), 'simple')
})

test('small-window panel width has the same limit as RightPanel', () => {
  assert.equal(mode.getRightPanelWidthMax(800), 400)
  assert.equal(mode.getRightPanelWidthMax(1000), 550)
  assert.equal(mode.getRightPanelWidthMax(3000), 1600)
})

test('settings page exposes mode switch, searchable auto-review, safe resets and narrow-window CSS', () => {
  const page = fs.readFileSync(path.join(root, 'src/renderer/src/pages/Settings/SettingsPage.tsx'), 'utf8')
  const preferences = fs.readFileSync(path.join(root, 'src/renderer/src/components/settings/SettingsPreferences/SettingsPreferences.tsx'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'src/renderer/src/pages/Settings/SettingsPage.css'), 'utf8')
  assert.match(page, /<SettingsModeSwitch mode=\{mode\} onChange=\{setMode\}/)
  assert.match(page, /id: 'auto-review-enabled', label: 'Автопроверка'/)
  assert.match(page, /<AISettingsTab\s*\/>/)
  assert.match(preferences, /Вернуть ширину правой панели/)
  assert.match(preferences, /Сбросить «\$\{label\}/)
  assert.match(css, /@media \(max-width: 540px\)/)
})
