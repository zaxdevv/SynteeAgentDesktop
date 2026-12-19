import type { Provider } from '../../shared/types'
import { providerApiKeys } from '../../shared/roundRobin'
import { customChatFetch } from './customChat'

const RATE_LIMIT_COOLDOWN_MS = 30_000
const KEY_COOLDOWN_MS = 15 * 60_000
const KEY_ERROR = /\b(?:insufficient[\s_-]+quota|(?:token|api[\s_-]*key|quota|credits?|balance)(?:[\s_-]+(?:is|has[\s_-]+been))?[\s_-]+(?:exhausted|depleted|expired)|(?:invalid|expired)[\s_-]+(?:api[\s_-]*key|(?:access[\s_-]+)?token)|(?:quota|credit|billing)[\s_-]+(?:limit[\s_-]+)?(?:exceeded|reached))\b/i

export class KeyFailover {
  private readonly cooldowns = new Map<string, number>()
  private readonly unsupported = new Set<string>()

  constructor(private readonly send: typeof fetch = globalThis.fetch.bind(globalThis), private readonly now = Date.now) {}

  forProvider(provider: Provider, preferredKey: string): typeof fetch | undefined {
    const keys = providerApiKeys(provider)
    const custom = provider.type === 'custom' ? customChatFetch(provider, this.send, this.unsupported) : undefined
    if (keys.length < 2 || provider.anonymous || provider.chatAuth === 'none') return custom
    const send = custom ?? this.send
    const origin = new URL(provider.baseUrl).origin
    const index = Math.max(0, keys.indexOf(preferredKey))
    const ordered = [...keys.slice(index), ...keys.slice(0, index)]
    const scope = JSON.stringify([provider.id, provider.baseUrl])
    const cooldownId = (key: string): string => JSON.stringify([scope, key])
    return async (input, init) => {
      // The SDK supplies URL + replayable JSON. Never retry a consumed body,
      // change a different origin's authorization, or replay an accepted stream.
      if (input instanceof Request || new URL(input).origin !== origin
        || (init?.body != null && typeof init.body !== 'string')) return send(input, init)
      const now = this.now()
      for (const [id, expires] of this.cooldowns) {
        if (expires <= now) this.cooldowns.delete(id)
      }
      const available = ordered.filter(key => !this.cooldowns.has(cooldownId(key)))
      const candidates = available.length ? available : [ordered[0]]
      let response: Response | undefined
      for (const key of candidates) {
        init?.signal?.throwIfAborted()
        if (response) void response.body?.cancel().catch(() => {})
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${key}`)
        response = await send(input, { ...init, headers })
        if (response.ok) {
          const error = await streamingJsonKeyError(response, init?.body)
          if (!error) return response
          void response.body?.cancel().catch(() => {})
          response = Response.json({ error }, { status: 402 })
        }
        if (response.status < 400 || response.status === 413) return response
        const status = response.status
        const detail = status === 401 || status === 402
          ? ''
          : await readErrorPreview(response)
        const keyRejected = status === 401 || status === 402 || KEY_ERROR.test(detail)
        if (!keyRejected && status !== 429) return response
        this.cooldowns.set(cooldownId(key), this.now() + (keyRejected ? KEY_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS))
      }
      return response!
    }
  }
}

/** Some compatible gateways send an API error as 200 JSON in place of SSE. */
async function streamingJsonKeyError(response: Response, body: BodyInit | null | undefined): Promise<unknown> {
  if (typeof body !== 'string' || !/"stream"\s*:\s*true\b/.test(body)
    || !response.headers.get('content-type')?.includes('application/json')) return undefined
  try {
    const payload = JSON.parse(await readErrorPreview(response)) as { error?: unknown }
    return payload?.error && KEY_ERROR.test(JSON.stringify(payload.error)) ? payload.error : undefined
  } catch {
    return undefined
  }
}

async function readErrorPreview(response: Response): Promise<string> {
  const reader = response.clone().body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let detail = ''
  try {
    while (detail.length < 4096) {
      const { done, value } = await reader.read()
      if (done) return detail + decoder.decode()
      detail += decoder.decode(value.subarray(0, 4096), { stream: true })
    }
    return detail.slice(0, 4096)
  } catch {
    return ''
  } finally {
    void reader.cancel().catch(() => {})
  }
}
