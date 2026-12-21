/**
 * McpManager — синглтон в main-процессе.
 *
 * Отвечает за:
 *   - жизненный цикл McpClient-ов (lazy connect, disconnect, reconnect)
 *   - агрегацию тулов активных серверов для конкретного чата
 *   - вызов тулов по имени (mcp__server__tool) с маршрутизацией в нужный клиент
 *   - per-tool состояние (enabled/requireApproval) из store
 *   - push-уведомления в renderer при изменении статуса/тулов
 *
 * Подключение серверов:
 *   - Глобальные включённые серверы прогреваются (warmupGlobalServers) один
 *     раз при старте приложения — в фоне, не блокируя запуск. Так первое
 *     chat:send в любом чате не тратит время на holodный старт stdio-процесса
 *     (например npx резолвит пакет несколько секунд).
 *   - Проектные серверы (из .mcp.json) подключаются лениво при первом
 *     обращении агента к чату этого проекта (getActiveToolsForChat →
 *     ensureConnected), либо по явному запросу из UI.
 *
 * Инкогнито: getActiveToolsForChat возвращает [] (внешние серверы отключены).
 */

import Store from 'electron-store'
import { createHash } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { McpClient } from './McpClient'
import {
  loadAllServers,
  getProjectToolStates,
  getGlobalToolStates,
  defaultToolState,
  saveGlobalServerToFile,
  deleteGlobalServerFromFile,
  saveProjectServerToFile,
} from './mcpConfig'
import { IPC_EVENTS } from '../../shared/constants'
import type {
  McpServerConfig,
  McpServerRuntime,
  McpToolRuntime,
  McpToolState,
  McpConnectionStatus,
  ExtensionScope,
} from '../../shared/types'
import { log } from '../logger'
import { DEFAULT_MCP_TOOL_TIMEOUT_SECONDS, isMcpToolTimeout } from '../../shared/mcpTimeout'
import { McpConnectionScheduler } from './mcpConnectionScheduler'

type McpServerState = { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState>; toolTimeoutSeconds?: number }

export class McpManager {
  /** Не переподключаемся к упавшему серверу чаще, чем раз в это время
   *  (см. ensureConnected) — защита от повторных зависаний на каждый chat:send. */
  private static readonly RECONNECT_COOLDOWN_MS = 60_000
  /** Таймаут для graceful shutdown всех серверов при выходе (мс). */
  private static readonly SHUTDOWN_TIMEOUT_MS = 3_000

  private store: Store
  /** serverId → McpClient. */
  private clients = new Map<string, McpClient>()
  /** serverId → timestamp последней попытки подключения (для cooldown). */
  private lastConnectAttempt = new Map<string, number>()
  /** Серверы, выключенные пока шёл handshake. */
  private disabledServerIds = new Set<string>()
  /** win for push events. */
  private win: BrowserWindow | null = null
  /** Сигнатура последнего глобального конфига для hot-reload. */
  private globalConfigSignature = ''
  private projectServerIds = new Map<string, Set<string>>()
  /** Кэш последних загруженных конфигов (для getAll без перечитывания). */
  private lastConfigs: McpServerConfig[] = []
  /** Флаг shutdown — блокирует новые подключения во время выхода. */
  private isShuttingDown = false
  /** Settles when currently-started lazy handshakes finish/observe shutdown. */
  private pendingConnections = new Set<Promise<McpClient | null>>()
  private pendingConnectionWaiters = new Set<() => void>()
  /** One cancellable, shared connection flight per server. */
  private connectionFlights = new Map<string, { signature: string; config: McpServerConfig; client: McpClient | null; controller: AbortController; promise: Promise<McpClient | null> }>()
  private readonly connectionScheduler = new McpConnectionScheduler(3)
  private clientSignatures = new Map<string, string>()
  private clientDisposals = new Map<string, { client: McpClient; promise: Promise<void> }>()
  private shutdownPromise: Promise<void> | null = null

  constructor(store: Store) {
    this.store = store
  }

  setWindow(win: BrowserWindow | null): void {
    this.win = win
  }

  /**
   * Прогревает (подключает) все включённые глобальные MCP-серверы сразу
   * при старте приложения — в фоне, параллельно, не блокируя запуск main-процесса.
   * Вызывается один раз из main/index.ts после initMcpManager.
   *
   * Без этого первое сообщение в ЛЮБОМ чате синхронно ждало холодного старта
   * stdio-процесса (npx резолвит пакет несколько секунд при первом запуске)
   * прямо внутри chat:send — весь UI казался "зависшим".
   */
  warmupGlobalServers(): void {
    const configs = loadAllServers(this.store).filter(c => c.source === 'global')
    this.globalConfigSignature = this.configSignature(configs)
    for (const config of configs) {
      if (!this.getServerEnabled(config)) continue
      this.startConnection(config, 'background').catch(error => {
        log('[MCP] warmup connect failed:', config.name, error instanceof Error ? error.message : String(error))
      })
    }
  }

