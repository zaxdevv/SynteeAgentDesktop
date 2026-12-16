import { createHash, randomUUID } from 'node:crypto'
import { CLIENT_USER_AGENT, isOpencodeGo } from '../../shared/constants'
import { currentChatId } from './requestUsage'

/** Opaque and stable across workers and restarts, without retaining a map of chats. */
export function goSessionHeaders(chatId?: string): Record<string, string> {
  const session = chatId
    ? createHash('sha256').update('syntee:opencode-go:').update(chatId).digest('hex').slice(0, 32)
    : randomUUID()
  return { 'User-Agent': CLIENT_USER_AGENT, 'x-opencode-session': session }
}

/** Standalone generation routes outside the text SDK (e.g. image tools). */
export function goGenerationHeaders(baseUrl: string, id?: string, type?: string): Record<string, string> {
  return isOpencodeGo(baseUrl, id, type) ? goSessionHeaders(currentChatId()) : {}
}
