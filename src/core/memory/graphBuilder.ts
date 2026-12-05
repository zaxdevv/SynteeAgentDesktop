/**
 * graphBuilder — orchestration: full rebuild + incremental updates.
 *
 * buildProjectGraph синхронизирует проверяемые источники графа.
 * Решения и сводки восстанавливаются без удаления уже известных связей.
 *
 * incrementalUpdateDecision: вызывается после save_memory kind=project_decision.
 *   Heuristic extraction из нового/обновлённого решения.
 *
 * incrementalUpdateConversation: вызывается после compaction.
 *   LLM extraction из нового chat_summary.
 */

import type Store from 'electron-store'
import { getDB } from '../db/handle'
import { upsertNode } from './graphStore'
import {
  extractFromDecisionHeuristic,
  extractFromConversationLLM,
  saveExtractionToGraph,
} from './graphExtractor'
import type { MemoryItem } from './MemoryStore'

// ─── FULL REBUILD ────────────────────────────────────────────────────────────

/**
 * Синхронизация решений, соглашений и сводок с сохранением накопленных связей.
 *
 * @returns статистика: { nodes, edges, decisions, conversations }
 */
export function buildProjectGraph(projectId: string): {
  nodes: number
  edges: number
  decisions: number
  conversations: number
} {
  const db = getDB()
  return db.transaction(() => {
    let decisions = 0
    let conversations = 0

    const rows = db.prepare(
      `SELECT id, kind, title, content FROM memory_items
       WHERE scope = 'project' AND project_id = ? AND kind IN ('project_decision', 'convention')`
    ).all(projectId) as Array<{ id: string; kind: string; title: string | null; content: string }>

    for (const row of rows) {
      extractFromDecisionHeuristic({
        projectId,
        decisionLabel: (row.title || row.content).slice(0, 80),
        content: row.content,
        memoryItemId: row.id,
        preserveWeight: true,
      })
      if (row.kind === 'project_decision') decisions++
    }

    // 3. Sync conversations из chat_summaries (без LLM — просто conversation nodes)
    const summaryRows = db.prepare(
      `SELECT cs.chat_id, cs.content, c.title
       FROM chat_summaries cs
       JOIN chats c ON c.id = cs.chat_id
       WHERE c.project_id = ?`
    ).all(projectId) as Array<{ chat_id: string; content: string; title: string }>

    for (const row of summaryRows) {
      if (row.content.trim().length < 50) continue
      const label = (row.title || `Чат ${row.chat_id.slice(0, 8)}`).slice(0, 80)
      upsertNode({
        projectId,
        type: 'conversation',
        label,
        sourceKind: 'chat_summary',
        sourceId: row.chat_id,
        preserveWeight: true,
        metadata: { title: row.title, summary: row.content.slice(0, 200) },
      })
      conversations++
    }

    const countNodes = db.prepare('SELECT COUNT(*) AS count FROM memory_graph_nodes WHERE project_id = ?')
    const countEdges = db.prepare('SELECT COUNT(*) AS count FROM memory_graph_edges WHERE project_id = ?')
    return {
      nodes: (countNodes.get(projectId) as { count: number }).count,
      edges: (countEdges.get(projectId) as { count: number }).count,
      decisions,
      conversations,
    }
  })()
}

// ─── INCREMENTAL: decision ───────────────────────────────────────────────────

/**
 * Incremental update при save_memory kind=project_decision.
 * Heuristic extraction: концепции и связи.
 * Быстро, без LLM.
 */
export function incrementalUpdateDecision(item: MemoryItem): { nodes: number; edges: number } {
  if (!item.projectId) return { nodes: 0, edges: 0 }
  if (item.kind !== 'project_decision' && item.kind !== 'convention') return { nodes: 0, edges: 0 }

  return extractFromDecisionHeuristic({
    projectId: item.projectId,
    decisionLabel: (item.title || item.content).slice(0, 80),
    content: item.content,
    memoryItemId: item.id,
  })
}

// ─── INCREMENTAL: conversation (LLM) ────────────────────────────────────────

/**
 * Incremental update при compaction (новый chat_summary).
 * LLM extraction концепций и связей из резюме диалога.
 *
 * Cost-control: skip если summary короткий. Использует fast-модель.
 */
export async function incrementalUpdateConversation(
  store: Store,
  params: {
    projectId: string
    chatId: string
    summary: string
    chatTitle?: string
  },
): Promise<{ nodes: number; edges: number; error?: string }> {
  const { extraction, error } = await extractFromConversationLLM(store, {
    projectId: params.projectId,
    chatId: params.chatId,
    summary: params.summary,
  })

  if (error) {
    return { nodes: 0, edges: 0, error }
  }

  const convLabel = (params.chatTitle ?? `Чат ${params.chatId.slice(0, 8)}`).slice(0, 80)
  const result = saveExtractionToGraph(params.projectId, extraction, {
    conversationLabel: convLabel,
    chatId: params.chatId,
  })

  return result
}