  /** Подхватывает изменения ~/.syntee/mcp.json без перезапуска приложения. */
  reloadGlobalServers(): void {
    const configs = loadAllServers(this.store).filter(c => c.source === 'global')
    const signature = this.configSignature(configs)
    if (signature === this.globalConfigSignature) return
    this.globalConfigSignature = signature
    const configsById = new Map(configs.map(config => [config.id, config]))
    for (const [serverId, flight] of this.connectionFlights) {
      const config = configsById.get(serverId)
      if (!serverId.startsWith('global:') || (config && this.getServerEnabled(config)
        && this.getConfigSignature(config) === flight.signature)) continue
      flight.controller.abort(new Error('Global MCP configuration changed'))
    }
    for (const [serverId, client] of this.clients) {
      if (!serverId.startsWith('global:')) continue
      const config = configsById.get(serverId)
      if (config && this.getServerEnabled(config) && this.clientSignatures.get(serverId) === this.getConfigSignature(config)) continue
      void this.removeClient(serverId, client, new Error('Global MCP configuration changed')).catch(error => {
        log('[MCP] changed global server cleanup failed:', serverId, error instanceof Error ? error.message : String(error))
      })
    }
    for (const config of configs) {
      if (!this.getServerEnabled(config)) {
        const client = this.clients.get(config.id)
        if (client) void this.removeClient(config.id, client, new Error('MCP server disabled'))
        continue
      }
      this.lastConnectAttempt.delete(config.id)
      this.startConnection(config, 'background').catch(error => {
        log('[MCP] reloadGlobalServers connect failed:', config.name, error instanceof Error ? error.message : String(error))
      })
    }
    this.emitServersChanged()
  }

  private getConfigSignature(config: McpServerConfig): string {
    const entries = (record?: Record<string, string>) => record && Object.keys(record).sort().map(key => [key, record[key]])
    return createHash('sha256').update(JSON.stringify([
      config.id, config.name, config.projectId, config.transport, config.command,
      config.args, entries(config.env), config.url, entries(config.headers),
    ])).digest('hex')
  }

  private configSignature(configs: McpServerConfig[]): string {
    return createHash('sha256').update(configs.map(config => this.getConfigSignature(config)).join(':')).digest('hex')
  }

  /** Загружает все конфиги серверов (глобальные + проектные). */
  private loadConfigs(projectWorkdir?: string, projectId?: string): McpServerConfig[] {
    this.lastConfigs = loadAllServers(this.store, projectWorkdir, projectId)
    return this.lastConfigs
  }

  /**
   * Перечитывает .mcp.json для проекта и синхронизирует подключение с enabled.
   * Вызывается extensionsWatcher'ом при изменении файла.
   */
  reloadProjectServers(workdir: string, projectId?: string): void {
    if (this.isShuttingDown) return
    const configs = this.loadConfigs(workdir, projectId).filter(config => config.source === 'project')
    const projectKey = projectId ?? workdir
    const next = new Map(configs.map(config => [config.id, config]))
    const previous = new Set(this.projectServerIds.get(projectKey) ?? [])
    for (const [id, client] of this.clients) {
      if (client.config.source === 'project' && client.config.projectId === projectId) previous.add(id)
    }
    for (const [id, flight] of this.connectionFlights) {
      if (flight.config.source === 'project' && flight.config.projectId === projectId) previous.add(id)
    }
    for (const id of previous) {
      const config = next.get(id)
      const signature = config ? this.getConfigSignature(config) : undefined
      const flight = this.connectionFlights.get(id)
      if (!config || !this.getServerEnabled(config)
        || (flight && flight.signature !== signature)
        || (this.clientSignatures.has(id) && this.clientSignatures.get(id) !== signature)) {
        void this.disconnect(id).catch(error => log('[MCP] project server cleanup failed:', id, error instanceof Error ? error.message : String(error)))
      }
    }
    this.projectServerIds.set(projectKey, new Set(next.keys()))
    for (const config of configs) {
      if (!this.getServerEnabled(config)) continue
      this.startConnection(config, 'background').catch(error => {
        log('[MCP] reloadProjectServers connect failed:', config.name, error instanceof Error ? error.message : String(error))
      })
    }
    this.emitServersChanged(projectId)
    for (const config of configs) {
      const client = this.clients.get(config.id)
      this.emitStatus(config.id, this.getServerEnabled(config) ? (client?.status ?? 'disconnected') : 'disconnected', client?.error)
    }
  }

