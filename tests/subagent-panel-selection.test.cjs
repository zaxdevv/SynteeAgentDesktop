/* global require, __dirname */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const vm = require('node:vm')

function loadMessageBubbleHelpers() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/ui/MessageBubble/MessageBubble.tsx'), 'utf8')
  const match = source.match(/export function buildAgentPanelOpenDetail[\s\S]*?\n}\r?\n/)
  assert.ok(match, 'stable run open helper must remain in MessageBubble.tsx')
  const output = ts.transpileModule(match[0].replace('export function', 'function'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const context = { module: { exports: {} }, exports: {}, require }
  vm.runInNewContext(`${output}\nmodule.exports = { buildAgentPanelOpenDetail }`, context)
  return context.module.exports.buildAgentPanelOpenDetail
}

test('card opening is addressed by stable run id and chat id, not task text', () => {
  const buildDetail = loadMessageBubbleHelpers()
  assert.deepEqual(buildDetail('run-a', 'chat-1'), { agentId: 'run-a', chatId: 'chat-1' })
  assert.deepEqual(buildDetail('run-b', 'chat-1'), { agentId: 'run-b', chatId: 'chat-1' })
  assert.notDeepEqual(buildDetail('run-a', 'chat-1'), buildDetail('run-b', 'chat-1'))
  assert.equal(buildDetail('', 'chat-1'), null)
  assert.deepEqual(buildDetail('run-a'), { agentId: 'run-a', chatId: null })
})

test('panel source filters selected runs by current chat and ignores thinking in detail actions', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/ui/AgentPanel/AgentPanel.tsx'), 'utf8')
  assert.match(source, /a\.chatId === currentChatId/)
  assert.match(source, /detail\.chatId && detail\.chatId !== currentChatId/)
  assert.match(source, /step\.type !== 'thought'/)
  assert.match(source, /agent-run-detail__actions/)
  assert.match(source, /sanitizeVisibleText\(agent\.result\)/)
})
