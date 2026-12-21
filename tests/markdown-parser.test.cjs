const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const parserPath = path.join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'ui', 'MessageBubble', 'markdownParser.ts')
const parserSource = fs.readFileSync(parserPath, 'utf8')
const parserJs = ts.transpileModule(parserSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const parserModule = { exports: {} }
new Function('module', 'exports', parserJs)(parserModule, parserModule.exports)
const { parseMarkdownResponse, splitFencedMarkdown, splitMarkdownAdmonitions } = parserModule.exports
const keepText = content => ({ segments: [{ type: 'text', content }] })

test('fenced chunks preserve every source character and following Markdown', () => {
  const source = 'Before\n\n```js\nprocess.exit(1)\n```\n\n[link](https://example.invalid)'
  const parts = splitFencedMarkdown(source)
  assert.deepEqual(parts.map(({ type }) => type), ['markdown', 'code', 'markdown'])
  assert.equal(parts.map(({ content }) => content).join(''), source)
  assert.equal(parts[1].content, '```js\nprocess.exit(1)\n```\n')
})

test('an unfinished fenced block stays opaque through the end of the response', () => {
  const source = '~~~python\nprint(1)\n:::warning'
  const parts = splitFencedMarkdown(source)
  assert.deepEqual(parts, [{ type: 'code', content: source, start: 0, end: source.length }])
})

test('splits a titled admonition and keeps surrounding Markdown', () => {
  const segments = splitMarkdownAdmonitions('# Title\n\n:::warning Check this\nBody with **Markdown**\n:::\n\nAfter')
  assert.deepEqual(segments.map(({ type }) => type), ['md', 'admonition', 'md'])
  assert.equal(segments[0].content, '# Title\n')
  assert.deepEqual(segments[1], { type: 'admonition', kind: 'warning', title: 'Check this', content: 'Body with **Markdown**' })
  assert.equal(segments[2].content, '\nAfter')
})

test('does not split admonition-looking text inside backtick or tilde fences', () => {
  const source = '```md\n:::note not a block\n```\n~~~text\n:::danger still code\n~~~\n:::info Real\nBody\n:::'
  const segments = splitMarkdownAdmonitions(source)
  assert.deepEqual(segments.map(({ type }) => type), ['md', 'md', 'admonition'])
  assert.equal(segments[0].content + segments[1].content, '```md\n:::note not a block\n```\n~~~text\n:::danger still code\n~~~\n')
  assert.deepEqual(segments[2], { type: 'admonition', kind: 'info', title: 'Real', content: 'Body' })
})

test('leaves unmatched admonition opener as Markdown', () => {
  assert.deepEqual(splitMarkdownAdmonitions(':::warning\nno closing fence'), [
    { type: 'md', content: ':::warning\nno closing fence' },
  ])
})

test('does not recognize longer fence closers or opposite fence characters', () => {
  const source = '```js\n:::note in code\n~~~~\n:::tip still code\n````\n:::info Outside\nBody\n:::'
  assert.deepEqual(splitMarkdownAdmonitions(source), [
    { type: 'md', content: '```js\n:::note in code\n~~~~\n:::tip still code\n````\n' },
    { type: 'admonition', kind: 'info', title: 'Outside', content: 'Body' },
  ])
})

test('does not send fenced code to the plan parser or turn its tags into cards', () => {
  const source = 'Before\n```md\n<plan title="example">visible code</plan>\n```\nAfter'
  const planParserInputs = []
  const extractPlans = text => {
    planParserInputs.push(text)
    return keepText(text)
  }
  const segments = parseMarkdownResponse(source, true, extractPlans)
  assert.deepEqual(planParserInputs, ['Before\n', 'After'])
  assert.equal(segments.map(({ content }) => content).join(''), source)
  assert.ok(segments.every(({ type }) => type === 'md'))
})

test('normalizes Markdown text without modifying code fence contents', () => {
  const source = 'Before \\(x\\)\n```md\n\\(literal code\\)\n```\nAfter \\(y\\)'
  const normalized = []
  const segments = parseMarkdownResponse(source, false, () => { throw new Error('plan parser should not be called') }, text => {
    normalized.push(text)
    return text.replaceAll('\\(', '$').replaceAll('\\)', '$')
  })
  assert.deepEqual(normalized, ['Before \\(x\\)\n', 'After \\(y\\)'])
  assert.equal(segments.map(({ content }) => content).join(''), 'Before $x$\n```md\n\\(literal code\\)\n```\nAfter $y$')
})

test('keeps code, Markdown links and image destinations intact without acting on them', () => {
  const source = '```js\nprocess.exit(1)\n```\n[link](https://example.invalid/page)\n![preview](https://example.invalid/image.png)'
  const segments = parseMarkdownResponse(source, false, () => { throw new Error('plan parser should not be called') })
  assert.equal(segments.map(({ content }) => content).join(''), source)
  assert.ok(segments.every(({ type }) => type === 'md'))
})