  /** Push: список серверов изменился (новые/удалённые из .mcp.json). */
  private emitServersChanged(projectId?: string): void {
    this.win?.webContents.send(IPC_EVENTS.MCP_SERVERS_CHANGED, { projectId })
  }

  /**
   * Возвращает все серверы с runtime-состоянием (для UI popover).
   * Перечитывает .mcp.json с диска каждый выз (дешево).
   */
  getAllServers(opts: { projectWorkdir?: string; projectId?: string } = {}): McpServerRuntime[] {
    const configs = this.loadConfigs(opts.projectWorkdir, opts.projectId)
    return configs.map(c => {
      const enabled = this.getServerEnabled(c)
      const client = this.clients.get(c.id)
      const tools = enabled ? (client?.tools ?? []) : []
      const toolStates = this.getToolStatesForServer(c)
      return {
        ...c,
        enabled,
        toolTimeoutSeconds: this.getToolTimeout(c),
        scope: this.getServerScope(c),
        // enabled — policy, status — runtime. Если policy выключена,
        // UI всегда показывает disconnected даже при запоздавшем событии SDK.
        status: enabled ? (client?.status ?? 'disconnected') : 'disconnected',
        error: enabled ? client?.error : undefined,
        tools,
        toolStates,
        connectStartedAt: enabled ? client?.connectStartedAt : undefined,
        logs: client?.logs ?? [],
      }
    })
  }

  private getToolTimeout(config: McpServerConfig): number {
    const value = config.source === 'project' && config.projectId
      ? (this.store.get('mcpProjectState') as Record<string, Record<string, McpServerState>> | undefined)?.[config.projectId]?.[config.name]?.toolTimeoutSeconds
      : (this.store.get('mcpGlobalState') as Record<string, McpServerState> | undefined)?.[config.name]?.toolTimeoutSeconds
    return isMcpToolTimeout(value) ? value : DEFAULT_MCP_TOOL_TIMEOUT_SECONDS
  }

  setToolTimeout(config: McpServerConfig, seconds: number): void {
    if (!isMcpToolTimeout(seconds)) throw new RangeError('Invalid MCP tool timeout')
    if (config.source === 'project' && config.projectId) {
      const all = (this.store.get('mcpProjectState') as Record<string, Record<string, McpServerState>> | undefined) ?? {}
      const project = all[config.projectId] ?? {}
      this.store.set('mcpProjectState', {
        ...all,
        [config.projectId]: { ...project, [config.name]: { ...project[config.name], toolTimeoutSeconds: seconds } },
      })
    } else {
      const all = (this.store.get('mcpGlobalState') as Record<string, McpServerState> | undefined) ?? {}
      this.store.set('mcpGlobalState', { ...all, [config.name]: { ...all[config.name], toolTimeoutSeconds: seconds } })
    }
  }

  /** enabled сервера (глобальный тумблер). */
  private getServerEnabled(config: McpServerConfig): boolean {
    if (config.source === 'project' && config.projectId) {
      const state = (this.store.get('mcpProjectState') as Record<string, { enabled?: boolean }> | undefined) ?? {}
      // По умолчанию проектные включены (явное opt-out)
      return state[config.projectId]?.[config.name]?.enabled ?? true
    }
    // Глобальные: по умолчанию включены (явное opt-out через mcpGlobalState)
    const globalState = (this.store.get('mcpGlobalState') as Record<string, { enabled?: boolean }> | undefined) ?? {}
    return globalState[config.name]?.enabled ?? true
  }

  /** scope сервера. */
  private getServerScope(config: McpServerConfig): ExtensionScope {
    if (config.source === 'project' && config.projectId) {
      const state = (this.store.get('mcpProjectState') as Record<string, { scope?: ExtensionScope }> | undefined) ?? {}
      return state[config.projectId]?.[config.name]?.scope ?? { type: 'projects', projectIds: [config.projectId] }
    }
    const globalState = (this.store.get('mcpGlobalState') as Record<string, { scope?: ExtensionScope }> | undefined) ?? {}
    return globalState[config.name]?.scope ?? { type: 'global' }
  }

  /** Per-tool состояние сервера (по полному имени тула). */
  private getToolStatesForServer(config: McpServerConfig): Record<string, McpToolState> {
    if (config.source === 'project' && config.projectId) {
      return getProjectToolStates(this.store, config.projectId, config.name)
    }
    return getGlobalToolStates(this.store, config.name)
  }

