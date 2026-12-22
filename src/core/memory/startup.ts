import { currentChatId } from '../ai/requestUsage'
import { getDB } from '../db/handle'
import { estimateTokens } from '../tokens/usageTracker'
import { contextBudget } from '../../shared/contextUsage'
import { getMemorySettings } from './globalMemorySettings'
import { buildRecallEvidence, hasRecallEvidence } from './recallRelevance'
import { isExplicitMemory, memoryBranch, projectBranch, rowToItem, type MemoryItem } from './store/_shared'

export interface StartupMemoryOptions {
  chatId?: string
  branch?: string
  query?: string
  tokenBudget?: number
  contextWindow?: number
  occupiedTokens?: number
}

export interface WorkingNote {
  projectId?: string
  chatId: string
  branch?: string
  content: string
}

const DEFAULT_BUDGET = 400
const normalized = (text: string) => text.trim().replace(/\s+/g, ' ')
const plainLine = (text: string) => normalized(text.replace(/^\s*[-*]\s+/, ''))

/** Never shorten a rule to its title or a potentially negated prefix. If
 * mandatory text alone exceeds the allowance it consumes all optional space. */
function allowance(options: StartupMemoryOptions): number {
  const max = options.tokenBudget ?? DEFAULT_BUDGET
  const occupied = options.occupiedTokens ?? 0
  if (!Number.isFinite(max) || !Number.isFinite(occupied)) return 0
  const free = options.contextWindow == null ? max : contextBudget(options.contextWindow).inputLimit - Math.max(0, occupied)
  return Math.max(0, Math.floor(Math.min(max, free)))
}

/** Read-only projection of generated sections. Unknown/custom text and
 * explicit rule sections are not generated logs and must survive verbatim. */
