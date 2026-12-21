/* global require, __dirname */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const projectRoot = path.resolve(__dirname, '..')
const read = relativePath => fs.readFileSync(path.join(projectRoot, relativePath), 'utf8')
const rendererPath = relativePath => path.join(projectRoot, 'src/renderer/src', relativePath)

test('ChatPage is lazy-loaded behind a local fallback and carries its own stylesheet', () => {
  const app = read('src/renderer/src/App.tsx')
  const chatPage = read('src/renderer/src/pages/Chat/ChatPage.tsx')
  const chatImport = "lazyWithReload(() => import('./pages/Chat/ChatPage'))"

  assert.ok(app.includes(chatImport), 'App must lazy-load ChatPage')
  assert.match(app, /chat=\{<Suspense fallback=\{pageFallback\}><ChatPage embedded \/><\/Suspense>\}/)
  assert.ok(chatPage.includes("import './ChatPage.css'"), 'the lazy ChatPage chunk owns ChatPage.css')
  assert.ok(fs.existsSync(rendererPath('pages/Chat/ChatPage.css')))
})

test('notification page and its stylesheet stay connected through the lazy route', () => {
  const app = read('src/renderer/src/App.tsx')
  const notificationPage = read('src/renderer/src/pages/Notifications/NotificationPage.tsx')

  assert.ok(app.includes("lazyWithReload(() => import('./pages/Notifications/NotificationPage'))"))
  assert.match(app, /route === 'notifications'\) return <Suspense fallback=\{lazyFallback\}><NotificationPage \/><\/Suspense>/)
  assert.ok(notificationPage.includes("import './NotificationPage.css'"))
  assert.ok(fs.existsSync(rendererPath('pages/Notifications/NotificationPage.css')))
})

test('startup keeps terminal styles and replaces failed tray/app imports with recovery UI', () => {
  const main = read('src/renderer/src/main.tsx')

  assert.ok(main.includes("import '@xterm/xterm/css/xterm.css'"))
  assert.match(main, /import\('\.\/pages\/TrayMenu\/TrayMenuApp'\)[\s\S]*?\.catch\(error => showBootLoadFailure\(root, error\)\)/)
  assert.match(main, /import\('\.\/App'\)[\s\S]*?\.catch\(error => showBootLoadFailure\(root, error\)\)/)
  assert.match(main, /function showBootLoadFailure\([\s\S]*?root\.render\(/)
  assert.match(main, /Перезагрузить/)
})

test('markdown renderer resolves every plugin iframe and contribution helper it uses', () => {
  const markdown = read('src/renderer/src/components/ui/MessageBubble/markdownRenderer.tsx')
  const pluginApi = read('src/renderer/src/utils/pluginExtApi.ts')
  const iframePath = rendererPath('components/ui/PluginSlot/PluginIframe.tsx')

  assert.ok(fs.existsSync(iframePath), 'PluginIframe import must resolve')
  assert.ok(markdown.includes("import PluginIframe from '../PluginSlot/PluginIframe'"))
  for (const helper of ['collectMarkdownRenderers', 'collectMessageTags', 'collectMessageContextMenu', 'getPluginsExt']) {
    assert.match(markdown, new RegExp(`\\b${helper}\\b`), `${helper} must be used by the renderer`)
    assert.match(pluginApi, new RegExp(`export function ${helper}\\b`), `${helper} must exist in pluginExtApi`)
  }
  assert.match(markdown, /function PluginMarkdownBlock[\s\S]*?<PluginIframe/)
  assert.match(markdown, /function PluginInlineWidget[\s\S]*?<PluginIframe/)
  assert.match(markdown, /function PluginTagWidget[\s\S]*?<PluginIframe/)
  assert.match(markdown, /safeUrlTransform[\s\S]*?defaultUrlTransform/)
})

test('markdown images and file-path links retain the attachment-preview callback contract', () => {
  const markdown = read('src/renderer/src/components/ui/MessageBubble/markdownRenderer.tsx')
  const messageBubble = read('src/renderer/src/components/ui/MessageBubble/MessageBubble.tsx')

  assert.match(markdown, /onPreviewAttachment\?: \(a: Attachment \| null\) => void/)
  assert.match(markdown, /<FilePathLink[^>]*onPreviewAttachment=\{onPreviewAttachment \?\? undefined\}/)
  assert.match(markdown, /<ChatImage src=\{src\} alt=\{alt \|\| ''\} onPreviewAttachment=\{onPreviewAttachment\} \/>/)
  assert.match(messageBubble, /createMdComponents\(\{ workdir, onOpenFile, onPreviewAttachment \}\)/)
  assert.match(messageBubble, /const \[previewAttachment, setPreviewAttachment\] = useState<Attachment \| null>\(null\)/)
  assert.match(messageBubble, /onPreviewAttachment=\{setPreviewAttachment\}/)
  assert.match(messageBubble, /<AttachmentPreviewModal[\s\S]*?attachment=\{previewAttachment\}/)
})
