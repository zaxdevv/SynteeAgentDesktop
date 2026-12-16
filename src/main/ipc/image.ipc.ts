import { ipcMain, BrowserWindow } from 'electron'
import OpenAI from 'openai'
import type Store from 'electron-store'
import type { Provider, ModelParams } from '../../shared/types'
import { getIdentityHeaders } from '../../shared/constants'
import { goGenerationHeaders } from '../../core/ai/opencodeGo'
import { getGatewayAuthToken, forceRefreshGatewayToken } from '../services/gatewayClient'

export interface ImageGenParams {
  prompt: string
  model?: string
  size?: string
  quality?: string
  style?: string
  n?: number
}

export interface ImageGenResult {
  url?: string
  b64?: string
  revisedPrompt?: string
  error?: string
}

export function registerImageIPC(store: Store, _mainWindow: { getWindow: () => BrowserWindow | null }): void {

  ipcMain.handle('image:generate', async (_, params: ImageGenParams): Promise<ImageGenResult> => {
    const providers = store.get('providers', []) as Provider[]
    const imageProviderId = store.get('imageProviderId', '') as string
    const imageModelId = store.get('imageModelId', '') as string
    const modelId = params.model || imageModelId

    if (!imageProviderId) {
      return { error: 'Не настроена модель генерации изображений. Зайдите в Настройки → AI → Модели → Генерация изображений.' }
    }

    const provider = providers.find(p => p.id === imageProviderId)
    if (!provider) {
      return { error: 'Выбранный провайдер генерации изображений не найден. Проверьте Настройки → AI → Модели.' }
    }

    // ── Авторизация ──
    // Syntee-Gateway: JWT аккаунта (как AIClient) — провайдер сидится с пустым
    // apiKey. Остальные провайдеры — статический ключ как раньше.
    const isGateway = provider.id === 'syntee-gateway' || provider.type === 'syntee-gateway'
    let apiKey = provider.apiKeys?.find(k => k.trim()) || provider.apiKey || ''
    let baseURL = provider.baseUrl
    if (isGateway) {
      apiKey = (await getGatewayAuthToken().catch(() => null)) ?? ''
      if (!apiKey) {
        return { error: 'Syntee Gateway: нет активной сессии. Войдите в аккаунт (Настройки → Профиль) и повторите.' }
      }
      if (!baseURL) baseURL = `${(process.env.SYNTEE_API_URL ?? '').replace(/\/$/, '')}/v1`
    } else if (!apiKey) return { error: 'API ключ провайдера не задан' }

    // gpt-image-* принимает только low|medium|high|auto и не поддерживает
    // response_format (всегда b64_json) — дефолтный 'standard' от DALL·E ломает
    // запрос 400-й ошибкой.
    const isGptImage = /^gpt-image/i.test(modelId)
    const rawQuality = params.quality || (store.get('imageDefaultQuality', 'standard') as string)
    const quality = (isGptImage && !['low', 'medium', 'high', 'auto'].includes(rawQuality)
      ? undefined
      : rawQuality) as Parameters<typeof OpenAI.prototype.images.generate>[0]['quality']

    const goHeaders = goGenerationHeaders(baseURL, provider.id, provider.type)
    const doRequest = async (token: string) => {
      const modelParams = store.get('modelParams') as ModelParams | undefined
      const client = new OpenAI({ apiKey: token, baseURL, defaultHeaders: { ...getIdentityHeaders(modelParams?.anonymousUserAgent ?? false), ...goHeaders } })
      const size = (params.size || '1024x1024') as Parameters<typeof client.images.generate>[0]['size']

      return client.images.generate({
        model: modelId,
        prompt: params.prompt,
        n: params.n || 1,
        size,
        quality,
        style: params.style as Parameters<typeof client.images.generate>[0]['style'],
        ...(isGptImage ? {} : { response_format: 'url' as const }),
      })
    }

    try {
      let response: Awaited<ReturnType<typeof doRequest>>
      try {
        response = await doRequest(apiKey)
      } catch (e) {
        // Access-токен мог протухнуть между getGatewayAuthToken и запросом —
        // один форс-рефреш и ретрай (шаблон gateway.ipc.ts gatewayFetch).
        if (isGateway && e instanceof OpenAI.APIError && e.status === 401) {
          const fresh = await forceRefreshGatewayToken().catch(() => null)
          if (fresh) response = await doRequest(fresh)
          else throw e
        } else throw e
      }

      const img = response.data?.[0]
      if (!img) return { error: 'Провайдер не вернул изображение' }
      return {
        url: img.url ?? undefined,
        b64: img.b64_json ?? undefined,
        revisedPrompt: img.revised_prompt ?? undefined,
      }
    } catch (e: unknown) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('image:getSettings', () => {
    return {
      providerId: store.get('imageProviderId', '') as string,
      modelId: store.get('imageModelId', '') as string,
      defaultSize: store.get('imageDefaultSize', '1024x1024') as string,
      defaultQuality: store.get('imageDefaultQuality', 'standard') as string,
    }
  })

  ipcMain.handle('image:setSettings', (_, settings: {
    providerId?: string
    modelId?: string
    defaultSize?: string
    defaultQuality?: string
  }) => {
    if (settings.providerId !== undefined) store.set('imageProviderId', settings.providerId)
    if (settings.modelId !== undefined) store.set('imageModelId', settings.modelId)
    if (settings.defaultSize !== undefined) store.set('imageDefaultSize', settings.defaultSize)
    if (settings.defaultQuality !== undefined) store.set('imageDefaultQuality', settings.defaultQuality)
  })
}
