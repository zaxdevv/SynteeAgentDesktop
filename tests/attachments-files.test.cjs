/* global require, __dirname, Buffer, TextEncoder, TextDecoder */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

// Only these project sources are compiled. All attachment bytes stay in memory as data.
function load(file, deps = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  const exports = {}
  vm.runInNewContext(code, { exports, TextEncoder, TextDecoder, Buffer,
    require: id => {
      assert.ok(Object.hasOwn(deps, id), `Unexpected dependency: ${id}`)
      return deps[id]
    },
  }, { filename: file })
  return exports
}

const usage = load('src/core/tokens/usageTracker.ts', {
  'js-tiktoken': require('js-tiktoken'), './modelCatalog': {}, './gatewayModelsCache': {},
  '../../shared/data/builtinModels': {}, '../../shared/imageFormat': {}, '../../shared/contextUsage': {},
})
const preview = load('src/core/context/attachmentText.ts', { '../tokens/usageTracker': usage })
const mentions = load('src/shared/mentions.ts')
const MiB = 1024 * 1024

async function send(files, { vision = false, contextWindow } = {}) {
  const reads = []
  const closed = []
  const byName = new Map(files.map(f => [f.name, { ...f, data: Buffer.from(f.data ?? '') }]))
  const stat = name => {
    const f = byName.get(name)
    return { size: f.size ?? f.data.length, isDirectory: () => false, isFile: () => !f.special }
  }
  const disk = {
    stat,
    open(name, flags) {
      assert.equal(flags, 'r')
      reads.push(name)
      const f = byName.get(name)
      return {
        stat: () => ({ ...stat(name), size: f.openSize ?? stat(name).size }),
        read(buffer, offset, length, position) {
          if (f.fail) throw new Error('Ошибка чтения')
          const bytesRead = f.data.copy(buffer, offset, position, position + Math.min(length, f.chunk ?? length))
          return { bytesRead }
        },
        close: () => closed.push(name),
      }
    },
    readFile(name, encoding) { reads.push(name); return byName.get(name).data.toString(encoding) },
  }
  const { processAttachmentsAndStream } = load('src/main/ipc/chatAttachments.ts', {
    path, 'fs/promises': disk, fs: { statSync: stat, existsSync: () => true, readFileSync: name => disk.readFile(name) },
    electron: { app: { getPath: () => 'mock' } }, '../../core/db': { getChatModel: () => null },
    '../../shared/attachmentMarkdown': {}, '../../shared/planParser': {},
    '../../shared/toolSettings': { getToolSettings: () => ({}), isToolDisabled: () => false },
    '../../shared/mentions': mentions, '../../shared/imageFormat': { ImageRequestBudget: class {} },
    '../services/imageDownscale': { normalizeImageForVision: () => ({ ok: false, error: 'Не изображение' }) },
    '../../core/ai/visionSupport': { modelSupportsVisionByHeuristic: () => vision },
    '../../core/mcp/McpManager': {}, '../../core/context/attachmentText': preview, '../../core/projectMap/projectScan': {},
  })
  const store = { get: () => [{ role: 'main', modelId: 'test', providerId: 'test' }] }
  const attachments = files.map(({ name, mime, kind = 'file' }) => ({ name, path: name, kind, mime, size: 1 }))
  const out = await processAttachmentsAndStream(store, null, 'chat', 'msg', 'test', attachments, contextWindow)
  return { ...out, files: out.result.files, reads, closed }
}

test('attachments: missing/generic MIME uses the file extension, parameters and case are normalized', async () => {
  const out = await send([
    { name: 'note.MD', data: 'первая' },
    { name: 'output.log', mime: 'application/octet-stream', data: 'вторая' },
    { name: 'data', mime: ' Application/JSON ; charset=UTF-8', data: '{"ok":true}' },
    { name: 'track.MP3', mime: 'application/octet-stream' },
  ])
  assert.ok(out.files.slice(0, 3).every(f => f.status === 'text_inlined'))
  assert.match(out.content, /первая[\s\S]*вторая[\s\S]*\{"ok":true\}/)
  assert.equal(out.files[3].kind, 'audio')
  assert.ok(!out.reads.includes('track.MP3'))
})

test('attachments: BOM, UTF-16 byte order, Windows-1251 and no-BOM detection preserve text', async () => {
  const text = 'Привет 🌍\r\n  строка'
  const le = Buffer.from('\uFEFF' + text, 'utf16le')
  const noBomLe = Buffer.from('plain ASCII text\r\nwith lines', 'utf16le')
  const noBomBe = Buffer.from('another UTF text', 'utf16le').swap16()
  const out = await send([
    { name: 'utf8.txt', mime: 'text/plain', data: '\uFEFF' + text },
    { name: 'le.txt', mime: 'text/plain', data: le, chunk: 3 },
    { name: 'be.txt', mime: 'text/plain; charset=utf-8', data: Buffer.from(le).swap16() },
    { name: 'cp.txt', mime: 'text/plain; charset="windows-1251"', data: [207, 240, 232, 226, 229, 242] },
    { name: 'nobom-le.txt', mime: 'text/plain', data: noBomLe },
    { name: 'nobom-be.txt', mime: 'text/plain', data: noBomBe },
    { name: 'legacy.txt', mime: 'text/plain', data: [207, 240, 232, 226, 229, 242] },
  ])
  assert.equal(out.content.split(text).length - 1, 3)
  assert.equal(out.content.split('Привет').length - 1, 5)
  assert.match(out.content, /plain ASCII text\r\nwith lines/)
  assert.match(out.content, /another UTF text/)
  assert.doesNotMatch(out.content, /[\uFEFF\uFFFD]/)
  assert.match(out.files[1].detail, /UTF-16LE/i)
  assert.match(out.files[2].detail, /UTF-16BE/i)
  assert.match(out.files[3].detail, /windows-1251/i)
  assert.match(out.files[4].detail, /UTF-16LE/i)
  assert.match(out.files[5].detail, /UTF-16BE/i)
  assert.match(out.files[6].detail, /windows-1251/i)
})