  /** Сохраняет per-tool состояние для сервера. */
  setToolState(config: McpServerConfig, toolFullName: string, state: McpToolState): void {
    if (config.source === 'project' && config.projectId) {
      const all = (this.store.get('mcpProjectState') as Record<string, Record<string, { toolStates?: Record<string, McpToolState>; scope?: ExtensionScope; enabled?: boolean }>> | undefined) ?? {}
      if (!all[config.projectId]) all[config.projectId] = {}
      if (!all[config.projectId][config.name]) all[config.projectId][config.name] = {}
      if (!all[config.projectId][config.name].toolStates) all[config.projectId][config.name].toolStates = {}
      all[config.projectId][config.name].toolStates![toolFullName] = state
      this.store.set('mcpProjectState', all)
    } else {
      const all = (this.store.get('mcpGlobalState') as Record<string, { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState> }> | undefined) ?? {}
      if (!all[config.name]) all[config.name] = {}
      if (!all[config.name].toolStates) all[config.name].toolStates = {}
      all[config.name].toolStates![toolFullName] = state
      this.store.set('mcpGlobalState', all)
    }
  }

  /** Массово переключает подтверждение для всех известных тулов сервера. */
  setServerToolApproval(config: McpServerConfig, toolNames: string[], requireApproval: boolean): void {
    const states = this.getToolStatesForServer(config)
    const updated: Record<string, McpToolState> = { ...states }
    const names = new Set([...toolNames, ...Object.keys(states)])
    for (const name of names) {
      const current = states[name] ?? defaultToolState()
      updated[name] = { ...current, requireApproval }
    }

    if (config.source === 'project' && config.projectId) {
      const all = (this.store.get('mcpProjectState') as Record<string, Record<string, { toolStates?: Record<string, McpToolState>; scope?: ExtensionScope; enabled?: boolean }>> | undefined) ?? {}
      if (!all[config.projectId]) all[config.projectId] = {}
      if (!all[config.projectId][config.name]) all[config.projectId][config.name] = {}
      all[config.projectId][config.name].toolStates = updated
      this.store.set('mcpProjectState', all)
    } else {
      const all = (this.store.get('mcpGlobalState') as Record<string, { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState> }> | undefined) ?? {}
      if (!all[config.name]) all[config.name] = {}
      all[config.name].toolStates = updated
      this.store.set('mcpGlobalState', all)
    }
  }

  /** Сохраняет enabled для сервера. */
  setServerEnabled(config: McpServerConfig, enabled: boolean): void {
    if (enabled) this.disabledServerIds.delete(config.id)
    else this.disabledServerIds.add(config.id)
    if (config.source === 'project' && config.projectId) {
      const all = (this.store.get('mcpProjectState') as Record<string, Record<string, { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState> }>> | undefined) ?? {}
      if (!all[config.projectId]) all[config.projectId] = {}
      if (!all[config.projectId][config.name]) all[config.projectId][config.name] = {}
      all[config.projectId][config.name].enabled = enabled
      this.store.set('mcpProjectState', all)
    } else {
      const all = (this.store.get('mcpGlobalState') as Record<string, { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState> }> | undefined) ?? {}
      if (!all[config.name]) all[config.name] = {}
      all[config.name].enabled = enabled
      this.store.set('mcpGlobalState', all)
    }
    if (!enabled) {
      void this.stopConnection(config.id, new Error('MCP server disabled')).catch(error => {
        log('[MCP] disable cleanup failed:', config.name, error instanceof Error ? error.message : String(error))
      })
    } else {
      // Включили — запускаем подключение в фоне (fire-and-forget), чтобы
      // статус/логи обновились сразу, а не при следующем chat:send.Cooldown не
      // сработает: при выключении клиент удалён из this.clients, поэтому
      // ensureConnected создаст новый и подключится без задержки.
      this.ensureConnected(config).catch(e => {
        log('[MCP] enable connect failed:', config.name, (e as Error).message)
      })
    }
  }

  /** Сохраняет scope для сервера. */
  setServerScope(config: McpServerConfig, scope: ExtensionScope): void {
    if (config.source === 'project' && config.projectId) {
      const all = (this.store.get('mcpProjectState') as Record<string, Record<string, { scope?: ExtensionScope; enabled?: boolean; toolStates?: Record<string, McpToolState> }>> | undefined) ?? {}
      if (!all[config.projectId]) all[config.projectId] = {}
      if (!all[config.projectId][config.name]) all[config.projectId][config.name] = {}
      all[config.projectId][config.name].scope = scope
      this.store.set('mcpProjectState', all)
    } else {
      const all = (this.store.get('mcpGlobalState') as Record<string, { enabled?: boolean; scope?: ExtensionScope; toolStates?: Record<string, McpToolState> }> | undefined) ?? {}
      if (!all[config.name]) all[config.name] = {}
      all[config.name].scope = scope
      this.store.set('mcpGlobalState', all)
    }
  }

  // ── CRUD глобальных серверов (файл ~/.syntee/mcp.json) ─────────────────────

