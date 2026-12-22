/* Read-only production audit: provenance, density, accessibility, and lifecycle contracts. */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const cssFiles = fs.readdirSync(path.join(root, 'src/renderer/src'), { recursive: true })
  .filter(file => String(file).endsWith('.css'))
  .map(file => read(path.join('src/renderer/src', String(file))))
const productionCss = cssFiles.join('\n')
const search = read('src/core/memory/store/search.ts')
const chatRecall = read('src/main/ipc/chatSendEngine.ts')
const agentRecall = read('src/main/managers/AgentManager.ts')
const modelMenu = read('src/renderer/src/components/ui/ModelPicker/ModelMenu.tsx')
const agentManager = agentRecall
const delegated = read('src/main/services/delegatedChats.ts')
const attachments = read('src/main/ipc/chatSendEngine.ts')

function variableUses(css, variable) {
  return (css.match(new RegExp(`var\\(${variable.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}(?:,|\\))`, 'g')) || []).length
}

test('memory hybrid dedup keeps provenance identity instead of content-only identity', () => {
  assert.match(search, /sourceId\s*\??:/)
  assert.match(search, /const dedupKey\s*=\s*[^\n]*(source|sourceId)/,
    'cross-source dedup must not collapse distinct records by normalized content alone')
})

test('recall serializers expose stable sourceId for memory provenance', () => {
  assert.match(chatRecall, /sourceId\s*:/, 'chat send recall serializer must preserve sourceId')
  assert.match(agentRecall, /sourceId\s*:/, 'agent recall serializer must preserve sourceId')
})

test('all declared density variables are consumed by production styles', () => {
  const declarations = [...productionCss.matchAll(/(--density-[\w-]+)\s*:/g)].map(match => match[1])
  assert.ok(declarations.length >= 5)
  for (const variable of declarations) {
    assert.ok(variableUses(productionCss, variable) > 0, `${variable} is declared but not consumed`)
  }
})

test('model picker exposes a named grid and keeps the active descendant within the virtualized range', () => {
  assert.match(modelMenu, /role="combobox"[^>]*aria-controls=\{gridId\}/)
  assert.match(modelMenu, /id=\{gridId\}[^>]*role="grid"[^>]*aria-label=\{label\}/)
  assert.match(modelMenu, /aria-activedescendant=\{!blocked && active >= start && active < end/)
})

test('AgentManager rejects duplicate IDs before replacing a live record', () => {
  assert.match(agentManager, /if\s*\(this\.agents\.has\(opts\.id\)\)/,
    'spawn must reject duplicate IDs before this.agents.set')
})

test('global agent cancellation includes pending lifecycle entries', () => {
  const cancelBlock = agentManager.match(/cancelRunningInChat\([\s\S]*?\n\s*\}/)?.[0] ?? ''
  assert.match(cancelBlock, /pending/, 'pending agents must be cancelled with running agents')
})

test('delegated shutdown aborts active work and prevents late completion writes', () => {
  const shutdown = delegated.match(/export function shutdownDelegatedChats[\s\S]*?\n\}/)?.[0] ?? ''
  assert.match(shutdown, /abort|stop|cancel/, 'shutdown must actively stop or abort active jobs')
})

test('attachment processing has an explicit success-path watchdog cleanup contract', () => {
  const race = attachments.slice(attachments.indexOf('const ATTACHMENT_TIMEOUT_MS'), attachments.indexOf('effectiveContent = processed.content'))
  assert.match(race, /setTimeout/, 'attachment processing must have a watchdog')
  assert.match(race, /clearTimeout/, 'watchdog must be cleared when processing resolves')
})
