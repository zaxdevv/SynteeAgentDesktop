export const SUBAGENT_TIMEOUT_OPTIONS = [0, 15, 30, 60, 120, 240, 480, 1440] as const
export const DEFAULT_SUBAGENT_TIMEOUT_MINUTES = 0

export function resolveSubagentTimeoutMinutes(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440
    ? value
    : DEFAULT_SUBAGENT_TIMEOUT_MINUTES
}
