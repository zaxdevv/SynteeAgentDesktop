/* global require, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- Exercise the real graph store against a disposable SQLite database. */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { test } = require('node:test')
const Database = require('better-sqlite3')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const source = readFileSync(resolve(__dirname, '..', file), 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  new Function('require', 'exports', code)(id => dependencies[id] ?? require(id), exports)
  return exports
}

test('refresh keeps existing graph relationships, pins and weights on repeated runs', () => {
  const db = new Database(':memory:')
  try {
    load('src/core/db/migrations/initialSchema.ts').runInitialSchema(db)
    db.exec(`
      ALTER TABLE memory_items ADD COLUMN title TEXT;
      INSERT INTO projects(id, name, workdir, created_at, last_used) VALUES ('example', 'Example', '/example', 0, 0);
      INSERT INTO memory_items(id, scope, project_id, kind, content, source, title, created_at, updated_at)
      VALUES ('decision', 'project', 'example', 'project_decision', 'Use SQLite for app settings.', 'user_explicit', 'Storage', 0, 0);
    `)
    const handle = { getDB: () => db }
    const graph = load('src/core/memory/graphStore.ts', { '../db/handle': handle })
    const extractor = load('src/core/memory/graphExtractor.ts', { '../db/handle': handle, './graphStore': graph, '../ai/AIClient': {}, '../ai/llmJson': {} })
    const { buildProjectGraph } = load('src/core/memory/graphBuilder.ts', { '../db/handle': handle, './graphStore': graph, './graphExtractor': extractor })
    const node = graph.upsertNode({ projectId: 'example', type: 'file', label: 'settings.ts', sourceKind: 'manual' })
    graph.pinNode(node, true)
    const edge = graph.upsertEdge({ projectId: 'example', fromType: 'decision', fromLabel: 'Storage', toType: 'file', toLabel: 'settings.ts', type: 'implemented_in' })

    const first = buildProjectGraph('example')
    const weights = () => [
      db.prepare('SELECT id, weight, pinned FROM memory_graph_nodes ORDER BY id').all(),
      db.prepare('SELECT id, weight FROM memory_graph_edges ORDER BY id').all(),
    ]
    const before = weights()
    assert.deepEqual(buildProjectGraph('example'), first)
    assert.deepEqual(weights(), before)
    assert.ok(before[0].some(entry => entry.id === node && entry.pinned === 1))
    assert.ok(before[1].some(entry => entry.id === edge))
    assert.equal(first.decisions, 1)
    assert.ok(first.edges >= 2)
  } finally {
    db.close()
  }
})
