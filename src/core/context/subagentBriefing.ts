import { buildRecallEvidence, hasRecallAnchor, hasRecallEvidence } from '../memory/recallRelevance'
import { compactWorkingMemoryForPrompt } from './structuredMemory'

/** Select complete, task-linked notes for the child's first request. */
export function buildSubagentBriefing(task: string, workingMemory: string, summary: string): string {
  const evidence = buildRecallEvidence(task)
  if (!hasRecallAnchor(evidence)) return ''

  const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase()
  const normalizedTask = normalize(task)
  const seen = new Set<string>()
  const notes: string[] = []
  let remaining = 1000
  for (const line of [compactWorkingMemoryForPrompt(workingMemory), summary].join('\n').split(/\r?\n/)) {
    const note = line.trim()
    if (!note || note.startsWith('#') || note.length + 1 > remaining || !hasRecallEvidence(evidence, note)) continue
    const key = normalize(note)
    if (seen.has(key) || normalizedTask.includes(key)) continue
    seen.add(key)
    notes.push(note)
    remaining -= note.length + 1
    if (notes.length === 5) break
  }
  return notes.join('\n')
}
