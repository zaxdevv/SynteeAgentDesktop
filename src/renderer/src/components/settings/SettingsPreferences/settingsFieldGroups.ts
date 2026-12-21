/** Actual SettingsPage Group ids for search-result auto-expand. */
export function settingsGroupForField(fieldId: string): string | undefined {
  if (fieldId.startsWith('auto-review-')) return 'settings-auto-review'
  if (['autosaveFiles', 'agentPanelExpanded'].includes(fieldId)) {
    return fieldId === 'autosaveFiles' ? 'workspace-editor' : 'workspace-panel'
  }
  if (fieldId === 'agentPanelWidth') return 'workspace-panel'
  if (fieldId === 'delegatedChatsConcurrency') return 'workspace-delegation'
  if (/^(memoryEnabled|globalMemoryEnabled|projectMemoryEnabled|chatMemoryEnabled|autoMemoryEnabled)$/.test(fieldId)) return 'workspace-memory'
  if (fieldId === 'pmap-enabled' || fieldId.startsWith('pmap-')) return 'pmap-index'
  if (fieldId === 'tools-master') return 'tools-master'
  if (fieldId.startsWith('ctx-')) {
    if (fieldId.startsWith('ctx-rolling')) return 'ctx-rolling'
    if (fieldId.startsWith('ctx-token')) return 'ctx-token-counter'
    if (fieldId === 'ctx-diffJournal' || fieldId === 'ctx-fileMap' || fieldId === 'ctx-readFileCache') return 'ctx-edits'
    return 'ctx-truncation'
  }

  const groups: Record<string, string[]> = {
    'general-basic': ['userName', 'autostart', 'gitSyncEnabled', 'language', 'closeAction'],
    'general-ui': ['showContextRing', 'chatMinimap', 'mouseNavEnabled'],
    'appearance-theme': ['theme', 'accentColor', 'fontSizeUI', 'animatedBackground', 'themeSchedule', 'systemThemeSync'],
    'appearance-accent': ['rainbowAccent', 'accentGradient'],
    'appearance-typography': ['fontSizeChat', 'density', 'fontFamily', 'fontMono'],
    'appearance-bg': ['glassBlur', 'bgStyle'],
    'appearance-messages': ['msgAnim', 'avatarStyle', 'showTime', 'userMarkdown', 'sendEffect'],
    'appearance-sounds': ['uiSounds', 'soundVolume'],
    'voice-output': ['wakeWord', 'voiceId'],
    'voice-stt': ['sttProvider', 'sttModelSize', 'groqApiKey'],
    'agent-behavior': ['enableThinking', 'toolOutputMode'],
    'agent-limits': ['maxParallelSubAgents', 'subagentTimeoutMinutes', 'autoMemoryInterval', 'maxRepeatedToolCalls', 'maxRepeatedErrors'],
    'security-mode': ['approvalMode'],
    'security-auto': ['autoAskOnDangerous', 'autoAskOnWarn', 'autoAskGitPush', 'autoNetworkPolicy', 'autoAskOutsideWorkdir', 'autoCodeModePolicy'],
    'security-allowlist': ['approvalAllowlist'],
    'security-sandbox': ['forbiddenPaths'],
    'integrations-keys': ['tavilyKey', 'telegramToken', 'githubToken', 'spotifyClientId'],
    'notifications-general': ['notifEnabled'],
    'notifications-activity': ['activityMonitor'],
  }
  return Object.keys(groups).find(group => groups[group].includes(fieldId))
}
