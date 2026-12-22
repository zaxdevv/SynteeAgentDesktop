// ── AI Providers & Models ───────────────────────────────────────────────

import type { SubagentRoleId } from '../subagent-roles'
import { DEFAULT_SUBAGENT_TIMEOUT_MINUTES } from '../subagentTimeout'
import type { LocalInferenceSettings } from '../localInference'

export type ProviderType =
  | 'openai' | 'anthropic' | 'google' | 'groq' | 'cerebras' | 'mistral'
  | 'ollama' | 'cohere' | 'together' | 'fireworks' | 'deepseek'
  | 'lm-studio' | 'llama-cpp'
  | 'xai' | 'voidai' | 'custom'
  | 'opencode' | 'opencode-free' | 'opencode-go'
  | 'openrouter'
  | 'syntee-gateway'
  /** ChatGPT-подписка (Codex OAuth): токен вместо ключа, Responses API на chatgpt.com */
  | 'openai-codex'

/** Only for model discovery. Generation always uses the original API ID and adapter. */
export interface ModelCatalogOptions {
  method?: 'GET' | 'POST'
  auth?: 'auto' | 'bearer' | 'x-api-key' | 'api-key' | 'x-goog-api-key' | 'none'
  body?: string
  listPath?: string
  idField?: string
  nameField?: string
}

export type JsonCapability = 'unsupported' | 'object' | 'schema' | 'strict_schema' | 'unknown'

export interface Provider {
  id: string               // уникальный slug: 'openai', 'my-custom-1'
  type: ProviderType
  name: string             // отображаемое название
  baseUrl: string          // https://api.openai.com/v1
  apiKey: string           // основной ключ (обратная совместимость)
  apiKeys?: string[]       // несколько ключей — round-robin
  rrIndex?: number         // текущий индекс round-robin
  enabled: boolean
  isCustom: boolean
  iconUrl?: string         // для кастомных провайдеров
  lastModelsFetch?: number // timestamp последнего парсинга
  modelsOverride?: string[]// ручные модели добавленные пользователем
  /** Кастомный путь к endpoint /models (например '/v1/models'). По умолчанию '/models'. */
  modelsEndpoint?: string
  modelsCatalog?: ModelCatalogOptions
  /** Optional custom OpenAI-compatible chat route. Never reuse a public catalog's auth implicitly. */
  chatEndpoint?: string
  chatAuth?: Exclude<ModelCatalogOptions['auth'], 'auto'>
  /** Extra Chat Completions fields, never reused for model discovery or authentication. */
  chatBody?: string
  /** Explicit structured-output support of a custom chat endpoint, not a forced response mode. */
  jsonCapability?: JsonCapability
  modelAliases?: Record<string, string>
  /** Провайдер работает без API-ключа (анонимный, шлёт Bearer public). */
  anonymous?: boolean
}

export type ModelCapability = 'vision' | 'video' | 'audio_input' | 'audio_output' | 'tools' | 'reasoning' | 'code' | 'embedding' | 'tts' | 'stt' | 'image_gen'

/** Состояние входа по ChatGPT-подписке (Codex OAuth). */
export interface CodexAuthState {
  connected: boolean
  source: 'oauth' | 'import' | null
  email: string | null
  plan: string | null
  accountId: string | null
  /** ms epoch истечения access-токена (по exp из JWT). */
  expiresAt: number | null
  lastLoginAt: string | null
}

/**
 * Спека режима мышления из каталога models.dev (поле reasoning_options).
 * Для каждой reasoning-модели каталог отдаёт массив контролов её API:
 *   [{ type: 'effort', values: ['low','medium','high','max'] }]
 *   [{ type: 'toggle' }, { type: 'budget_tokens', min: 1024 }]
 *   [] — модель размышляет всегда, управлять нельзя (always-on)
 */
export interface ReasoningOptionSpec {
  type: 'effort' | 'toggle' | 'budget_tokens'
  /** effort: допустимые уровни ('none' = выключено). */
  values?: string[]
  /** budget_tokens: границы бюджета в токенах. */
  min?: number
  max?: number
}

export type ModelSpeed = 'fast' | 'medium' | 'slow'

