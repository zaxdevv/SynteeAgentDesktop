import { estimateTokens, truncateToTokensAsync } from '../tokens/usageTracker'

type DecodedAttachment = { ok: true; text: string; encoding: string } | { ok: false; reason: string }

/** A BOM takes precedence over MIME. Never guess a single-byte encoding from broken UTF-8. */
export function decodeAttachmentText(bytes: Uint8Array, mime = ''): DecodedAttachment {
  const binary = { ok: false, reason: 'Двоичный формат вместо текста' } as const
  const signature = String.fromCharCode(...bytes.subarray(0, 6))
  if (signature.startsWith('%PDF-') || signature.startsWith('GIF8') ||
      (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[0] === 0x7f && signature.startsWith('\x7fELF')) ||
      (bytes[0] === 0x89 && signature.startsWith('\x89PNG')) ||
      (bytes[0] === 0xff && bytes[1] === 0xd8) ||
      (signature.startsWith('RIFF') && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') ||
      signature.startsWith('MZ')) return binary

  const charset = /;\s*charset\s*=\s*["']?([^;\s"']*)/i.exec(mime)?.[1]?.toLowerCase()
  let encoding: string
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) encoding = 'UTF-8'
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'UTF-16LE'
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'UTF-16BE'
  else if (charset === undefined && bytes.length >= 4) {
    // UTF-16 without BOM: its zero-byte lane distinguishes it from UTF-8.
    const sample = bytes.subarray(0, Math.min(bytes.length - (bytes.length % 2), 4096))
    let evenZeros = 0
    let oddZeros = 0
    for (let i = 0; i < sample.length; i += 2) {
      if (sample[i] === 0) evenZeros++
      if (sample[i + 1] === 0) oddZeros++
    }
    const pairs = sample.length / 2
    if (oddZeros / pairs >= 0.25 && evenZeros / pairs <= 0.05) encoding = 'UTF-16LE'
    else if (evenZeros / pairs >= 0.25 && oddZeros / pairs <= 0.05) encoding = 'UTF-16BE'
    else encoding = 'UTF-8'
  } else if (charset === undefined || /^utf-?8$/.test(charset)) encoding = 'UTF-8'
  else if (/^utf-?16(le)?$/.test(charset)) encoding = 'UTF-16LE'
  else if (/^utf-?16be$/.test(charset)) encoding = 'UTF-16BE'
  else if (/^(windows-|cp)1251$/.test(charset)) encoding = 'Windows-1251'
  else if (/^(us-)?ascii$/.test(charset) && bytes.every(b => b < 128)) encoding = 'ASCII'
  else return { ok: false, reason: 'Кодировка не поддерживается. Сохраните файл в UTF-8' }

  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (error) {
    if (!['TypeError', 'RangeError'].includes((error as Error).name)) throw error
    // Common Russian legacy text has no charset metadata. Accept this fallback
    // only when it decodes to a meaningful Cyrillic share; otherwise keep it binary.
    if (charset !== undefined || encoding !== 'UTF-8') {
      return { ok: false, reason: `Не удалось прочитать текст в кодировке ${encoding}. Проверьте формат файла` }
    }
    encoding = 'Windows-1251'
    text = new TextDecoder(encoding).decode(bytes)
    const cyrillicCount = (text.match(/[\u0400-\u04ff]/g) ?? []).length
    const hasCyrillicWord = /[\u0400-\u04ff]{3}/.test(text)
    if (cyrillicCount < 3 || !hasCyrillicWord || cyrillicCount / Math.max(1, text.length) < 0.03) {
      return { ok: false, reason: 'Файл не является корректным текстом UTF-8. Проверьте кодировку' }
    }
  }
  // Check the entire decoded file, not just a sample or raw UTF-16 bytes.
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if ((code < 32 && code !== 9 && code !== 10 && code !== 12 && code !== 13) || (code >= 127 && code < 160)) return binary
  }
  return { ok: true, text, encoding }
}

const OMITTED = '\n[… Текст обрезан: пропущена середина (middle omitted). Полный файл: read_file/search_code …]\n'

function prefix(text: string, length: number): string {
  return text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')
}

/** Limit attached file previews independently of file size. Full files stay on disk. */
export async function previewAttachmentText(text: string, tokenBudget: number): Promise<{ text: string; tokens: number; truncated: boolean }> {
  const budget = Number.isFinite(tokenBudget) ? Math.max(0, Math.floor(tokenBudget)) : 0
  if (!budget || !text) return { text: '', tokens: 0, truncated: text.length > 0 }
  // Avoid sending megabytes to the tokenizer just to keep a short excerpt.
  if (text.length <= budget * 4) {
    const full = await truncateToTokensAsync(text, budget)
    if (!full.truncated) return full
  }

  const marker = estimateTokens(OMITTED) + 8 <= budget ? OMITTED : '…'
  const available = budget - estimateTokens(marker)
  if (available < 0) return { text: '', tokens: 0, truncated: true }
  // Truncating a suffix from the right would lose the actual end of the file.
  const tailBudget = Math.floor(available / 4)
  let tailLength = Math.min(tailBudget, Math.floor(text.length / 2))
  let tail = ''
  while (tailLength > 0) {
    tail = text.slice(-tailLength).replace(/^[\uDC00-\uDFFF]/, '')
    if (estimateTokens(tail) <= tailBudget) break
    tailLength = Math.floor(tailLength / 2)
    tail = ''
  }
  const headBudget = available - estimateTokens(tail)
  const sample = prefix(text, Math.min(text.length - tail.length - 1, headBudget * 4))
  const head = headBudget ? (await truncateToTokensAsync(sample, headBudget)).text : ''
  // Token boundaries can change at joins. Check the exact result, marker included.
  const joined = await truncateToTokensAsync(head + marker + tail, budget)
  if (!joined.truncated) return { ...joined, truncated: true }
  return { text: marker, tokens: estimateTokens(marker), truncated: true }
}
