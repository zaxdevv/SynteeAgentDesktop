import { app, ipcMain } from 'electron'
import {
  getAssistantsSettings, updateAssistantsSettings,
  getAssistantLog, pruneAssistantLog,
  downloadAndStart, getAgentStats,
} from '../assistants/bridge'
import { localModels } from '../localModels/LocalModelManager'
import { assessAssistantHardware } from '../assistants/hardware'
import type { AssistantRuntimeStatus, AssistantsSettings, PersistenceCheckpointStatus } from '../../shared/assistants'
import { decisionClient } from '../assistants/decisionClient'
import { getPersistenceRecovery } from './persistenceRecovery'

export function registerAssistantsIPC(): void {
  ipcMain.handle('assistants:getDecisionStatus', () => decisionClient.getStatus())
  ipcMain.handle('assistants:testDecision', (_, settings?: unknown) =>
    decisionClient.test(settings ?? getAssistantsSettings().decision))
  ipcMain.handle('assistants:getSettings', () => getAssistantsSettings())
  ipcMain.handle('assistants:getPersistenceCheckpoint', async (_, chatId: unknown): Promise<PersistenceCheckpointStatus | null> => {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 200) return null
    const settings = getAssistantsSettings()
    if (!settings.enabled || !settings.persistenceMode?.enabled) return null
    return (await getPersistenceRecovery(app.getPath('userData'), chatId, settings.persistenceMode))?.info ?? null
  })

  ipcMain.handle('assistants:updateSettings', (_, patch: Partial<AssistantsSettings>) => {
    return updateAssistantsSettings(patch)
  })

  ipcMain.handle('assistants:getLog', (_, since?: number, limit?: number) => {
    pruneAssistantLog()
    return getAssistantLog(since, limit)
  })

  ipcMain.handle('assistants:getStats', () => getAgentStats())

  ipcMain.handle('assistants:getHardware', () => assessAssistantHardware())
  ipcMain.handle('assistants:getStatus', (): AssistantRuntimeStatus => {
    const s = localModels.getStatus()
    return {
      serverState: s.state,
      modelSize: s.modelSize,
      ctxSize: s.ctxSize,
      ctxSetting: s.ctxSetting,
      device: s.device,
      activeDevice: s.activeDevice,
      modelDownloaded: s.modelDownloaded,
      binaryReady: s.binaryReady,
      restarts: s.restarts,
      active: s.active,
      queueLength: s.queueLength,
      idleUnloaded: s.idleUnloaded,
      lastError: s.lastError,
    }
  })

  ipcMain.handle('assistants:setup', () => downloadAndStart())
  ipcMain.handle('assistants:downloadModel', () => downloadAndStart())
}
