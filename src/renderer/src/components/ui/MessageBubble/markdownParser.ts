export type MarkdownSegment = {
  type: 'md' | 'admonition' | 'plan'
  content: string
  kind?: string
  title?: string
  summary?: string
  partial?: boolean
}

export type FencedMarkdownPart = { type: 'markdown' | 'code'; content: string; start: number; end: number }
type ExtractedPlanSegment = { type: 'text'; content: string } | { type: 'plan'; content: string; title?: string; summary?: string; partial?: boolean }
type PlanExtractor = (raw: string) => { segments: ExtractedPlanSegment[] }

const ADMONITION_START = /^ {0,3}:::(note|tip|warning|danger|info)(?:\s+(.+?))?\s*$/i
const ADMONITION_END = /^ {0,3}:::\s*$/
const FENCE_START = /^ {0,3}(`{3,}|~{3,})(.*)$/

function fenceOpening(line: string): { marker: '`' | '~'; length: number } | null {
  const match = FENCE_START.exec(line)
  if (!match) return null
  const marker = match[1][0] as '`' | '~'
  if (marker === '`' && match[2].includes('`')) return null
  return { marker, length: match[1].length }
}

function fenceClosing(line: string, fence: { marker: '`' | '~'; length: number }): boolean {
  const marker = fence.marker === '`' ? '`' : '~'
  const normalizedLine = line.endsWith('\r') ? line.slice(0, -1) : line
  return new RegExp(`^ {0,3}${marker}{${fence.length},} *$`).test(normalizedLine)
}

export function splitFencedMarkdown(raw: string): FencedMarkdownPart[] {
  const parts: FencedMarkdownPart[] = []
  const lines = raw.match(/[^\n]*(?:\n|$)/g) ?? []
  let fence: { marker: '`' | '~'; length: number } | null = null
  let codeStart = -1
  let markdownStart = 0
  let offset = 0

  for (const rawLine of lines) {
    if (rawLine === '') continue
    const hasNewline = rawLine.endsWith('\n')
    const line = hasNewline ? rawLine.slice(0, -1) : rawLine
    const nextOffset = offset + rawLine.length
    if (fence) {
      if (fenceClosing(line, fence)) {
        parts.push({ type: 'code', content: raw.slice(codeStart, nextOffset), start: codeStart, end: nextOffset })
        fence = null
        codeStart = -1
        markdownStart = nextOffset
      }
      offset = nextOffset
      continue
    }

    const opening = fenceOpening(line)
    if (opening) {
      if (markdownStart < offset) {
        parts.push({ type: 'markdown', content: raw.slice(markdownStart, offset), start: markdownStart, end: offset })
      }
      fence = opening
      codeStart = offset
      offset = nextOffset
      continue
    }
    offset = nextOffset
  }

  if (fence) {
    parts.push({ type: 'code', content: raw.slice(codeStart), start: codeStart, end: raw.length })
    markdownStart = raw.length
  }
  if (markdownStart < raw.length || parts.length === 0) {
    parts.push({ type: 'markdown', content: raw.slice(markdownStart), start: markdownStart, end: raw.length })
  }
  return parts
}

function splitMarkdownAdmonitionsOutsideFences(raw: string): MarkdownSegment[] {
  const result: MarkdownSegment[] = []
  const lines = raw.split('\n')
  let markdown: string[] = []
  let fence: { marker: '`' | '~'; length: number } | null = null

  const flushMarkdown = () => {
    if (markdown.length > 0) {
      result.push({ type: 'md', content: markdown.join('\n') })
      markdown = []
    }
  }

  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    if (fence) {
      markdown.push(line)
      if (fenceClosing(line, fence)) fence = null
      i++
      continue
    }

    const opening = fenceOpening(line)
    if (opening) {
      fence = opening
      markdown.push(line)
      i++
      continue
    }

    const admonition = ADMONITION_START.exec(line)
    if (!admonition) {
      markdown.push(line)
      i++
      continue
    }

    const body: string[] = []
    let bodyFence: { marker: '`' | '~'; length: number } | null = null
    let closeIndex = i + 1
    for (; closeIndex < lines.length; closeIndex++) {
      const bodyLine = lines[closeIndex]
      if (bodyFence) {
        if (fenceClosing(bodyLine, bodyFence)) bodyFence = null
        body.push(bodyLine)
        continue
      }
      const bodyOpening = fenceOpening(bodyLine)
      if (bodyOpening) {
        bodyFence = bodyOpening
        body.push(bodyLine)
        continue
      }
      if (ADMONITION_END.test(bodyLine)) break
      body.push(bodyLine)
    }

    if (closeIndex === lines.length) {
      markdown.push(line)
      i++
      continue
    }

    flushMarkdown()
    result.push({
      type: 'admonition',
      content: body.join('\n'),
      kind: admonition[1].toLowerCase(),
      title: admonition[2],
    })
    i = closeIndex + 1
  }

  flushMarkdown()
  return result
}

export function splitMarkdownAdmonitions(raw: string): MarkdownSegment[] {
  const result: MarkdownSegment[] = []
  for (const part of splitFencedMarkdown(raw)) {
    if (part.type === 'code') result.push({ type: 'md', content: part.content })
    else result.push(...splitMarkdownAdmonitionsOutsideFences(part.content))
  }
  return result
}

export function parseMarkdownResponse(
  raw: string,
  allowPlanCard: boolean,
  extractPlans: PlanExtractor,
  normalizeMarkdown: (text: string) => string = text => text,
): MarkdownSegment[] {
  const segments: MarkdownSegment[] = []
  for (const part of splitFencedMarkdown(raw)) {
    if (part.type === 'code') {
      segments.push({ type: 'md', content: part.content })
      continue
    }
    const markdown = normalizeMarkdown(part.content)
    if (!allowPlanCard) {
      segments.push(...splitMarkdownAdmonitionsOutsideFences(markdown))
      continue
    }
    for (const plan of extractPlans(markdown).segments) {
      if (plan.type === 'plan') {
        segments.push({ type: 'plan', content: plan.content, title: plan.title, summary: plan.summary, partial: plan.partial })
      } else {
        segments.push(...splitMarkdownAdmonitionsOutsideFences(plan.content))
      }
    }
  }
  return segments
}
