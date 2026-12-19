import type { ModelCatalogOptions } from '../../shared/types'

export type ListedModel = { id: string; name?: string; contextWindow?: number }
type Dict = Record<string, unknown>
export const MAX_CATALOG_MODELS = 10_000

function record(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function field(value: unknown, path: string): unknown {
  if (!path || path === '$') return value
  const keys = path.replace(/^\$\.?/, '').split('.')
  for (const key of keys) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
    value = (value as Dict)[key]
  }
  return value
}

const containers = ['models', 'data', 'items', 'results', 'result', 'list', 'available_models', 'availableModels', 'model_list', 'modelList', 'entries', 'value', 'payload', 'response']
const idKeys = ['id', 'model_id', 'modelId', 'model', 'slug', 'key', 'model_key', 'model_name', 'modelName', 'identifier', 'name']
const nameKeys = ['display_name', 'displayName', 'label', 'title', 'name', 'model_name', 'modelName']

function text(input: unknown): string | undefined {
  if (typeof input === 'number' && Number.isSafeInteger(input)) return String(input)
  if (typeof input !== 'string') return undefined
  const value = input.trim()
  return value && value.length <= 1024 && !/[\r\n\0]/.test(value) ? value : undefined
}

function first(row: Dict, keys: string[]) {
  for (const key of keys) {
    const value = text(row[key])
    if (value) return value
  }
  return undefined
}

function mapRows(value: Dict, explicit: boolean): unknown[] | undefined {
  const keys = Object.keys(value)
  if (!keys.length || keys.length > MAX_CATALOG_MODELS) return
  // Avoid treating arbitrary error/metadata envelopes as a dictionary of IDs.
  if (!explicit && !keys.every(key => {
    const row = value[key]
    return record(row) && [...nameKeys, 'id', 'context_length', 'context_window', 'pricing'].some(k => Object.hasOwn(row, k))
  })) return
  if (keys.some(key => ['error', 'message', 'status', 'success', 'code', 'object', 'meta', 'pagination'].includes(key))) return
  return keys.flatMap<Dict>(id => {
    const row = value[id]
    if (record(row)) return [{ ...row, id: text(row.id) ?? id }]
    if (typeof row === 'string') return [{ id, name: row }]
    return []
  })
}

function listRows(data: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(data)) return data
  if (!record(data) || depth >= 5) return
  for (const key of containers) {
    const child = data[key]
    if (Array.isArray(child)) return child
    if (!record(child)) continue
    const nested = listRows(child, depth + 1)
    if (nested) return nested
    const mapped = mapRows(child, key === 'models')
    if (mapped?.length) return mapped
  }
  if (depth === 0) return mapRows(data, false)
  return undefined
}

/** Decode the list only. Provider errors and HTML must never become model identifiers. */
export function parseModelList(data: unknown, options: ModelCatalogOptions = {}): ListedModel[] {
  if (record(data) && (data.error || data.success === false || data.ok === false)) {
    throw new Error('Сервис вернул ошибку вместо списка моделей. Проверьте авторизацию и путь.')
  }
  const path = options.listPath?.trim()
  const list = path ? field(data, path) : data
  const rows = path ? (Array.isArray(list) ? list : record(list) ? mapRows(list, true) : undefined) : listRows(data)
  if (!rows) throw new Error('В JSON не найден список моделей. Укажите путь к списку в дополнительных настройках.')
  if (!rows.length) throw new Error('Сервис вернул пустой список моделей.')
  if (rows.length > MAX_CATALOG_MODELS) throw new Error('В каталоге больше 10 000 моделей.')
  const models = new Map<string, ListedModel>()
  const idField = options.idField?.trim()
  const nameField = options.nameField?.trim()
  for (const row of rows) {
    let id = idField ? text(field(row, idField)) : record(row) ? first(row, idKeys) : text(row)
    if (!id) continue
    let name: string | undefined
    let contextWindow: number | undefined
    if (record(row)) {
      // Google resource names use a "models/" prefix which isn't part of the inference ID.
      if (!idField && id === row.name && !row.id && !row.model && id.startsWith('models/')) id = id.slice(7)
      name = nameField ? text(field(row, nameField)) : first(row, nameKeys)
      if (name === id || name === 'models/' + id) name = undefined
      const limit = row.context_length ?? row.context_window ?? row.contextWindow ?? row.max_context_length
        ?? row.max_context_window ?? row.inputTokenLimit ?? row.max_input_tokens ?? row.max_model_len
      const n = typeof limit === 'string' || typeof limit === 'number' ? Number(limit) : 0
      if (Number.isSafeInteger(n) && n > 0 && n <= 1_000_000_000) contextWindow = n
    }
    if (id && !models.has(id)) models.set(id, { id, name, contextWindow })
  }
  if (!models.size) throw new Error('У моделей не найден ID. Проверьте поле ID в дополнительных настройках.')
  return [...models.values()]
}

export function nextModelPage(data: unknown, url: URL): URL | undefined {
  if (!record(data)) return
  const next = new URL(url)
  const link = data.next ?? (record(data.links) ? data.links.next : undefined)
  if (typeof link === 'string' && /^(?:https?:|\/|\?)/i.test(link)) {
    try { return new URL(link, url) } catch { throw new Error('Сервис вернул неверную ссылку на следующую страницу.') }
  }
  if (text(data.nextPageToken)) next.searchParams.set('pageToken', String(data.nextPageToken))
  else if (text(data.next_page_token)) next.searchParams.set('page_token', String(data.next_page_token))
  else if (data.has_more && text(data.last_id)) next.searchParams.set('after_id', String(data.last_id))
  else if (text(data.next_cursor)) next.searchParams.set('cursor', String(data.next_cursor))
  else return
  return next
}
