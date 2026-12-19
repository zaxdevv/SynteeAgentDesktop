export interface ContextSettings {
  // Tool truncation
  toolTruncEnabled: boolean
  toolMaxChars: number

  // Rolling window + summary
  rollingEnabled: boolean
  rollingTriggerPct: number
  rollingKeepFirst: number
  rollingKeepLast: number
  contextLimitTokens: number

  // Token counter
  tokenCounterEnabled: boolean
  /** Load large MCP tool catalogues on demand. */
  deferredMcpTools: boolean

  // Diff journal
  diffJournalEnabled: boolean
  diffJournalLines: number

  // File Map
  fileMapEnabled: boolean
}

export const DEFAULT_CONTEXT_SETTINGS: ContextSettings = {
  toolTruncEnabled: true,
  toolMaxChars: 6000,          // было 8000 — достаточно, outline компенсирует
  rollingEnabled: true,
  rollingTriggerPct: 85,       // авто-компакция на 85% контекста
  rollingKeepFirst: 2,
  rollingKeepLast: 20,         // было 12 — больше свежей истории
  contextLimitTokens: 200_000,
  tokenCounterEnabled: true,
  deferredMcpTools: true,
  diffJournalEnabled: true,
  diffJournalLines: 15,        // было 5 — больше деталей о правках в рабочей памяти
  fileMapEnabled: true,
}