export interface ModelMeta {
  id: string               // 'gpt-4o', 'claude-3-5-sonnet-20241022'
  providerId: string       // ссылка на Provider.id
  name: string             // красивое название
  contextWindow: number    // в токенах
  inputPrice?: number      // $ за 1M input токенов
  outputPrice?: number     // $ за 1M output токенов
  speed: ModelSpeed
  capabilities: ModelCapability[]
  /** Raw catalog/provider modalities. Undefined = legacy metadata; [] = explicitly none.
   * Metadata describes the model, not endpoint/adapter transport support. */
  inputModalities?: string[]
  outputModalities?: string[]
  description?: string
  isCustom?: boolean       // добавлена пользователем вручную
  displayAlias?: string    // только для интерфейса
  /** Режимы мышления (reasoning_effort) — из /v1/models Syntee-Gateway. */
  reasoning?: { supported: boolean; levels: string[] }
  /** Спеки режимов мышления из каталога models.dev (reasoning_options). */
  reasoningOptions?: ReasoningOptionSpec[]
}

export type ModelRole =
  | 'main'        // основной чат
  | 'fast'        // быстрые ответы, автотайтлы
  | 'vision'      // анализ изображений
  | 'video'       // анализ видео с текстовым ответом (не генерация)
  | 'audio'       // анализ аудио с текстовым ответом (не TTS)
  | 'stt'         // speech-to-text
  | 'tts'         // text-to-speech
  | 'embedding'   // векторный поиск / память
  | 'memory'      // анализ памяти: экстракция фактов/исходов/графа
  | 'summary'     // авто-заголовки чатов
  | 'subagent'    // суб-агенты (generic fallback)
  | 'local-subagent'
  | `local-subagent:${SubagentRoleId}`
  // Per-subagent-role overrides: `subagent:researcher`, `subagent:editor`, ...
  // Пустой modelId в назначении = «не переопределять» (наследуется generic/main).
  | `subagent:${SubagentRoleId}`

export interface ModelAssignment {
  role: ModelRole
  modelId: string
  providerId: string
}

export interface ModelParams {
  systemPrompt: string     // глобальная доп. инструкция (аппендится, не перезаписывает)
  streaming: boolean
  /** Скрывать кастомный User-Agent — SDK шлёт свой стандартный (как обычная openai-либа). */
  anonymousUserAgent?: boolean
}

export type ApprovalMode = 'ask' | 'auto' | 'full'
export type ToolOutputMode = 'compact' | 'normal' | 'detailed'

/**
 * Политика сетевых команд в авто-режиме:
 *   'ask-all' — спрашивать любую сетевую команду (npm install, curl, ssh...)
 *   'smart'   — пропускать пакеты из официальных реестров (npm/pip/winget
 *               без --registry и git-URL), спрашивать произвольные URL и ssh
 *   'off'     — не спрашивать сетевые команды вовсе (dangerous всё равно
 *               ловится классификатором)
 */
export type NetworkPolicy = 'ask-all' | 'smart' | 'off'

/**
 * Гранулярные настройки авто-режима (approvalMode='auto'): какие категории
 * действий всё-таки запрашивают подтверждение. Хранятся в
 * store.agentPermissions.autoMode (глобально) и могут быть переопределены
 * per-project через ProjectPermissionOverride.auto.
 */
export interface AutoModeSettings {
  /** DANGEROUS-уровень (rm -rf, reg add, git push -f...) — спрашивать. */
  askOnDangerous: boolean
  /** WARN-уровень (rm без -r, chmod, schtasks...) — спрашивать. */
  askOnWarn: boolean
  /** git push (без force) — отдельная кнопка от остальных warn. */
  askGitPush: boolean
  /** @deprecated legacy — заменено на networkPolicy (true→smart, false→off). */
  askNetwork?: boolean
  /** Сетевые команды — политика (см. NetworkPolicy). */
  networkPolicy: NetworkPolicy
  /** Файловые тулы (write/edit) и run_command с cwd вне папки проекта. */
  askOutsideWorkdir: boolean
  /** Политика внутренних вызовов TypeScript Code Mode в авто-режиме. */
  codeModePolicy: 'inherit' | 'ask' | 'read-only'
}

