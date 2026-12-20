/* global require, __dirname */
// Same TypeScript/SQLite harness as memory-graph-refresh.test.cjs.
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

function loadStore(db) {
  load('src/core/db/migrations/initialSchema.ts').runInitialSchema(db)
  db.exec(`
    ALTER TABLE memory_items ADD COLUMN title TEXT;
    INSERT INTO projects(id, name, workdir, created_at, last_used) VALUES
      ('p1', 'One', '/one', 0, 0), ('p2', 'Two', '/two', 0, 0);
    INSERT INTO chats(id, created_at, updated_at) VALUES ('a', 0, 0), ('b', 0, 0);
  `)
  const dependencies = {
    '../../db/handle': { getDB: () => db },
    '../../context/embeddings': load('src/core/context/embeddings.ts'),
  }
  const shared = load('src/core/memory/store/_shared.ts', dependencies)
  // Real BLOB conversion and cosine, but no model. Replacements by key are
  // orthogonal so a missed key lookup cannot pass via semantic fallback.
  const embedText = async text => {
    if (text === 'short') return new Float32Array([0, 1])
    if (text === 'longer replacement') return new Float32Array([0.96, 0.28])
    return new Float32Array([1, 0])
  }
  return load('src/core/memory/store/items.ts', {
    ...dependencies,
    './_shared': { ...shared, embedText },
    '../globalMemorySettings': {
      getMemorySettings: () => ({ enabled: true, global: true, project: true, chat: true }),
      getGlobalMemoryEnabled: () => true,
    },
  })
}

const contexts = [
  {}, // implicit global, both IDs NULL
  { scope: 'global', chatId: 'a' },
  { projectId: 'p1' }, // implicit project, NULL chat
  { scope: 'project', projectId: 'p2' },
  { scope: 'project', projectId: 'p1', chatId: 'a' },
  { scope: 'chat', projectId: 'p1', chatId: 'a' },
  { scope: 'chat', projectId: 'p1', chatId: 'b' },
  { scope: 'chat', chatId: 'a' }, // NULL project
]

for (const key of ['same-key', undefined]) {
  test(`saveMemoryItem: ${key ? 'key update' : 'semantic merge'} is local to scope, project and chat`, async t => {
    const db = new Database(':memory:')
    t.after(() => db.close())
    const { saveMemoryItem } = loadStore(db)
    const save = (context, content) => saveMemoryItem({ ...context, key, title: 'Fact', kind: 'user_fact', content })
    const ids = new Set()
    for (const context of contexts) {
      const item = await save(context, 'original')
      assert.ok(!ids.has(item.id), `merged across contexts: ${JSON.stringify(context)}`)
      ids.add(item.id)
    }
    const content = key ? 'short' : 'longer replacement'
    for (const context of contexts) {
      const item = await save(context, content)
      assert.ok(ids.delete(item.id), `expected an in-place update: ${JSON.stringify(context)}`)
      assert.equal(item.scope, context.scope ?? (context.projectId ? 'project' : 'global'))
      assert.equal(item.projectId, context.projectId ?? null)
      assert.equal(item.chatId, context.chatId ?? null)
      assert.equal(item.content, content)
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_items').get().n, contexts.length)
  })
}
