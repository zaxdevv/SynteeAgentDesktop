import './AgentPermissionCard.css'

export type AgentPermissionLevel = 'safe' | 'warn' | 'dangerous' | 'blocked'

export interface AgentPermissionCardProps {
  toolName: string
  args: Record<string, unknown>
  dangerLevel: AgentPermissionLevel
  dangerReason?: string
  previewDiff?: string
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    const json = JSON.stringify(value, null, 2)
    return json === undefined ? String(value) : json
  } catch {
    return String(value)
  }
}

function consequenceFor(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'run_command') {
    return 'Будет выполнена команда в рабочем окружении агента.'
  }
  if (toolName === 'write_file' || toolName === 'edit_file') {
    return 'Содержимое файла будет записано или изменено.'
  }
  if (toolName.startsWith('browser_')) {
    return 'Будет выполнено действие во встроенном браузере.'
  }
  if (toolName === 'spawn_agent' || toolName === 'manage_chats') {
    return 'Будет запущен или продолжен отдельный агентский процесс.'
  }
  if (Object.keys(args).length === 0) {
    return 'Инструмент будет вызван без аргументов.'
  }
  return 'Инструмент будет вызван с указанными ниже аргументами.'
}

export default function AgentPermissionCard({
  toolName,
  args,
  dangerLevel,
  dangerReason,
  previewDiff,
}: AgentPermissionCardProps) {
  const entries = Object.entries(args)

  return (
    <section className={`agent-permission-card agent-permission-card--${dangerLevel}`} aria-labelledby="agent-permission-heading">
      <div className="agent-permission-heading" id="agent-permission-heading">Что произойдет</div>
      <p className="agent-permission-consequence">{consequenceFor(toolName, args)}</p>

      <div className="agent-permission-tool">
        <span className="agent-permission-label">Инструмент</span>
        <code className="agent-permission-tool-name">{toolName}</code>
      </div>

      {dangerReason && (
        <p className="agent-permission-reason">{dangerReason}</p>
      )}

      {entries.length > 0 && (
        <dl className="agent-permission-arguments">
          {entries.map(([key, value]) => (
            <div className="agent-permission-argument" key={key}>
              <dt>{key}</dt>
              <dd><code>{formatValue(value)}</code></dd>
            </div>
          ))}
        </dl>
      )}

      {previewDiff !== undefined && previewDiff !== '' && (
        <details className="agent-permission-preview" open>
          <summary>Предпросмотр изменения</summary>
          <pre><code>{previewDiff}</code></pre>
        </details>
      )}
    </section>
  )
}