export function selectWorkingMemory(note: WorkingNote, projectId: string | undefined, options: StartupMemoryOptions): string {
  if (!options.chatId || note.chatId !== options.chatId || note.projectId !== projectId
    || (note.branch && note.branch !== options.branch)) return ''
  const keep: string[] = []
  const optional: Array<{ heading: string; lines: string[]; rank: number }> = []
  const ranks = ['## Текущая задача', '## Последний результат', '## Архитектурные решения', '## Изменённые файлы', '## Diff журнал', '## File Map']
  const seen = new Set<string>()
  for (const block of note.content.trim().split(/(?=^## )/m)) {
    const [heading, ...lines] = block.trim().split(/\r?\n/)
    const rank = ranks.indexOf(heading)
    if (rank < 0) {
      if (block.trim() && !keep.includes(block.trim())) keep.push(block.trim())
      for (const line of block.split(/\r?\n/)) seen.add(plainLine(line))
      continue
    }
    optional.push({ heading, lines: rank >= 2 ? lines.reverse() : lines, rank })
  }
  const budget = allowance(options)
  let result = keep.join('\n\n')
  for (const { heading, lines, rank } of optional.sort((a, b) => a.rank - b.rank)) {
    let started = false
    for (const line of lines) {
      const text = rank === 5 ? line.replace(/ \[r:\d+ w:\d+\].*$/, '') : line
      const key = plainLine(text)
      if (!key || seen.has(key)) continue
      const next = result + (started ? '\n' : `${result ? '\n\n' : ''}${heading}\n`) + text
      if (estimateTokens(next) > budget) continue
      result = next
      started = true
      seen.add(key)
    }
  }
  return result
}

/** Scope is authoritative; chat_id on a project/global fact records its
 * origin, not ownership. Never carry episodic state across sibling chats. */
export function selectStartupMemory(items: MemoryItem[], projectId: string | undefined, options: StartupMemoryOptions,
  alreadyIncluded = ''): string {
  const evidence = buildRecallEvidence(options.query ?? '')
  const budget = allowance(options)
  const candidates: Array<{ item: MemoryItem; rank: number; required: boolean }> = []
  for (const item of items) {
    const branch = memoryBranch(item.metadata)
    if (branch && (!projectId || branch !== options.branch)) continue
    if (item.scope === 'project' && (!projectId || item.projectId !== projectId)) continue
    if (item.scope === 'chat' && (!options.chatId || item.chatId !== options.chatId)) continue
    if (item.scope === 'global' && item.projectId && item.projectId !== projectId) continue
    const sameChat = !!options.chatId && item.chatId === options.chatId
    if (item.kind === 'conversation' && !sameChat) continue
    const required = isExplicitMemory(item)
    const match = hasRecallEvidence(evidence, `${item.title} ${item.content.slice(0, 1200)}`)
    // Global project anecdotes and old lessons require a concrete query anchor.
    const preference = item.kind === 'user_fact' && ['preferences', 'personal', 'work'].includes(item.category ?? '')
    if (!required && !match && !sameChat && ((item.scope === 'global' && !preference)
      || item.kind === 'agent_outcome')) continue
    const rank = Number(sameChat) * 8 + Number(match) * 6 + Number(!!branch) * 4
      + Number(item.scope !== 'global') * 2 + Number(item.kind === 'convention') + item.importance * item.confidence
    candidates.push({ item, rank, required })
  }
  candidates.sort((a, b) => Number(b.required) - Number(a.required) || b.rank - a.rank
    || b.item.updatedAt - a.item.updatedAt || a.item.id.localeCompare(b.item.id))
  const included = new Set(alreadyIncluded.split(/\r?\n/).map(plainLine).filter(Boolean))
  for (const block of alreadyIncluded.split(/\r?\n\r?\n/)) included.add(normalized(block))
  const seen = new Set<string>()
  const keys = new Set<string>()
  let result = ''
  let count = 0
  for (const { item, required } of candidates) {
    if (!required && count >= 8) break
    const content = item.content.trim() || item.title.trim()
    const key = normalized(content)
    if (!key || seen.has(key) || (!required && (included.has(key) || (item.key && keys.has(item.key))))) continue
    const title = item.title.trim()
    const label = item.scope === 'chat' ? 'Чат' : item.scope === 'project' ? 'Проект' : 'Общее'
    const body = title && !content.startsWith(title) && title.length <= 80 ? `${title}: ${content}` : content
    const next = `${result || '[Память]'}\n- ${label}: ${body}`
    if (!required && (body.length > 600 || estimateTokens(next) > budget)) continue
    result = next
    seen.add(key)
    if (item.key) keys.add(item.key)
    count++
  }
  return result
}

/** The existing prompt builder adds working memory separately. Use the exact
 * chat's notes for relevance and exclusion only; never append a second copy. */
export function buildCuratedSummary(projectId?: string, options: StartupMemoryOptions = {}): string {
  const settings = getMemorySettings()
  if (!settings.enabled) return ''
  const db = getDB()
  const id = options.chatId ?? currentChatId()
  const chat = id ? db.prepare(`SELECT project_id, is_incognito FROM chats WHERE id = ?`).get(id) as
    { project_id: string | null; is_incognito: number } | undefined : undefined
  if (chat?.is_incognito || (chat?.project_id && projectId && chat.project_id !== projectId)) return ''
  if (id && !chat) return ''
  const chatId = chat ? id : undefined
  const project = projectId ?? chat?.project_id ?? undefined
  const branch = options.branch ?? (settings.project && project ? projectBranch(project) : undefined)
  const scopes: string[] = []
  const args: string[] = []
  if (settings.global) scopes.push(`scope = 'global'`)
  if (settings.project && project) { scopes.push(`(scope = 'project' AND project_id = ?)`); args.push(project) }
  if (settings.chat && chatId) { scopes.push(`(scope = 'chat' AND chat_id = ?)`); args.push(chatId) }
  if (!scopes.length) return ''
  const read = (sql: string) => chatId ? (db.prepare(sql).get(chatId) as { content: string } | undefined)?.content ?? '' : ''
  const working = read('SELECT content FROM chat_working_memory WHERE chat_id = ?')
  const query = options.query ?? read(`SELECT substr(content,1,1200) AS content FROM messages
    WHERE chat_id = ? AND role = 'user' AND hidden_from_context = 0 ORDER BY created_at DESC, id DESC LIMIT 1`)
  const route = { ...options, chatId, branch }
  // Legacy chat_working_memory has no Git metadata. Do not guess its
  // branch from file timestamps (ordinary commits also update the reflog).
  const activeWorking = chatId && working
    ? selectWorkingMemory({ content: working, chatId, projectId: project }, project, { ...route, tokenBudget: 160 }) : ''
  const summary = read('SELECT content FROM chat_summaries WHERE chat_id = ?')
  // No embeddings or other BLOBs on the startup path. The explicit tier is
  // independent of the candidate cap, even for low-importance pinned rules.
  const rows = db.prepare(`SELECT id, title, scope, project_id, chat_id, kind, category, key, content,
      source, confidence, importance, pinned, metadata, updated_at FROM memory_items
    WHERE (${scopes.join(' OR ')}) ORDER BY (pinned OR source IN ('user_explicit','user_manual')) DESC,
      (chat_id IS ?) DESC, (scope != 'global') DESC, importance DESC, updated_at DESC, id`).iterate(...args, chatId ?? null)
  const items: MemoryItem[] = []
  let optional = 0
  for (const row of rows) {
    const item = rowToItem(row as Record<string, unknown>)
    if (!isExplicitMemory(item) && ++optional > 96) break
    items.push(item)
  }
  const fixedContext = `${activeWorking ? `## Рабочая память\n${activeWorking}\n\n` : ''}${summary ? `## Сводка чата\n${summary}` : ''}`
  const room = allowance(route)
  const occupied = estimateTokens(fixedContext)
  const selected = selectStartupMemory(items, project, { ...route, tokenBudget: Math.max(0, room - occupied), query: `${query}\n${activeWorking}` }, fixedContext)
  // The prompt builder adds working memory and the chat summary separately.
  // Return only the additional curated items to avoid duplicating both sections.
  return selected
}
