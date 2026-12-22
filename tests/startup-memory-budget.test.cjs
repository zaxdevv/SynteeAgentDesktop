/* global require, __dirname, TextEncoder, setTimeout, clearTimeout */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const Database = require('better-sqlite3')

function load(file, deps = {}) {
  const module = { exports: {} }
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  vm.runInNewContext(code, { module, exports: module.exports, TextEncoder, setTimeout, clearTimeout,
    require: id => id in deps ? deps[id] : require(id) })
  return module.exports
}

const contextUsage = load('src/shared/contextUsage.ts')
const usage = load('src/core/tokens/usageTracker.ts', {
  './modelCatalog': { getExactCatalogModel: () => null }, './gatewayModelsCache': { getGatewayModelsCache: () => [], GATEWAY_PROVIDER_ID: 'gateway' }, '../../shared/data/builtinModels': [],
  '../../shared/imageFormat': { IMAGE_TOKEN_COST: 1000 }, './ModelPricing': {},
  '../../shared/contextUsage': contextUsage,
})
const db = new Database(':memory:')
db.exec(`
  CREATE TABLE projects(id TEXT PRIMARY KEY, workdir TEXT NOT NULL);
  CREATE TABLE chats(id TEXT PRIMARY KEY, project_id TEXT, is_incognito INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE chat_working_memory(chat_id TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE chat_summaries(chat_id TEXT PRIMARY KEY, content TEXT NOT NULL);
  CREATE TABLE messages(id TEXT PRIMARY KEY, chat_id TEXT, role TEXT, content TEXT, hidden_from_context INTEGER NOT NULL DEFAULT 0, created_at INTEGER);
  CREATE TABLE memory_items(
    id TEXT PRIMARY KEY, title TEXT, scope TEXT, project_id TEXT, chat_id TEXT, kind TEXT,
    category TEXT, key TEXT, content TEXT, source TEXT, confidence REAL, importance REAL,
    access_count INTEGER DEFAULT 0, last_accessed_at INTEGER, pinned INTEGER DEFAULT 0,
    embedding BLOB, metadata TEXT, created_at INTEGER, updated_at INTEGER
  );
  INSERT INTO projects VALUES ('project-a', '/not-a-git-repository'), ('project-b', '/not-a-git-repository');
  INSERT INTO chats VALUES ('chat-a', 'project-a', 0), ('chat-b', 'project-a', 0), ('private', 'project-a', 1);
`)
const shared = load('src/core/memory/store/_shared.ts', {
  '../../db/handle': { getDB: () => db },
  '../../context/embeddings': { getEmbedder: async () => ({}), bufferToEmbedding: () => new Float32Array(), setActiveProjectId: () => {}, updateTfidfIdf: () => {} },
  '../chatSearch': {},
})
const startup = load('src/core/memory/startup.ts', {
  '../ai/requestUsage': { currentChatId: () => undefined },
  '../db/handle': { getDB: () => db },
  '../tokens/usageTracker': usage,
  '../../shared/contextUsage': contextUsage,
  './globalMemorySettings': { getMemorySettings: () => ({ enabled: true, global: true, project: true, chat: true }) },
  './recallRelevance': load('src/core/memory/recallRelevance.ts'),
  './store/_shared': shared,
})

const item = (id, fields = {}) => ({ id, title: fields.title ?? id, scope: fields.scope ?? 'global',
  projectId: fields.projectId ?? null, chatId: fields.chatId ?? null, kind: fields.kind ?? 'user_fact',
  category: fields.category ?? 'facts', key: fields.key ?? null, content: fields.content ?? id,
  source: fields.source ?? 'auto_extract', confidence: fields.confidence ?? 1,
  importance: fields.importance ?? 0.5, pinned: fields.pinned ?? false,
  metadata: fields.metadata ?? null, updatedAt: fields.updatedAt ?? 1 })

