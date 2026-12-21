// Compare diagnostics against HEAD in memory; never checkout or overwrite working files.
const ts = require('typescript')
const cp = require('node:child_process')
const path = require('node:path')
const normalize = p => path.resolve(p).replace(/\\/g, '/').toLowerCase()
// Explicit feature scope: concurrent edits by other chats remain identical in both programs.
const scope = [
  'src/core/db/delegatedChats.ts', 'src/core/db/migrations/delegatedChats.ts',
  'src/shared/toolSchemas/chats.ts', 'src/shared/delegatedChats.ts', 'src/shared/delegatedChatsSettings.ts',
  'src/main/services/delegatedChats.ts', 'src/main/ipc/chat.ipc.ts', 'src/main/ipc/index.ts',
  'src/renderer/src/components/settings/SettingsPreferences/SettingsPreferences.tsx',
  'src/renderer/src/components/settings/SettingsPreferences/settingsFieldGroups.ts',
]
// Classify against the actual baseline: the original delegation modules now
// exist in HEAD, while newly introduced settings may still be untracked.
const tracked = new Set(cp.execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD', '--', ...scope], { encoding: 'utf8' }).split(/\r?\n/))
const changed = scope.filter(p => tracked.has(p))
const added = new Set(scope.filter(p => !tracked.has(p)).map(normalize))
const original = new Map(changed.map(p => [normalize(p), cp.execFileSync('git', ['show', `HEAD:${p}`], { encoding: 'utf8' })]))
function check(config, baseline) {
  const host = ts.createCompilerHost({})
  const read = host.readFile.bind(host)
  const exists = host.fileExists.bind(host)
  host.readFile = p => baseline && original.has(normalize(p)) ? original.get(normalize(p)) : baseline && added.has(normalize(p)) ? undefined : read(p)
  host.fileExists = p => baseline && added.has(normalize(p)) ? false : exists(p)
  const json = ts.readConfigFile(config, ts.sys.readFile)
  const cfg = ts.parseJsonConfigFileContent(json.config, ts.sys, path.dirname(path.resolve(config)))
  const program = ts.createProgram(cfg.fileNames.filter(p => !baseline || !added.has(normalize(p))), { ...cfg.options, noEmit: true }, host)
  return ts.getPreEmitDiagnostics(program).map(d => ({
    file: d.file ? normalize(d.file.fileName) : '', code: d.code,
    text: ts.flattenDiagnosticMessageText(d.messageText, ' '),
  }))
}
for (const cfg of ['tsconfig.node.json', 'tsconfig.web.json']) {
  const before = check(cfg, true)
  const after = check(cfg, false)
  const keys = new Set(before.map(d => JSON.stringify(d)))
  const newErrors = after.filter(d => !keys.has(JSON.stringify(d)))
  console.log(`${cfg}: baseline ${before.length}, current ${after.length}, new ${newErrors.length}`)
  console.log(JSON.stringify(newErrors, null, 2))
  if (newErrors.length) process.exitCode = 1
}