  saveGlobalServer(config: McpServerConfig): void {
    saveGlobalServerToFile({ ...config, source: 'global' })
    // Форма в UI и агент могут добавить сервер напрямую в файл —
    // подключаем его сразу, не дожидаясь следующего polling/перезапуска.
    this.globalConfigSignature = ''
    this.reloadGlobalServers()
  }

  /** Удаляет глобальный сервер. Принимает id (`global:{name}`) или имя. */
  deleteGlobalServer(id: string): void {
    const name = id.startsWith('global:') ? id.slice('global:'.length) : id
    deleteGlobalServerFromFile(name)
    void this.stopConnection(id, new Error('Global MCP server removed')).catch(error => {
      log('[MCP] delete global server cleanup failed:', name, error instanceof Error ? error.message : String(error))
    })
    this.globalConfigSignature = ''
    this.reloadGlobalServers()
    // Чистим runtime-состояние
    const all = (this.store.get('mcpGlobalState') as Record<string, unknown> | undefined) ?? {}
    delete all[name]
    this.store.set('mcpGlobalState', all)
  }

  // ── Подключение ───────────────────────────────────────────────────────────

  /** Явное подключение (из UI); выключенный сервер остаётся отключённым. */
  async connect(serverId: string): Promise<void> {
    const config = this.lastConfigs.find(c => c.id === serverId)
    if (!config || !this.getServerEnabled(config)) return
    await this.ensureConnected(config)
  }

  /** Переподключение: выключенный сервер остаётся отключённым. */
  async reconnect(serverId: string): Promise<void> {
    const config = this.lastConfigs.find(c => c.id === serverId)
    if (!config || !this.getServerEnabled(config)) {
      await this.disconnect(serverId)
      return
    }
    await this.stopConnection(serverId, new Error('MCP reconnect requested'))
    this.lastConnectAttempt.delete(serverId)
    await this.startConnection(config, 'interactive')
  }

  /** Отключение. */
  async disconnect(serverId: string): Promise<void> {
    await this.stopConnection(serverId, new Error('MCP disconnect requested'))
  }

