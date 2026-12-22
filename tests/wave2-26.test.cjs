const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')

const dialog = readFileSync('src/renderer/src/components/ui/AgentConfirmDialog/AgentConfirmDialog.tsx', 'utf8')
const card = readFileSync('src/renderer/src/components/ui/AgentPermissionCard/AgentPermissionCard.tsx', 'utf8')
const dialogCss = readFileSync('src/renderer/src/components/ui/AgentConfirmDialog/AgentConfirmDialog.css', 'utf8')
const cardCss = readFileSync('src/renderer/src/components/ui/AgentPermissionCard/AgentPermissionCard.css', 'utf8')

test('permission dialog defaults unknown danger levels to blocked', () => {
  assert.match(dialog, /const level: AgentPermissionLevel = current\?\.dangerLevel === 'safe'/)
  assert.match(dialog, /: 'blocked'/)
  assert.match(dialog, /const requestCanApprove = request\?\.dangerLevel === 'safe' \|\| request\?\.dangerLevel === 'warn' \|\| request\?\.dangerLevel === 'dangerous'/)
  assert.match(dialog, /const finalApproved = approved && requestCanApprove/)
})

test('blocked requests have no approval path in the rendered actions', () => {
  assert.match(dialog, /const canApprove = level !== 'blocked'/)
  assert.match(dialog, /\{canApprove && \(/)
  assert.match(dialog, /level === 'blocked' \? '⚠ Действие заблокировано'/)
  assert.match(dialog, /Это действие нельзя подтвердить из интерфейса/)
})

test('permission details preserve complete tool, argument, and preview text', () => {
  assert.match(dialog, /<div className="agent-confirm-tool" title=\{current\.toolName\}>\{current\.toolName\}<\/div>/)
  assert.ok(!dialog.includes('.slice(0, 120)'), 'tool arguments must not be truncated')
  assert.ok(!dialog.includes('.slice(0, 2000)'), 'diff preview must not be truncated')
  assert.match(card, /<code className="agent-permission-tool-name">\{toolName\}<\/code>/)
  assert.match(card, /<code>\{formatValue\(value\)\}<\/code>/)
  assert.match(card, /<pre><code>\{previewDiff\}<\/code><\/pre>/)
})

test('decision buttons remain usable with long text and visible keyboard focus', () => {
  assert.match(dialogCss, /min-height: 44px/)
  assert.match(dialogCss, /white-space: normal/)
  assert.match(dialogCss, /\.agent-confirm-btn:focus-visible/)
  assert.match(dialogCss, /flex-shrink: 0/)
  assert.match(cardCss, /overflow-wrap: anywhere/)
  assert.match(cardCss, /word-break: break-word/)
})
