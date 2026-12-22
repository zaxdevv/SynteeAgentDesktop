import type { ModelCatalogOptions, Provider } from './types'

type Connection = Pick<Provider, 'baseUrl' | 'type' | 'modelsEndpoint' | 'modelsCatalog'>

export function parseModelEndpoint(value = '', preferred: ModelCatalogOptions['method'] = 'GET') {
  const input = value.trim().replace(/\s+HTTP\/\d(?:\.\d)?$/i, '')
  const match = input.match(/^\/?(GET|POST)\s+(.+)$/i)
  const method = match ? match[1].toUpperCase() as 'GET' | 'POST' : preferred
  const path = (match?.[2] ?? input).trim()
  if (!['GET', 'POST'].includes(method) || /^[a-z]+\s+/i.test(path) || /[\r\n\\]/.test(path)) {
    throw new Error('Для каталога укажите GET или POST и путь к моделям.')
  }
  return { method, path }
}

function httpUrl(value: string) {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Проверьте URL сервера и путь к моделям.') }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error('Укажите HTTP(S) URL без логина и пароля.')
  }
  url.hash = ''
  return url
}

// Keep proxy prefixes, and consume the shared suffix just once, e.g.
// /inference/openai/v1 + GET /v1/models -> /inference/openai/v1/models.
function joinPath(base: string, path: string): string {
  const prefix = base.replace(/\/(?:chat\/completions|completions|responses|messages|models)\/?$/i, '')
    .split('/').filter(Boolean)
  const parts = path.split('/').filter(Boolean)
  let shared = Math.min(prefix.length, parts.length)
  while (shared && !parts.slice(0, shared).every((part, i) => part === prefix[prefix.length - shared + i])) shared--
  if (!shared && /^v\d+[\w.-]*$/i.test(parts[0]) && /^v\d+[\w.-]*$/i.test(prefix.at(-1) ?? '')) {
    prefix.pop()
  }
  return '/' + [...prefix, ...parts.slice(shared)].join('/')
}