test('startup retrieval is project, branch, and exact-chat scoped; explicit rules outrank recall noise', () => {
  const candidates = [
    item('explicit rule', { pinned: true, content: 'Do not overwrite user rules in this project.' }),
    item('relevant project', { scope: 'project', projectId: 'project-a', content: 'Keep contextCounter and ContextRing calculations consistent.' }),
    item('other project', { scope: 'project', projectId: 'project-b', content: 'Keep contextCounter and ContextRing calculations consistent.' }),
    item('sibling chat', { scope: 'chat', projectId: 'project-a', chatId: 'chat-b', content: 'Keep contextCounter and ContextRing calculations consistent.' }),
    item('other branch', { scope: 'project', projectId: 'project-a', metadata: { branch: 'release' }, content: 'Keep contextCounter and ContextRing calculations consistent.' }),
    item('irrelevant global', { content: 'Unrelated old project outcome, with lots of decorative details '.repeat(7) }),
  ]
  const result = startup.selectStartupMemory(candidates, 'project-a', {
    chatId: 'chat-a', branch: 'feature/context', query: 'Fix contextCounter and ContextRing', tokenBudget: 100,
  })
  assert.match(result, /Do not overwrite user rules/)
  assert.match(result, /relevant project/)
  assert.doesNotMatch(result, /other project|sibling chat|Unrelated old/)
  assert.doesNotMatch(result, /Keep contextCounter.*Keep contextCounter/)
})

test('working-note projection preserves custom rules, deduplicates lines, and bounds generated logs', () => {
  const content = [
    'Pinned instruction: Keep user rules intact. Do not remove this rule.',
    '## Текущая задача', '- Fix the context counter accurately.', '- Fix the context counter accurately.',
    '## Последний результат', '- Updated the counter and context accounting.',
    '## Архитектурные решения', '- Preserve explicit rules and user settings.',
    '## Изменённые файлы', ...Array.from({ length: 30 }, (_, i) => '- `src/file-' + i + '.ts`'),
    '## Diff журнал', ...Array.from({ length: 30 }, (_, i) => '- `src/file-' + i + '.ts`: Updated the context counter with a long and repeated summary.'),
    '## File Map', ...Array.from({ length: 30 }, (_, i) => '- `src/file-' + i + '.ts` [r:99 w:99] — detailed snippet omitted'),
  ].join('\n')
  const result = startup.selectWorkingMemory({ chatId: 'chat-a', projectId: 'project-a', content }, 'project-a', {
    chatId: 'chat-a', branch: 'feature/context', tokenBudget: 190,
  })
  assert.match(result, /Pinned instruction: Keep user rules intact/)
  assert.match(result, /Текущая задача/)
  assert.match(result, /Архитектурные решения/)
  assert.equal((result.match(/Fix the context counter accurately/g) ?? []).length, 1)
  assert.ok(usage.estimateTokens(result) <= 190, `working memory was ${usage.estimateTokens(result)} tokens`)
  assert.equal(startup.selectWorkingMemory({ chatId: 'chat-b', projectId: 'project-a', content }, 'project-a', {
    chatId: 'chat-a', branch: 'feature/context', tokenBudget: 190,
  }), '')
})

test('startup summary stays bounded and smaller than the old fixed top-eight project dump', () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    id: `fact-${i}`, title: `Fact ${i}`, scope: 'global', projectId: null, chatId: null,
    kind: 'user_fact', category: i === 0 ? 'preferences' : 'facts', key: `fact-${i}`,
    content: i === 0 ? 'Prefer concise Russian answers.' : `Unrelated archived event ${i}. ${'legacy implementation details '.repeat(14)}`,
    source: 'auto_extract', confidence: 0.6, importance: 0.5, pinned: 0,
    metadata: null, updated_at: 100 - i,
  }))
  const statement = db.prepare(`INSERT INTO memory_items
    (id,title,scope,project_id,chat_id,kind,category,key,content,source,confidence,importance,pinned,metadata,updated_at)
    VALUES (@id,@title,@scope,@projectId,@chatId,@kind,@category,@key,@content,@source,@confidence,@importance,@pinned,@metadata,@updated_at)`)
  for (const row of rows) statement.run(row)
  const optimized = startup.buildCuratedSummary('project-a', { chatId: 'chat-a', branch: 'feature/context', query: 'Please keep context token usage accurate', tokenBudget: 120 })
  const oldAllFacts = ['[Память о пользователе]', 'Факты: ' + rows.slice(0, 8).map(row => row.title).join('; '),
    '[Детали проектов]', ...rows.slice(0, 8).map(row => '- ' + row.content)].join('\n')
  const after = usage.estimateTokens(optimized)
  const before = usage.estimateTokens(oldAllFacts)
  assert.match(optimized, /Prefer concise Russian answers/)
  assert.ok(after <= 120, `startup memory exceeded budget: ${after}`)
  assert.ok(after < before, `fixed fixture should shrink: ${before} → ${after}`)
})

