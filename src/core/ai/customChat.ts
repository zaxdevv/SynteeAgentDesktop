import type { Provider } from '../../shared/types'
import { chatRequestUrl, parseChatBody } from '../../shared/modelEndpoint'

const MAX_REPLY_BYTES = 8 * 1024 * 1024
const badReply = (message: string) => Response.json({ error: { message } }, { status: 422 })

async function readReply(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      maxBytes -= value.byteLength
      if (maxBytes < 0) return ''
      text += decoder.decode(value, { stream: true })
    }
  } finally { void reader.cancel().catch(() => {}) }
}

/** Some proxies ignore stream:true. Pass a completed reply through the same SDK
 * stream/usage path instead of consuming it as an empty SSE and paying twice. */
async function asStream(response: Response): Promise<Response> {
  const raw = await readReply(response, MAX_REPLY_BYTES)
  // Check if already SSE format (data: lines, allowing leading comments/whitespace)
  // Skip comment lines starting with ':' when detecting SSE
  const lines = raw.split('\n')
  const hasDataLine = lines.some(line => {
    const trimmed = line.trim()
    return trimmed.startsWith('data:') || trimmed.startsWith('event:') ||
           trimmed.startsWith('id:') || trimmed.startsWith('retry:')
  })
  if (hasDataLine) return new Response(raw, { headers: { 'Content-Type': 'text/event-stream' } })

  let item
  try { item = JSON.parse(raw) } catch { return badReply('Не удалось прочитать ответ чата в формате JSON.') }
  if (item?.error) return Response.json({ error: item.error }, { status: 422 })
  const choice = item?.choices?.[0]
  const delta = choice?.message ?? choice?.delta
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return badReply('В ответе нет сообщения. Проверьте адрес отправки и формат API.')
  if (!delta.content && typeof delta.refusal === 'string') delta.content = delta.refusal
  const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  if (!delta.content && !calls.length && !delta.reasoning_content && !delta.reasoning && !delta.thinking
      && !delta.reasoning_summary && !delta.reasoning_details) {
    return badReply('Сервис вернул пустое сообщение.')
  }
  for (const [index, call] of calls.entries()) {
    if (!call || typeof call !== 'object' || !call.function || typeof call.function.name !== 'string'
      || typeof call.function.arguments !== 'string') return badReply('Сервис вернул неверный формат вызова инструмента.')
    call.index = index
  }
  const packet = { id: item.id, model: item.model, usage: item.usage,
    choices: [{ index: 0, delta, finish_reason: choice.finish_reason ?? 'stop' }] }
  return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

/** Only OpenAI-compatible custom providers opt in. Keep chat credentials on the configured origin. */
export function customChatFetch(provider: Provider, send: typeof fetch, unsupported: Set<string>): typeof fetch {
  const target = chatRequestUrl(provider)
  const extra = parseChatBody(provider)
  const auth = provider.chatAuth ?? 'bearer'
  return async (input, init) => {
    if (input instanceof Request) throw new Error('Для чата требуется URL запроса.')
    const url = new URL(input)
    if (url.origin !== target.origin) throw new Error('Адрес чата должен использовать сервер провайдера.')
    const headers = new Headers(init?.headers)
    if (auth !== 'bearer') {
      const key = headers.get('authorization')?.replace(/^Bearer\s+/i, '')
      headers.delete('authorization')
      if (key && ['api-key', 'x-api-key', 'x-goog-api-key'].includes(auth)) headers.set(auth, key)
    }
    const options = { ...init, headers, redirect: 'error' as const }
    if (!url.pathname.endsWith('/chat/completions')) return send(url, options)
    options.signal?.throwIfAborted()
    const body = init?.body
    if (typeof body !== 'string') {
      if (extra) throw new Error('Для параметров чата требуется тело запроса JSON.')
      return send(target, options)
    }
    // Read the top-level flag, not a nested "stream" in a tool schema or vendor options.
    const request = JSON.parse(body) as { model: string; stream?: boolean; stream_options?: unknown }
    const serialize = () => {
      // The SDK calculated this for its original body, not the rewritten UTF-8 bytes.
      headers.delete('content-length')
      options.body = JSON.stringify(request)
    }
    if (extra) {
      Object.assign(request, extra)
      serialize()
    }
    if (request.stream !== true) return send(target, options)
    const scope = JSON.stringify([provider.id, target.href, request.model])
    const omitOptions = scope + ':options'
    const noStream = scope + ':stream'
    // Retry only an explicit pre-generation validation failure. Never retry
    // timeouts, partial output, a content policy error or an unknown 400 here.
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted()
      if (unsupported.has(noStream)) request.stream = false
      if (!request.stream || unsupported.has(omitOptions)) {
        delete request.stream_options
        serialize()
      }
      const response = await send(target, options)
      if (response.ok) {
        const mime = response.headers.get('content-type')?.toLowerCase() ?? ''
        if (mime.includes('text/html')) {
          void response.body?.cancel().catch(() => {})
          return badReply('Вместо ответа получен HTML. Проверьте адрес отправки сообщений.')
        }
        return request?.stream === false || (mime.includes('json') && !mime.includes('ndjson')) ? asStream(response) : response
      }
      if (attempt >= 2 || ![400, 422].includes(response.status)) return response
      const detail = await readReply(response.clone(), 8192)
      if (!/unsupported|not supported|does not support|unrecognized|unknown|not allowed|unexpected|extra_forbidden|extra inputs|not permitted/i.test(detail)) return response
      // Do not mistake a JSON format rejection for a streaming error.
      if (/\b(?:response_format|json_schema|json_object)\b/i.test(detail)) return response
      if (unsupported.size >= 256) unsupported.delete(unsupported.values().next().value!)
      if (request.stream_options && /stream_options|include_usage/i.test(detail)) unsupported.add(omitOptions)
      else if (request.stream && /\bstream(?:ing)?\b/i.test(detail) && !/stream_options|include_usage/i.test(detail)) unsupported.add(noStream)
      else return response
      void response.body?.cancel().catch(() => {})
    }
  }
}