export function modelRequest(provider: Connection) {
  const base = httpUrl(provider.baseUrl.trim())
  const options = provider.modelsCatalog ?? {}
  const { method, path } = parseModelEndpoint(provider.modelsEndpoint, options.method)
  const defaultPath = provider.type === 'anthropic' ? '/v1/models' : '/models'
  if (path.startsWith('//')) throw new Error('Укажите полный URL с протоколом или путь с одним слешем.')
  const absolute = /^[a-z][\w+.-]*:/i.test(path)
  const url = absolute ? httpUrl(path) : new URL(base)
  if (url.origin !== base.origin && options.auth !== 'none') {
    throw new Error('Для каталога на другом сервере выберите «Без ключа». Ключ привязан к Base URL.')
  }
  if (!absolute) {
    const [route, query] = (path || defaultPath).split('#', 1)[0].split(/\?(.*)/s)
    url.pathname = joinPath(base.pathname, route || defaultPath)
    if (query !== undefined) url.search = query
  }
  let body: string | undefined
  if (method === 'POST') {
    body = options.body?.trim() || '{}'
    if (body.length > 32_768) throw new Error('Тело запроса каталога больше 32 КБ.')
    try { JSON.parse(body) } catch { throw new Error('Исправьте JSON в теле запроса каталога.') }
  }
  const urls = [url]
  // Never guess a POST target. A bare host often serves HTML on /models.
  if (!absolute && method === 'GET') {
    const add = (pathname: string) => {
      const alternative = new URL(url)
      alternative.pathname = pathname
      if (!urls.some(item => item.href === alternative.href)) urls.push(alternative)
    }
    if (path.startsWith('/')) add(path.split(/[?#]/, 1)[0])
    if (!path || /^\/?models$/i.test(path)) {
      if (!/\/v\d+[\w.-]*\/models$/i.test(url.pathname)) add(joinPath(base.pathname, '/v1/models'))
      if (provider.type === 'ollama' || base.port === '11434') add('/api/tags')
    }
  }
  return { urls, method, body }
}

/** Don't show API keys embedded in query strings on provider cards. */
export function modelEndpointLabel(provider: Connection): string {
  try {
    const { method, urls: [url] } = modelRequest(provider)
    return method + ' ' + url.origin + url.pathname + (url.search ? '?…' : '')
  } catch { return '' }
}

// Protocol fields belong to the agent, not to the provider-specific extension object.
const reservedChatFields = new Set([
  'model', 'messages', 'input', 'prompt', 'instructions', 'system', 'stream', 'stream_options', 'n',
  'tools', 'tool_choice', 'functions', 'function_call', 'parallel_tool_calls', 'max_tokens',
  'max_output_tokens', 'max_completion_tokens', 'response_format', 'json_schema', 'strict', 'text',
  'thinking', 'reasoning', 'reasoning_effort', 'enable_thinking', 'store', 'previous_response_id',
  'headers', 'url', 'method', 'body', 'api_key', 'apikey', 'authorization', 'modalities',
])

/** Validate at edit/save time and again for profiles loaded from disk. Never echo the body on error. */
export function parseChatBody(provider: Pick<Provider, 'chatBody' | 'jsonCapability'>): Record<string, unknown> | undefined {
  if (provider.jsonCapability !== undefined && !['unknown', 'unsupported', 'object', 'schema', 'strict_schema'].includes(provider.jsonCapability)) {
    throw new Error('Неизвестный режим JSON-ответа чата.')
  }
  const raw = provider.chatBody
  if (raw === undefined || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error('Параметры чата должны быть текстом JSON.')
  if (raw.length > 32768 || new TextEncoder().encode(raw).length > 32768) throw new Error('JSON чата больше 32 КБ.')
  if (!raw.trim()) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('Исправьте синтаксис JSON в параметрах чата.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Для чата нужен JSON-объект, например {"top_p":0.9}.')
  const check = (node: unknown, depth: number): void => {
    if (depth > 32) throw new Error('JSON чата содержит больше 32 уровней вложенности.')
    if (typeof node === 'number' && !Number.isFinite(node)) throw new Error('Число в JSON чата выходит за допустимые пределы.')
    if (!node || typeof node !== 'object') return
    for (const [key, child] of Object.entries(node)) {
      const lower = key.toLowerCase()
      if (depth === 0 && reservedChatFields.has(lower)) throw new Error(`Поле «${lower}» в JSON чата задаёт приложение. Уберите его.`)
      if (/^(?:__proto__|constructor|prototype|authorization|(?:x[-_])?api[-_]?key|access[-_]?token|password|secret)$/i.test(key)) {
        throw new Error('JSON чата содержит служебное поле или ключ доступа. Для авторизации используйте отдельное поле.')
      }
      check(child, depth + 1)
    }
  }
  check(parsed, 0)
  return parsed as Record<string, unknown>
}

/** Custom providers sometimes give a complete generation URL instead of an SDK root. */
export function chatRequestUrl(provider: Pick<Provider, 'baseUrl' | 'chatEndpoint'>): URL {
  const parsed = parseModelEndpoint(provider.chatEndpoint, 'POST')
  if (parsed.method !== 'POST') throw new Error('Для отправки сообщений нужен POST.')
  const { urls: [target] } = modelRequest({
    type: 'custom', baseUrl: provider.baseUrl,
    modelsEndpoint: parsed.path || '/chat/completions',
    modelsCatalog: { method: 'POST' },
  })
  return target
}

export function sdkBaseUrl(provider: Pick<Provider, 'baseUrl' | 'type'>): string {
  if (provider.type !== 'custom') return provider.baseUrl
  const base = httpUrl(provider.baseUrl)
  base.search = ''
  base.pathname = base.pathname.replace(/\/(?:chat\/completions|completions|models|responses)\/?$/i, '')
  return base.href.replace(/\/$/, '')
}
