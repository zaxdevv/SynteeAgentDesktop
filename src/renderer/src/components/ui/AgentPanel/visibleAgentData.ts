// Некоторые провайдеры вклеивают скрытые блоки прямо в текст ответа.
// Не ждём закрывающего тега: во время стрима хвост уже может быть приватным.
export function sanitizeVisibleText(text?: string | null): string {
  if (typeof text !== 'string') return ''
  if (!text.includes('<')) return text

  const tags = /<\s*(\/?)\s*(?:think(?:ing)?|thought|reasoning(?:_content)?|analysis)\b[^>]*(?:>|$)/gi
  let visible = ''
  let start = 0
  let depth = 0
  for (const tag of text.matchAll(tags)) {
    if (tag[1]) {
      if (depth > 0) depth--
      // При усечённом начале пропускаем всё до первого закрывающего тега.
    } else {
      if (!depth) visible += text.slice(start, tag.index)
      if (!tag[0].endsWith('/>')) depth++
    }
    start = tag.index + tag[0].length
  }
  return depth ? visible : visible + text.slice(start)
}

// В превью, подсказки и разворачиваемые аргументы ToolChain передаём
// только видимые значения, в том числе внутри массивов и объектов.
const PRIVATE_FIELD = /^(?:think(?:ing)?(?:_?blocks)?|thoughts?|reasoning(?:_?content|_?details)?|analysis)$/i

function visibleValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeVisibleText(value)
  if (Array.isArray(value)) return value.map(visibleValue)
  if (value && typeof value === 'object') return visibleArgs(value as Record<string, unknown>)
  return value
}

export function visibleArgs(args?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!args) return undefined
  return Object.fromEntries(Object.entries(args)
    .filter(([key]) => !PRIVATE_FIELD.test(key))
    .map(([key, value]) => [key, visibleValue(value)]))
}