export const DEFAULT_AUTO_MODE_SETTINGS: AutoModeSettings = {
  askOnDangerous: true,
  askOnWarn: false,
  askGitPush: true,
  networkPolicy: 'smart',
  askOutsideWorkdir: true,
  codeModePolicy: 'inherit',
}

/** Куда пишет панель настроек защиты: глобальный store или override проекта. */
export type PermissionScope = 'global' | 'project'

/** Scope записи «Всегда разрешать» из диалога подтверждения. */
export type AllowScope = 'session' | 'project' | 'global'

/**
 * Правило allowlist «Всегда разрешать»: команда/путь, не требующие
 * подтверждения в авто-режиме. pattern для run_command — нормализованная
 * команда или шаблон с '*' на конце ('npm install *'); для файловых тулов —
 * точный путь. DANGEROUS-действия allowlist'ом не покрываются.
 */
export interface ApprovalAllowlistEntry {
  tool: string
  pattern: string
  /** 'tool' grants every safe/warn invocation of this exact tool; absent means action-specific. */
  match?: 'action' | 'tool'
  scope: AllowScope
  createdAt: number
}

/**
 * Per-project переопределение разрешений: store.projectPermissions[projectId].
 * Все поля опциональны — незаданные наследуются от глобальных настроек.
 */
export interface ProjectPermissionOverride {
  /** Режим подтверждения только для этого проекта (undefined = как глобально). */
  approvalMode?: ApprovalMode
  /** Переопределение отдельных настроек авто-режима (мерж поверх глобальных). */
  auto?: Partial<AutoModeSettings>
  /** Дополнительные запрещённые пути (мерж с глобальными forbiddenPaths). */
  forbiddenPaths?: string[]
  /** Проектный allowlist «Всегда разрешать» (мерж с глобальным). */
  approvalAllowlist?: ApprovalAllowlistEntry[]
}

export interface AgentSettings {
  approvalMode: ApprovalMode
  maxSteps: number
  toolOutputMode: ToolOutputMode
  enableThinking: boolean
  maxParallelSubAgents: number
  subagentTimeoutMinutes?: number
  localSubagentContextTokens?: number
  localInference?: LocalInferenceSettings
  readFileCache: boolean
  autoMemoryInterval: number
  maxRepeatedToolCalls: number
  maxRepeatedErrors: number
}

// Дефолтные настройки агента. Вынесены в shared, чтобы renderer (SettingsPage)
// мог использовать их для кнопок «восстановить по умолчанию» без IPC-запроса.
// main/ipc/agent.ipc.ts и main/ipc/chat.ipc.ts импортируют отсюда же.
export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  approvalMode: 'ask',
  maxSteps: 50,
  toolOutputMode: 'normal',
  enableThinking: false,
  maxParallelSubAgents: 5,
  subagentTimeoutMinutes: DEFAULT_SUBAGENT_TIMEOUT_MINUTES,
  readFileCache: true,
  autoMemoryInterval: 5,
  maxRepeatedToolCalls: 3,
  maxRepeatedErrors: 2,
}

// IPC channels для провайдеров/моделей
export interface ProviderIPC {
  'providers:getAll': () => Provider[]
  'providers:save': (provider: Provider) => void
  'providers:delete': (id: string) => void
  'providers:restoreGateway': () => void
  'providers:fetchModels': (providerId: string) => { ok: boolean; models: ModelMeta[]; count: number; error: string | null }
  'providers:testKey': (providerId: string, draft?: Provider) => { ok: boolean; count?: number; error?: string }
  'models:getAll': () => ModelMeta[]
  'models:saveCustom': (model: ModelMeta, alias?: string) => void
  'models:setAlias': (providerId: string, modelId: string, name: string) => void
  'models:deleteCustom': (modelId: string, providerId: string) => void
  'models:getAssignments': () => ModelAssignment[]
  'models:setAssignment': (assignment: ModelAssignment) => void
  'models:getParams': () => ModelParams
  'models:setParams': (params: Partial<ModelParams>) => void
}