  /**
   * Отключение всех серверов (shutdown при выходе из приложения).
   * Устанавливает флаг isShuttingDown для блокировки новых подключений,
   * отключает все активные клиенты с таймаутом SHUTDOWN_TIMEOUT_MS.
   * Безопасно вызывать многократно (идемпотентен).
   */
  disconnectAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.isShuttingDown = true
    for (const flight of this.connectionFlights.values()) flight.controller.abort(new Error('MCP application shutdown'))
    const clients = [...this.clients.entries()]
    const operation = (async (): Promise<void> => {
      const closing = clients.map(async ([serverId, client]) => {
        try { await client.disconnect() }
        catch (error) { log('[McpManager] disconnectAll: failed to disconnect %s: %s', serverId, error instanceof Error ? error.message : String(error)) }
      })
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled([...closing, ...this.pendingConnections]),
          new Promise<void>(resolve => {
            timeout = setTimeout(() => {
              log('[McpManager] disconnectAll: timeout reached, forcing cleanup')
              resolve()
            }, McpManager.SHUTDOWN_TIMEOUT_MS)
          }),
        ])
      } finally {
        if (timeout) clearTimeout(timeout)
        this.clients.clear()
        this.clientSignatures.clear()
        this.lastConnectAttempt.clear()
      }
    })()
    this.shutdownPromise = operation
    void operation.finally(() => {
      if (this.shutdownPromise === operation) this.shutdownPromise = null
    }).catch(error => log('[McpManager] shutdown cleanup failed:', error instanceof Error ? error.message : String(error)))
    return operation
  }

  private removeClient(serverId: string, client: McpClient, reason: Error): Promise<void> {
    if (this.clients.get(serverId) === client) {
      this.clients.delete(serverId)
      this.clientSignatures.delete(serverId)
    }
    const flight = this.connectionFlights.get(serverId)
    if (flight?.client === client) flight.controller.abort(reason)
    const existing = this.clientDisposals.get(serverId)
    if (existing?.client === client) return existing.promise
    const disposal = client.disconnect().finally(() => {
      if (this.clientDisposals.get(serverId)?.client === client) this.clientDisposals.delete(serverId)
      this.emitStatus(serverId, 'disconnected')
    })
    this.clientDisposals.set(serverId, { client, promise: disposal })
    return disposal
  }

  private startConnection(config: McpServerConfig, priority: 'interactive' | 'background'): Promise<McpClient | null> {
    if (this.isShuttingDown || this.disabledServerIds.has(config.id) || !this.getServerEnabled(config)) return Promise.resolve(null)
    const signature = this.getConfigSignature(config)
    const connected = this.clients.get(config.id)
    if (connected?.status === 'connected' && this.clientSignatures.get(config.id) === signature) return Promise.resolve(connected)
    const current = this.connectionFlights.get(config.id)
    if (current?.signature === signature && !current.controller.signal.aborted) {
      if (priority === 'interactive') this.connectionScheduler.promote(current.controller.signal)
      return current.promise
    }
    if (current) current.controller.abort(new Error('MCP configuration changed'))
    let disposal = this.clientDisposals.get(config.id)?.promise
    if (connected) disposal = this.removeClient(config.id, connected, new Error('MCP configuration changed'))

    const controller = new AbortController()
    const flight = { signature, config, client: null as McpClient | null, controller, promise: Promise.resolve(null) as Promise<McpClient | null> }
    const connecting = this.connectionScheduler.run(async () => {
      if (disposal) await disposal
      if (controller.signal.aborted || this.isShuttingDown || this.disabledServerIds.has(config.id) || !this.getServerEnabled(config)) return null
      const client = new McpClient(config)
      flight.client = client
      client.onStatusChange = (status, error) => { if (this.clients.get(config.id) === client) this.emitStatus(config.id, status, error) }
      client.onToolsChange = () => { if (this.clients.get(config.id) === client) this.emitToolsUpdated(config.id) }
      client.onLogChange = () => { if (this.clients.get(config.id) === client) this.emitLogs(config.id) }
      this.clients.set(config.id, client)
      this.clientSignatures.set(config.id, signature)
      this.lastConnectAttempt.set(config.id, Date.now())
      await client.connect({ signal: controller.signal })
      if (controller.signal.aborted || this.isShuttingDown || this.disabledServerIds.has(config.id) || !this.getServerEnabled(config)) {
        if (this.clients.get(config.id) === client) {
          this.clients.delete(config.id)
          this.clientSignatures.delete(config.id)
        }
        await client.disconnect()
        this.emitStatus(config.id, 'disconnected')
        return null
      }
      return client
    }, controller.signal, priority).catch(error => {
      if (controller.signal.aborted) return null
      throw error
    })
    flight.promise = connecting
    this.connectionFlights.set(config.id, flight)
    this.pendingConnections.add(connecting)
    void connecting.finally(() => {
      if (this.connectionFlights.get(config.id) === flight) this.connectionFlights.delete(config.id)
      this.pendingConnections.delete(connecting)
      for (const notify of this.pendingConnectionWaiters) notify()
      this.pendingConnectionWaiters.clear()
    }).catch(error => log('[MCP] connection cleanup failed:', config.name, error instanceof Error ? error.message : String(error)))
    return connecting
  }

  private async stopConnection(serverId: string, reason: Error): Promise<void> {
    const flight = this.connectionFlights.get(serverId)
    if (flight) flight.controller.abort(reason)
    const client = this.clients.get(serverId)
    if (client) await this.removeClient(serverId, client, reason)
    if (flight) await flight.promise
    else if (!client) this.emitStatus(serverId, 'disconnected')
  }

  /** Lazy-подключение: создаёт клиент если нет, подключает. */
  private async ensureConnected(config: McpServerConfig): Promise<McpClient | null> {
    if (this.isShuttingDown || this.disabledServerIds.has(config.id) || !this.getServerEnabled(config)) return null
    const signature = this.getConfigSignature(config)
    const client = this.clients.get(config.id)
    if (client?.status === 'connected' && this.clientSignatures.get(config.id) === signature) return client
    const flight = this.connectionFlights.get(config.id)
    if (flight?.signature === signature && !flight.controller.signal.aborted) return flight.promise
    if (client?.status === 'error') {
      const lastAttempt = this.lastConnectAttempt.get(config.id) ?? 0
      if (Date.now() - lastAttempt < McpManager.RECONNECT_COOLDOWN_MS) return null
    }
    return this.startConnection(config, 'interactive')
  }

  // ── Агрегация тулов для чата ──────────────────────────────────────────────

  /**
   * Возвращает активные тулы MCP для конкретного чата — для передачи агенту.
   * Учитывает: enabled сервера, scope, incognito, per-tool enabled.
   *
   * НИКОГДА не блокирует и не ждёт подключения — это вызывается синхронно
   * внутри chat:send ПЕРЕД тем, как IPC-хендлер возвращает результат
   * в renderer, а renderer показывает user-сообщение и открывает live-стрим
   * только ПОСЛЕ resolve этого промиса (см. ChatPage.handleSend). Раньше
   * здесь был `await this.ensureConnected(config)` для каждого сервера —
   * если сервер не был подключён (холодный старт npx, зависший процесс),
   * ВСЁ сообщение зависало на десятки секунд: пользователь не видел ни
   * своё сообщение, ни индикатор набора, ни возможность отменить —
   * выглядело как "приложение сломалось".
   *
   * Теперь: уже подключённые серверы используются мгновенно; неподключённые
   * просто пропускаются в ЭТОМ запросе (их тулы недоступны прямо сейчас),
   * а подключение запускается в фоне (fire-and-forget) — к следующему
   * сообщению сервер уже может быть готов.
   */
  getActiveToolsForChat(opts: {
    projectWorkdir?: string
    projectId?: string
    isIncognito?: boolean
  }): McpToolRuntime[] {
    if (opts.isIncognito) return []
    const configs = this.loadConfigs(opts.projectWorkdir, opts.projectId)
    const out: McpToolRuntime[] = []
    const publishedNames = new Set<string>()
    for (const config of configs) {
      if (!this.getServerEnabled(config)) continue
      const scope = this.getServerScope(config)
      const applies = this.scopeApplies(scope, opts.projectId)
      log('[MCP] getActiveToolsForChat:', config.name, 'scope:', JSON.stringify(scope), 'projectId:', opts.projectId ?? '(none)', 'applies:', applies)
      if (!applies) continue
      const client = this.clients.get(config.id)
      if (client && client.status === 'connected') {
        const toolStates = this.getToolStatesForServer(config)
        for (const tool of client.tools) {
          const state = toolStates[tool.name] ?? defaultToolState()
          if (!state.enabled || publishedNames.has(tool.name)) continue
          publishedNames.add(tool.name)
          out.push(tool)
        }
      } else {
        // Не подключён (или ещё коннектится/упал) — не ждём. Запускаем/
        // продолжаем подключение в фоне для будущих сообщений.
        this.ensureConnected(config).catch(error => {
          log('[MCP] lazy connect failed:', config.name, error instanceof Error ? error.message : String(error))
        })
      }
    }
    return out
  }

  /** Проверяет, нужно ли подтверждение для тулза MCP. */
  requiresApproval(config: McpServerConfig, toolFullName: string): boolean {
    const states = this.getToolStatesForServer(config)
    const state = states[toolFullName] ?? defaultToolState()
    return state.requireApproval
  }

  /**
   * Вызов тулза по имени. Маршрутизация: mcp__serverName__toolName → клиент.
   * serverName извлекается из имени (после mcp__).
   */
  async callToolByName(
    fullToolName: string,
    args: Record<string, unknown>,
    opts: { projectWorkdir?: string; projectId?: string; serverId?: string; signal?: AbortSignal },
  ): Promise<{ success: boolean; output: string; error?: string }> {
    // Парсим mcp__serverName__toolName. ServerName после sanitize может
    // содержать подчёркивания (напр. `dolphin-browser` → `dolphin_browser`),
    // поэтому regex `[^_]+` обламывается — используем indexOf('__') как
    // extractMcpServerName в Agent.ts. Сервер = до ПЕРВОГО `__`, тул = после.
    if (!fullToolName.startsWith('mcp__')) {
      return { success: false, output: '', error: `Некорректное имя MCP-тула: ${fullToolName}` }
    }
    const rest = fullToolName.slice(5) // убираем 'mcp__'
    const firstSep = rest.indexOf('__')
    if (firstSep === -1) {
      return { success: false, output: '', error: `Некорректное имя MCP-тула: ${fullToolName}` }
    }
    const serverNameRaw = rest.slice(0, firstSep)
    const toolShortName = rest.slice(firstSep + 2)
    const configs = this.loadConfigs(opts.projectWorkdir, opts.projectId)
    // Находим сервер по sanitized-имени (как формирует McpClient).
    const sanitize = (n: string) => n.replace(/[^A-Za-z0-9_]/g, '_')
    const config = configs.find(c => sanitize(c.name) === serverNameRaw && (!opts.serverId || c.id === opts.serverId))
    if (!config) {
      return { success: false, output: '', error: `MCP-сервер не найден для тула ${fullToolName}` }
    }
    if (!this.getServerEnabled(config)) {
      return { success: false, output: '', error: `MCP-сервер ${config.name} выключен` }
    }
    if (!this.scopeApplies(this.getServerScope(config), opts.projectId)) {
      return { success: false, output: '', error: `MCP-сервер ${config.name} недоступен в этом проекте` }
    }
    const toolStates = this.getToolStatesForServer(config)
    const toolState = toolStates[fullToolName] ?? defaultToolState()
    if (!toolState.enabled) {
      return { success: false, output: '', error: `MCP-тул ${fullToolName} выключен` }
    }
    opts.signal?.throwIfAborted()
    const client = await this.ensureConnected(config)
    opts.signal?.throwIfAborted()
    if (!client || client.status !== 'connected') {
      return { success: false, output: '', error: `MCP-сервер ${config.name} не подключён` }
    }
    return client.callTool(toolShortName, args, this.getToolTimeout(config), opts.signal)
  }

  /**
   * Применимо ли расширение к данному чату по scope.
   * - global → всегда да
   * - projects → да если projectId в списке projectIds
   * Public — используется buildExtensionsReport в chat.ipc.ts.
   */
  isScopeApplicable(scope: ExtensionScope, projectId?: string): boolean {
    return this.scopeApplies(scope, projectId)
  }

  private scopeApplies(scope: ExtensionScope, projectId?: string): boolean {
    if (scope.type === 'global') return true
    if (!projectId || !scope.projectIds?.length) return false
    return scope.projectIds.includes(projectId)
  }

  // ── Push events в renderer ────────────────────────────────────────────────

  /**
   * Прямая установка MCP-сервера из маркетплейса — БЕЗ агента.
   * Пишет конфиг в ~/.syntee/mcp.json (global) или {workdir}/.mcp.json (project),
   * затем запускает подключение в фоне (fire-and-forget).
   *
   * Возвращает { ok, serverName, error? }. UI после вызова делает reloadMcp()
   * и сервер появляется в списке со статусом 'connecting', а push-событие
   * mcp:status обновит его до 'connected' или 'error'.
   *
   * @param params — конфиг сервера (name, transport, command/args/env или url/headers)
   * @param scope  — 'global' или { workdir } для проектной установки
   */
  installDirect(
    params: {
      name: string
      transport: 'stdio' | 'sse' | 'streamable-http'
      command?: string
      args?: string[]
      env?: Record<string, string>
      url?: string
      headers?: Record<string, string>
    },
    scope: 'global' | { workdir: string },
  ): { ok: boolean; serverName: string; error?: string } {
    const serverName = params.name.trim()
    if (!serverName) return { ok: false, serverName: '', error: 'Имя сервера обязательно' }

    const config: McpServerConfig = {
      id: scope === 'global' ? `global:${serverName}` : `project:${serverName}`,
      name: serverName,
      transport: params.transport,
      command: params.command,
      args: params.args,
      env: params.env,
      url: params.url,
      headers: params.headers,
      enabled: true,
      scope: scope === 'global' ? { type: 'global' } : { type: 'projects', projectIds: [] },
      source: scope === 'global' ? 'global' : 'project',
    }

    try {
      if (scope === 'global') {
        saveGlobalServerToFile(config)
      } else {
        saveProjectServerToFile(config, scope.workdir)
      }
    } catch (e) {
      return { ok: false, serverName, error: `Не удалось записать конфиг: ${(e as Error).message}` }
    }

    // Инвалидируем кэш конфигов чтобы новый сервер подхватился
    this.lastConfigs = loadAllServers(this.store, scope === 'global' ? undefined : scope.workdir)

    // Запускаем подключение в фоне — не блокируем IPC-ответ.
    const targetConfig = this.lastConfigs.find(c => c.name === serverName && c.source === config.source)
    if (targetConfig) {
      this.ensureConnected(targetConfig).catch(e => {
        log('[MCP] installDirect connect failed:', serverName, (e as Error).message)
      })
    }

    return { ok: true, serverName }
  }

  private emitStatus(serverId: string, status: McpConnectionStatus, error?: string): void {
    const client = this.clients.get(serverId)
    log('[MCP] emitStatus:', serverId, status, error ?? '')
    this.win?.webContents.send(IPC_EVENTS.MCP_STATUS, {
      serverId,
      status,
      error,
      connectStartedAt: client?.connectStartedAt,
      // Логи шлём вместе со статусом — при смене статуса (особенно error/connected)
      // UI получает актуальный журнал сразу, без отдельного mcp:logs-круга.
      logs: client?.logs ?? [],
    })
  }

  private emitToolsUpdated(serverId: string): void {
    const client = this.clients.get(serverId)
    this.win?.webContents.send(IPC_EVENTS.MCP_TOOLS_UPDATED, {
      serverId,
      tools: client?.tools ?? [],
    })
  }

  /** Push обновления журнала подключения (вызывается McpClient.onLogChange с троттлом). */
  private emitLogs(serverId: string): void {
    const client = this.clients.get(serverId)
    if (!client) return
    this.win?.webContents.send(IPC_EVENTS.MCP_LOGS, {
      serverId,
      logs: client.logs,
    })
  }
}

// ── Синглтон ────────────────────────────────────────────────────────────────

let mcpManagerInstance: McpManager | null = null

export function initMcpManager(store: Store): McpManager {
  mcpManagerInstance = new McpManager(store)
  return mcpManagerInstance
}

export function getMcpManager(): McpManager {
  if (!mcpManagerInstance) {
    throw new Error('McpManager не инициализирован. Вызови initMcpManager() в main.')
  }
  return mcpManagerInstance
}