test('attachments: binary data, unsupported or malformed encodings never become text', async () => {
  const files = [Buffer.from('payload\0rest'), Buffer.from('%PDF-1.7\npayload'),
    [0xc3, 0x28], [0xff, 0xfe, 65], [0xff, 0xfe, 0, 0, 65, 0, 0, 0]]
    .map((data, i) => ({ name: `bad${i}.txt`, mime: 'text/plain', data }))
  files.push({ name: 'charset.txt', mime: 'text/plain; charset=unsupported-123', data: 'payload' })
  const out = await send(files)
  assert.ok(out.files.every(f => f.status === 'binary_path' && /двоич|бинар|кодиров|формат/i.test(f.detail)))
  assert.doesNotMatch(out.content, /payload|\uFFFD/)
})

test('attachments: enforce on-disk byte limits before reading and skip non-regular files', async () => {
  const out = await send([
    { name: 'big.txt', mime: 'text/plain', size: 5 * MiB + 1 },
    { name: 'big.png', kind: 'image', size: 25 * MiB + 1 },
    { name: 'pipe.txt', mime: 'text/plain', special: true },
  ])
  assert.deepEqual(out.reads, [])
  assert.equal(out.files[0].status, 'binary_path')
  assert.equal(out.files[0].size, 5 * MiB + 1)
  assert.match(out.files[0].detail, /5 М/)
  assert.match(out.files[1].detail, /25 М/)
  assert.equal(out.files[2].status, 'error')
})

test('attachments: exactly 5 MiB can be previewed, truncation and budget exhaustion are explicit', async () => {
  const out = await send([
    { name: 'big.txt', mime: 'text/plain', data: 'row 123\n'.repeat(5 * MiB / 8) },
    { name: 'next.txt', mime: 'text/plain', data: 'not-read' },
  ], { contextWindow: 3200 })
  assert.deepEqual(out.reads, ['big.txt'])
  assert.equal(out.files[0].status, 'text_inlined')
  assert.match(out.files[0].detail, /обрезан/i)
  assert.match(out.content, /обрезан.*read_file/i)
  assert.equal(out.files[1].status, 'binary_path')
  assert.match(out.files[1].detail, /лимит/i)
  assert.doesNotMatch(out.content, /not-read/)
})

test('attachments: changed size, short reads and I/O failures cannot pass for a complete file', async () => {
  const out = await send([
    { name: 'grew.txt', mime: 'text/plain', data: 'partial', openSize: 6 * MiB },
    { name: 'short.txt', mime: 'text/plain', data: 'partial', size: 10 },
    { name: 'failed.png', kind: 'image', fail: true },
  ])
  assert.equal(out.result.totalErrors, 3)
  assert.equal(out.result.hasErrors, true)
  assert.deepEqual(out.closed, out.reads)
  assert.doesNotMatch(out.content, /partial/)
})

test('attachments: image failures in mixed batches belong to the actual image', async () => {
  const out = await send([
    { name: 'first.txt', mime: 'text/plain', data: 'ok' },
    { name: 'broken.png', kind: 'image', data: 'not an image' },
  ], { vision: true })
  assert.equal(out.files[0].status, 'text_inlined')
  assert.equal(out.files[1].status, 'error')
  assert.equal(out.result.totalImages, 0)
  assert.equal(out.imageParts.length, 0)
})

test('attachments: preview includes its marker in the budget and preserves the real Unicode tail', async () => {
  const text = 'НАЧАЛО\n' + '🙂漢字📎'.repeat(500) + '\nКОНЕЦ'
  for (const budget of [0, 1, 8, 32, 192, 257, 512]) {
    const part = await preview.previewAttachmentText(text, budget)
    assert.equal(part.truncated, true)
    assert.ok(part.tokens <= budget, `budget: ${budget}, reported: ${part.tokens}`)
    assert.equal(part.tokens, usage.estimateTokens(part.text))
    assert.equal(Buffer.from(part.text).toString(), part.text)
    if (budget >= 192) {
      assert.ok(part.text.startsWith('НАЧАЛО\n') && part.text.endsWith('\nКОНЕЦ'))
      assert.match(part.text, /обрезан.*middle omitted.*read_file/i)
    }
  }
  const small = '  без изменений\r\n'
  assert.equal((await preview.previewAttachmentText(small, 100)).text, small)
})
