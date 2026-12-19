const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const module = { exports: {} }
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  new Function('require', 'module', 'exports', code)(
    name => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), module, module.exports)
  return module.exports
}

test('worker progress rejects malformed payloads and preserves only finite nonnegative counters', () => {
  const { readWorkerToolProgress: parse } = load('src/main/ipc/workerProgress.ts')
  assert.equal(parse({ toolName: {}, stage: 'read' }), null)
  assert.equal(parse({ toolName: 'read', stage: false }), null)
  const parsed = parse({
    toolName: 'process_attachments', stage: 'scan', filesProcessed: 12, filesTotal: 30,
    sessionId: 'session', detail: 'Reading',
    filesFound: [{ path: 'a.ts', score: 0.9, why: 'related' }, null, { path: {}, score: 1 }, ['a']],
  })
  assert.equal(parsed.filesProcessed, 12)
  assert.equal(parsed.filesTotal, 30)
  assert.deepEqual(parsed.filesFound, [{ path: 'a.ts', score: 0.9, why: 'related' }])
  for (const invalid of [-1, 0.5, '200', Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const row = parse({ toolName: 'scan', stage: 'scan', filesProcessed: invalid, filesTotal: invalid })
    assert.equal(row.filesProcessed, undefined)
    assert.equal(row.filesTotal, undefined)
  }
})

test('project MCP URL installation uses scope.workdir and global installation uses the home directory', () => {
  const handlers = {}
  const instructions = load('src/core/marketplace/installInstructions.ts')
  const { registerMarketplaceIPC } = load('src/main/ipc/marketplace.ipc.ts', {
    electron: { ipcMain: { handle: (name, handler) => { handlers[name] = handler } }, app: {} },
    'electron-store': {},
    '../../core/marketplace/mcpRegistry': {},
    '../../core/marketplace/skillsRegistry': {},
    '../../core/marketplace/installInstructions': instructions,
  })
  registerMarketplaceIPC({})
  const target = handlers['marketplace:buildMcpUrlInstruction']
  const workdir = path.join(os.tmpdir(), 'syntee project')
  const project = target(null, { url: 'https://example.test/mcp', scope: { workdir } })
  assert.ok(project.includes(path.join(workdir, '.mcp.json')))
  assert.ok(!project.includes('{АБСОЛЮТНЫЙ_ПУТЬ_К_MCP_JSON}'))
  const global = target(null, { url: 'https://example.test/mcp', scope: 'global' })
  assert.ok(global.includes(path.join(os.homedir(), '.syntee', 'mcp.json')))
})

test('folder attachment includes real file sizes and bounds listing while large files remain path-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-attachment-boundary-'))
  try {
    fs.writeFileSync(path.join(dir, 'a-large.bin'), '')
    fs.truncateSync(path.join(dir, 'a-large.bin'), 8 * 1024 * 1024)
    for (let i = 0; i < 110; i++) fs.writeFileSync(path.join(dir, 'file-' + String(i).padStart(3, '0') + '.bin'), 'test')
    fs.mkdirSync(path.join(dir, 'node_modules'))
    fs.mkdirSync(path.join(dir, '.hidden'))
    const mentions = { isTextMime: () => false, isImageMime: () => false, mimeFromExt: () => 'application/octet-stream' }
    const { processAttachmentsAndStream } = load('src/main/ipc/chatAttachments.ts', {
      electron: { app: {} }, '../../core/db': { getChatModel: () => null },
      '../../shared/attachmentMarkdown': { stripAttachTokens: text => text },
      '../../shared/planParser': {},
      '../../shared/toolSettings': {},
      '../../shared/mentions': mentions,
      '../../shared/imageFormat': {},
      '../services/imageDownscale': {},
      '../../core/ai/visionSupport': {},
      '../../core/mcp/McpManager': {},
      '../../core/context/attachmentText': {},
      '../../core/projectMap/projectScan': {},
    })
    const store = { get: () => undefined }
    const folder = await processAttachmentsAndStream(store, null, 'chat', 'message', 'Inspect', [
      { id: 'folder', name: 'Folder', kind: 'file', path: dir },
    ])
    assert.match(folder.content, /a-large\.bin \(8192\.0 KB\)/)
    assert.match(folder.content, /file-000\.bin \(0\.0 KB\)/)
    assert.match(folder.content, /ещё 11 записей/)
    assert.doesNotMatch(folder.content, /node_modules|\.hidden/)
    assert.equal(folder.result.totalErrors, 0)
    assert.equal(folder.content.split('\n').filter(line => /^- /.test(line)).length, 100)
    const binary = await processAttachmentsAndStream(store, null, 'chat', 'message', 'Inspect', [
      { id: 'large', name: 'a-large.bin', kind: 'file', path: path.join(dir, 'a-large.bin') },
    ])
    assert.equal(binary.result.files[0].size, 8 * 1024 * 1024)
    assert.equal(binary.result.files[0].status, 'binary_path')
    assert.ok(binary.content.length < 400)
    assert.deepEqual(binary.imageParts, [])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