test('curated summary returns only additional memory, not working memory or chat summary', t => {
  const suffix = `${Date.now()}-${Math.random()}`
  const working = `startup-only working note ${suffix}`
  const summary = `startup-only saved summary ${suffix}`
  const itemId = `curated-only-${suffix}`
  db.prepare('INSERT OR REPLACE INTO chat_working_memory(chat_id, content, updated_at) VALUES (?, ?, ?)')
    .run('chat-a', working, Date.now())
  db.prepare('INSERT OR REPLACE INTO chat_summaries(chat_id, content) VALUES (?, ?)').run('chat-a', summary)
  db.prepare(`INSERT INTO memory_items
    (id,title,scope,project_id,chat_id,kind,category,key,content,source,confidence,importance,pinned,metadata,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(itemId, 'Curated explicit rule', 'global', null, null, 'convention', null,
      itemId, 'Keep the startup prompt memory concise.', 'user_explicit', 1, 1, 1, null, Date.now())
  t.after(() => {
    db.prepare('DELETE FROM chat_working_memory WHERE chat_id = ?').run('chat-a')
    db.prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run('chat-a')
    db.prepare('DELETE FROM memory_items WHERE id = ?').run(itemId)
  })

  const result = startup.buildCuratedSummary('project-a', { chatId: 'chat-a', query: 'startup prompt memory', tokenBudget: 400 })
  assert.match(result, /Keep the startup prompt memory concise/)
  assert.doesNotMatch(result, /startup-only working note|startup-only saved summary/)
})

test('explicit instructions are neither overwritten by key nor swallowed by semantic dedup', async () => {
  const embed = async text => new Float32Array([1, text.length / (text.length + 1)])
  const operations = load('src/core/memory/store/items.ts', {
    uuid: { v4: () => `new-${Math.random()}` },
    '../../db/handle': { getDB: () => db },
    '../globalMemorySettings': { getMemorySettings: () => ({ enabled: true, global: true, project: true, chat: true }), getGlobalMemoryEnabled: () => true },
    '../../context/embeddings': { embeddingToBuffer: value => Buffer.from(value.buffer),
      bufferToEmbedding: value => new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4),
      cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1] },
    './_shared': { ...shared, embedText: embed, embeddingToBuffer: value => Buffer.from(value.buffer),
      bufferToEmbedding: value => new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4),
      cosineSimilarity: (a, b) => a[0] * b[0] + a[1] * b[1], invalidateIdfCache: () => {}, SEMANTIC_MERGE_THRESHOLD: 0.92 },
  })
  const saved = await operations.saveMemoryItem({ title: 'Rule', content: 'Do not modify the user source file.', kind: 'convention',
    scope: 'project', projectId: 'project-a', key: 'source-rule', source: 'user_explicit' })
  const count = db.prepare(`SELECT COUNT(*) n FROM memory_items WHERE project_id='project-a' AND key='source-rule'`).get().n
  // Same key from automatic extraction must not replace a pinned instruction.
  const result = await operations.saveMemoryItem({ title: 'Different', content: 'Modify the source file instead.', kind: 'convention',
    scope: 'project', projectId: 'project-a', key: 'source-rule', source: 'auto_extract' })
  assert.equal(result.id, saved.id)
  assert.equal(result.content, 'Do not modify the user source file.')
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM memory_items WHERE project_id='project-a' AND key='source-rule'`).get().n, count)
})

test('tiny, default, and large windows preserve input plus response budget', () => {
  for (const window of [256, 32_000, 128_000, 1_048_576]) {
    const budget = contextUsage.contextBudget(window)
    assert.equal(budget.inputLimit + budget.reserved, window)
    assert.ok(budget.inputLimit > 0)
    assert.ok(usage.getHardLimitTokens(window) <= budget.inputLimit)
    assert.equal(usage.getHardLimitTargetTokens(window), Math.floor(budget.inputLimit * 0.8))
  }
  assert.ok(contextUsage.estimateDraftTokens('a'.repeat(10_000_000)) < 3_000_000)
  assert.ok(contextUsage.estimateDraftTokens('日本語🙂'.repeat(100)) > contextUsage.estimateDraftTokens('ascii text '.repeat(100)))
})
