import type { Provider } from '../../shared/types'
import { opencodeProviderHeaders } from '../../shared/constants'
import { modelRequest } from '../../shared/modelEndpoint'
import { providerApiKeys } from '../../shared/roundRobin'
import { MAX_CATALOG_MODELS, nextModelPage, parseModelList, type ListedModel } from './modelList'

const MAX_BYTES = 12 * 1024 * 1024
const MAX_PAGES = 20

function authMode(provider: Provider) {
  const mode = provider.modelsCatalog?.auth
  if (mode && mode !== 'auto') return mode
  const host = new URL(provider.baseUrl).hostname
  if (provider.type === 'anthropic' || host === 'api.anthropic.com') return 'x-api-key'
  if (provider.type === 'google' || host === 'generativelanguage.googleapis.com') return 'x-goog-api-key'
  if (host.endsWith('.openai.azure.com')) return 'api-key'
  return 'bearer'
}

function requestHeaders(provider: Provider, key: string, method: string) {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (method === 'POST') headers['Content-Type'] = 'application/json'
  const auth = authMode(provider)
  if (auth === 'none') return headers
  if (auth === 'x-api-key' && (provider.type === 'anthropic' || new URL(provider.baseUrl).hostname === 'api.anthropic.com')) {
    headers['anthropic-version'] = '2023-06-01'
  }
  if (auth === 'bearer' && key) headers.Authorization = 'Bearer ' + key
  else if (key && ['x-api-key', 'api-key', 'x-goog-api-key'].includes(auth)) headers[auth] = key
  return { ...headers, ...opencodeProviderHeaders(provider) }
}

class RouteError extends Error {}
class AuthError extends Error {}

function httpError(status: number) {
  if ([401, 402, 403, 429].includes(status)) {
    const hint = status === 429 ? 'Слишком много запросов.' : status === 402
      ? 'Проверьте баланс у провайдера.' : 'Проверьте API-ключ, права и способ авторизации каталога.'
    return new AuthError('HTTP ' + status + '. ' + hint)
  }
  if ([404, 405].includes(status)) return new RouteError('HTTP ' + status + '. Проверьте путь и метод запроса моделей.')
  return new Error('HTTP ' + status + '. Не удалось получить каталог моделей.')
}

async function readJson(response: Response, budget: { left: number }) {
  const reader = response.body?.getReader()
  if (!reader) throw new RouteError('Сервис вернул пустой ответ.')
  const decoder = new TextDecoder()
  let raw = ''
  try {
    if (Number(response.headers.get('content-length')) > budget.left) throw new Error('Каталог моделей больше 12 МБ.')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      budget.left -= value.byteLength
      if (budget.left < 0) throw new Error('Каталог моделей больше 12 МБ.')
      raw += decoder.decode(value, { stream: true })
    }
    raw += decoder.decode()
  } finally { void reader.cancel().catch(() => {}) }
  try { return JSON.parse(raw) as unknown } catch {
    throw new RouteError('Вместо JSON пришёл ' + (/^\s*</.test(raw) ? 'HTML' : 'неверный ответ') + '. Проверьте URL каталога.')
  }
}

async function getPages(provider: Provider, start: URL, init: RequestInit, send: typeof fetch): Promise<ListedModel[]> {
  const result = new Map<string, ListedModel>()
  const visited = new Set<string>()
  const budget = { left: MAX_BYTES }
  let url: URL | undefined = start
  let redirects = 0
  while (url) {
    if (url.origin !== start.origin || url.username || url.password) {
      throw new Error('Каталог перенаправил запрос на другой сервер. Проверьте URL.')
    }
    url.hash = ''
    if (visited.has(url.href) || visited.size >= MAX_PAGES + redirects) throw new Error('Слишком много страниц или повтор страницы каталога.')
    visited.add(url.href)
    let response: Response
    try { response = await send(url, init) } catch {
      throw new Error('Сервер недоступен. Проверьте адрес и подключение.')
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const location = response.headers.get('location')
      if (location && [301, 302, 303, 307, 308].includes(response.status) && init.method === 'GET' && redirects++ < 3) {
        try { url = new URL(location, url) } catch { throw new Error('Некорректный адрес перенаправления.') }
        continue
      }
      throw httpError(response.status)
    }
    const data = await readJson(response, budget)
    for (const row of parseModelList(data, provider.modelsCatalog)) {
      if (!result.has(row.id)) result.set(row.id, row)
      if (result.size > MAX_CATALOG_MODELS) throw new Error('В каталоге больше 10 000 моделей.')
    }
    url = nextModelPage(data, url)
  }
  return [...result.values()]
}

/** Shared by "Test connection" and refresh. No provider response text, keys or query strings in errors. */
export async function listProviderModels(provider: Provider, send: typeof fetch = fetch): Promise<ListedModel[]> {
  const { urls, method, body } = modelRequest(provider)
  const signal = AbortSignal.timeout(20_000)
  const keys = authMode(provider) === 'none' ? [] : providerApiKeys(provider)
  if (!keys.length) keys.push(provider.anonymous || provider.id === 'opencode-free' ? 'public' : '')
  let failure: unknown
  for (const url of urls) {
    for (const key of keys) {
      try {
        const models = await getPages(provider, url, {
          method, body, signal, redirect: 'manual', headers: requestHeaders(provider, key, method),
        }, send)
        if (provider.id !== 'opencode-free') return models
        const free = models.filter(({ id }) => (id.endsWith('-free') || id === 'big-pickle') && id !== 'deepseek-v4-flash-free')
        if (!free.length) throw new Error('В каталоге нет доступных бесплатных моделей.')
        return free
      } catch (error) {
        if (signal.aborted) throw new Error('Сервер не ответил за 20 секунд.')
        if (error instanceof AuthError && key !== keys.at(-1)) continue
        if (!(error instanceof RouteError)) throw error
        failure = error
        break
      }
    }
  }
  throw failure
}
