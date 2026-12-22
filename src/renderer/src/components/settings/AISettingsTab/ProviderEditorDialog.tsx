import { useState } from 'react'
import type { ModelCatalogOptions, Provider } from '../../../../../shared/types'
import { chatRequestUrl, modelEndpointLabel, modelRequest, parseChatBody, parseModelEndpoint } from '../../../../../shared/modelEndpoint'
import DialogShell from './DialogShell'
import CodexAuthPanel from './CodexAuthPanel'
import { localInferenceUrl } from '../../../../../shared/localInference'

type Props = { provider: Provider; onClose: () => void; onSaved: () => Promise<void>; onShowModels: (p: Provider) => void }
const requiredKey = (id: string) => id === 'opencode' || id === 'opencode-go'

export default function ProviderEditorDialog({ provider, onClose, onSaved, onShowModels }: Props) {
  const anonymous = provider.id === 'opencode-free'
  // ChatGPT-подписка: API-ключ не нужен, вход — OAuth/импорт из Codex CLI.
  const isCodex = provider.type === 'openai-codex'
  const isLocalPreset = provider.type === 'lm-studio' || provider.type === 'llama-cpp'
  const [name, setName] = useState(provider.name)
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl)
  const [keys, setKeys] = useState<string[]>(
    provider.anonymous
      ? ['public']
      : provider.apiKeys?.length
        ? [...provider.apiKeys]
        : [provider.apiKey || '']
  )
  const anonymousMode = !!provider.anonymous || anonymous
  const [operation, setOperation] = useState<'save' | 'test' | null>(null)
  const [initial] = useState(() => {
    try { return parseModelEndpoint(provider.modelsEndpoint, provider.modelsCatalog?.method) }
    catch { return { method: 'GET' as const, path: provider.modelsEndpoint ?? '' } }
  })
  const [modelsEndpoint, setModelsEndpoint] = useState(initial.path)
  const [catalog, setCatalog] = useState<ModelCatalogOptions>({ ...provider.modelsCatalog, method: initial.method })
  const [chatEndpoint, setChatEndpoint] = useState(provider.chatEndpoint ?? '')
  const [chatAuth, setChatAuth] = useState<Provider['chatAuth']>(provider.chatAuth ?? 'bearer')
  const [chatBody, setChatBody] = useState(provider.chatBody ?? '')
  const [jsonCapability, setJsonCapability] = useState<Provider['jsonCapability']>(provider.jsonCapability ?? 'unknown')
  let bodyError = ''
  if (provider.isCustom) {
    try { parseChatBody({ chatBody, jsonCapability }) }
    catch (e) { bodyError = e instanceof Error ? e.message : 'Проверьте JSON чата.' }
  }
  const changeEndpoint = (value: string) => {
    if (/^\s*\/?(?:GET|POST)\s+\S/i.test(value)) {
      try {
        const { method, path } = parseModelEndpoint(value)
        setCatalog(current => ({ ...current, method }))
        setModelsEndpoint(path)
        return
      } catch { /* keep invalid input editable */ }
    }
    setModelsEndpoint(value)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState('')
  const validKeys = [...new Set(keys.map(key => key.trim()).filter(Boolean))]
  const validate = () => {
    if (!name.trim()) return 'Введите название провайдера.'
    try {
      if (!baseUrl.trim() || !['http:', 'https:'].includes(new URL(baseUrl).protocol))
        return 'Введите корректный Base URL.'
    } catch {
      return 'Введите корректный Base URL.'
    }
    if (!anonymousMode && requiredKey(provider.id) && !validKeys.length)
      return 'Для OpenCode требуется API-ключ.'
    if (isCodex && !baseUrl.trim().startsWith('https://'))
      return 'ChatGPT-провайдер должен использовать https.'
    if (isLocalPreset && !localInferenceUrl(baseUrl.trim()))
      return 'Укажите адрес сервера на этом ПК.'
    if (provider.isCustom) {
      if (bodyError) return bodyError
      try { modelRequest(draft()); chatRequestUrl(draft()) }
      catch (e) { return e instanceof Error ? e.message : 'Проверьте настройки каталога.' }
    }
    return ''
  }
  const draft = (): Provider => ({
    ...provider,
    name: name.trim(),
    baseUrl: baseUrl.trim(),
    apiKey: anonymousMode ? 'public' : validKeys[0] || '',
    apiKeys: anonymousMode ? ['public'] : validKeys,
    rrIndex: 0,
    anonymous: anonymousMode || undefined,
    modelsEndpoint: modelsEndpoint.trim() || undefined,
    chatEndpoint: provider.isCustom ? chatEndpoint.trim() || undefined : provider.chatEndpoint,
    chatAuth: provider.isCustom ? chatAuth : provider.chatAuth,
    ...(provider.isCustom ? { chatBody: chatBody.trim() || undefined, jsonCapability } : {}),
    modelsCatalog: provider.isCustom ? {
      ...catalog, body: catalog.method === 'POST' ? catalog.body?.trim() || undefined : undefined,
      listPath: catalog.listPath?.trim() || undefined,
      idField: catalog.idField?.trim() || undefined,
      nameField: catalog.nameField?.trim() || undefined,
    } : provider.modelsCatalog,
    enabled: true
  })
  /**
   * После успешного входа по подписке: сохраняем провайдера и сразу тянем
   * живой каталог моделей с бэкенда Codex — иначе в пикере моделей пусто.
   */
  const connectedRefresh = async () => {
    try {
      if (!validate()) await window.syntee.providers.save(draft())
    } catch { /* сохранение можно повторить кнопкой «Сохранить» */ }
    try {
      await window.syntee.providers.fetchModels(provider.id)
    } catch { /* модели можно обновить вручную */ }
    await onSaved()
  }
  const save = async () => {
    setTestResult('')
    const issue = validate()
    setError(issue)
    if (issue) return
    setBusy(true)
    setOperation('save')
    try {
      const saved = draft()
      await window.syntee.providers.save(saved)
      await onSaved()
      onClose()
      if (saved.isCustom) onShowModels(saved)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить провайдера.')
    } finally {
      setBusy(false)
    }
  }
  const test = async () => {
    const issue = validate()
    setError(issue)
    if (issue) return
    setBusy(true)
    setOperation('test')
    setTestResult('')
    try {
      if (isCodex) {
        // У ChatGPT-подписки нет /models по baseUrl — проверяем живой каталог
        // бэкенда Codex: он же подтверждает, что токен рабочий.
        const result = (await window.syntee.codex.models()) as { ok: boolean; error?: string; models?: unknown[] }
        if (result.ok) setTestResult(`Подписка работает. Доступно моделей: ${result.models?.length ?? 0}.`)
        else setError(result.error || 'Нет ответа от бэкенда ChatGPT.')
        return
      }
      const result = (await window.syntee.providers.testKey(provider.id, draft())) as {
        ok: boolean
        count?: number
        error?: string
        message?: string
      }
      if (result.ok) setTestResult(`Подключено · моделей в каталоге — ${result.count ?? 0}`)
      else setError(result.error || result.message || 'Проверка не пройдена.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка проверки.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogShell
      title={`${provider.isCustom ? 'Провайдер' : 'Настройка'}: ${provider.name}`}
      onClose={onClose}
    >
      <div className="provider-dialog-content" onChange={() => { setError(''); setTestResult('') }}>
        <label className="provider-form-label">
          Название
          <input
            className="provider-form-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="provider-form-label">
          Base URL
          <input
            className="provider-form-input"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.example.com/v1"
          />
        </label>
        {provider.id === 'ollama' && (
          <p className="provider-dialog-hint">URL локального сервера Ollama.</p>
        )}
        {isLocalPreset && (
          <p className="provider-dialog-hint">{provider.type === 'lm-studio'
            ? 'Syntee автоматически обновляет каталог запущенного сервера LM Studio. Если включена авторизация, укажите API-токен.'
            : 'Запустите локальный сервер, затем загрузите список моделей. Ключ нужен, если на сервере включена авторизация.'}</p>
        )}
        {isCodex && (
          <CodexAuthPanel onConnected={connectedRefresh} />
        )}
        {provider.isCustom && (
          <section className="provider-catalog" aria-label="Каталог моделей">
            <label className="provider-form-label" htmlFor="provider-models-path">Каталог моделей</label>
            <div className="provider-catalog-route">
              <select aria-label="Метод запроса" className="provider-form-input" value={catalog.method}
                onChange={e => setCatalog({ ...catalog, method: e.target.value as ModelCatalogOptions['method'] })}>
                <option>GET</option><option>POST</option>
              </select>
              <input id="provider-models-path" className="provider-form-input" value={modelsEndpoint}
                onChange={e => changeEndpoint(e.target.value)} spellCheck={false}
                placeholder="/models, GET /v1/models или полный URL" />
            </div>
            <output className="provider-catalog-preview">{modelEndpointLabel(draft()) || 'Проверьте адрес и параметры каталога'}</output>
            {catalog.method === 'POST' && (
              <label className="provider-form-label">Тело запроса · JSON
                <textarea className="provider-form-input" rows={2} placeholder="{}" maxLength={32768}
                  spellCheck={false} value={catalog.body ?? ''} onChange={e => setCatalog({ ...catalog, body: e.target.value })} />
              </label>
            )}
            <details>
              <summary>Дополнительно</summary>
              <div className="provider-catalog-fields">
                <label className="provider-form-label">Авторизация каталога
                  <select className="provider-form-input" value={catalog.auth ?? 'auto'}
                    onChange={e => setCatalog({ ...catalog, auth: e.target.value as ModelCatalogOptions['auth'] })}>
                    <option value="auto">Авто</option>
                    <option value="bearer">Bearer</option>
                    <option value="x-api-key">x-api-key</option>
                    <option value="api-key">api-key</option>
                    <option value="x-goog-api-key">x-goog-api-key</option>
                    <option value="none">Без ключа</option>
                  </select>
                </label>
                {([
                  ['listPath', 'Путь к списку', 'data.models'],
                  ['idField', 'Поле ID модели', 'id'],
                  ['nameField', 'Поле названия', 'display_name']
                ] as const).map(([field, label, example]) => (
                  <label className="provider-form-label" key={field}>{label}
                    <input className="provider-form-input" value={catalog[field] ?? ''} spellCheck={false}
                      placeholder={`Авто · ${example}`} maxLength={256}
                      onChange={e => setCatalog({ ...catalog, [field]: e.target.value })} />
                  </label>
                ))}
              </div>
              <p className="provider-dialog-hint">Оставьте поля пустыми для автоопределения. Вложенные поля указывайте через точку.</p>
              <div className="provider-catalog-fields">
                <label className="provider-form-label">Авторизация чата
                  <select className="provider-form-input" value={chatAuth}
                    onChange={e => setChatAuth(e.target.value as Provider['chatAuth'])}>
                    <option value="bearer">Bearer</option>
                    <option value="x-api-key">x-api-key</option>
                    <option value="api-key">api-key</option>
                    <option value="x-goog-api-key">x-goog-api-key</option>
                    <option value="none">Без ключа</option>
                  </select>
                </label>
                <label className="provider-form-label">Отправка сообщений · POST
                  <input className="provider-form-input" value={chatEndpoint} spellCheck={false}
                    placeholder="/chat/completions" onChange={e => setChatEndpoint(e.target.value)} />
                </label>
              </div>
              <p className="provider-dialog-hint">Для чата нужен API в формате OpenAI Chat Completions. Проверка подключения запрашивает только каталог моделей.</p>
              <div className="provider-chat-options">
                <label className="provider-form-label" htmlFor="provider-chat-body">Дополнительные поля запроса чата · JSON</label>
                <textarea id="provider-chat-body" className="provider-form-input" rows={3} spellCheck={false}
                  placeholder={'{"top_p": 0.9}'} value={chatBody} onChange={e => setChatBody(e.target.value)}
                  aria-invalid={!!bodyError} aria-describedby={bodyError ? 'provider-body-error' : 'provider-body-hint'} />
                {bodyError && <p className="provider-dialog-error" id="provider-body-error" role="alert">{bodyError}</p>}
                <p className="provider-dialog-hint" id="provider-body-hint">Объект до 32 КБ. Поля добавляются к каждому запросу чата. Не вставляйте секреты. Модель, сообщения, инструменты и лимиты задаёт приложение.</p>
                <label className="provider-form-label" htmlFor="provider-json-capability">Поддержка JSON в ответах</label>
                <select id="provider-json-capability" className="provider-form-input" value={jsonCapability}
                  onChange={e => setJsonCapability(e.target.value as Provider['jsonCapability'])}>
                  <option value="unknown">Неизвестно · по инструкции</option>
                  <option value="unsupported">По инструкции · без response_format</option>
                  <option value="object">JSON Object</option>
                  <option value="schema">JSON Schema</option>
                  <option value="strict_schema">JSON Schema · строгая</option>
                </select>
                <p className="provider-dialog-hint">Только для запросов, где приложению нужен JSON. Обычные ответы останутся текстовыми.</p>
              </div>
            </details>
          </section>
        )}
        {!anonymous && !isCodex && (
          <>
            <span className="provider-form-label">
              Ключи API{' '}
              {validKeys.length > 1 && (
                <span className="provider-form-rr-badge">
                  Автопереключение · {validKeys.length}
                </span>
              )}
            </span>
            <div className="provider-keys-list">
              {keys.map((key, i) => (
                <div className="provider-key-row" key={i}>
                  <input
                    className="provider-form-input provider-key-input"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`Ключ API ${i + 1}`}
                    value={key}
                    placeholder={`API key ${i + 1}`}
                    onChange={(e) =>
                      setKeys((old) => old.map((v, n) => (n === i ? e.target.value : v)))
                    }
                  />
                  {keys.length > 1 && (
                    <button
                      type="button"
                      className="provider-key-remove"
                      onClick={() => setKeys((old) => old.filter((_, n) => n !== i))}
                      aria-label={`Удалить ключ ${i + 1}`}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="provider-key-add"
                onClick={() => setKeys((old) => [...old, ''])}
              >
                + Добавить ключ
              </button>
            </div>
          </>
        )}
        {anonymous && (
          <p className="provider-dialog-hint">
            Анонимный доступ без API-ключа. Доступны free-модели.
          </p>
        )}
        {error && error !== bodyError && (
          <p className="provider-dialog-error" role="alert">
            {error}
          </p>
        )}
        {testResult && (
          <p className="provider-dialog-result" role="status">
            {testResult}
          </p>
        )}
        <footer className="provider-form-actions">
          <button className="provider-btn" disabled={busy || !!bodyError} onClick={test}>
            {busy && operation === 'test' ? 'Проверка…' : provider.isCustom ? 'Проверить каталог' : 'Проверить подключение'}
          </button>
          <button className="provider-btn provider-btn--save" disabled={busy || !!bodyError} onClick={save}>
            {busy && operation === 'save' ? 'Сохранение…' : provider.isCustom ? 'Сохранить и загрузить' : 'Сохранить'}
          </button>
          <button className="provider-btn" disabled={busy} onClick={onClose}>
            Отмена
          </button>
        </footer>
      </div>
    </DialogShell>
  )
}
