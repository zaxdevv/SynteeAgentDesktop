/* global require, process, __dirname, console */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const chatCssPath = path.join(root, 'src/renderer/src/pages/Chat/ChatPage.css')
const bubbleCssPath = path.join(root, 'src/renderer/src/components/ui/MessageBubble/MessageBubble.css')
const chatPagePath = path.join(root, 'src/renderer/src/pages/Chat/ChatPage.tsx')
const chatSource = fs.readFileSync(chatPagePath, 'utf8')
const chatCss = fs.readFileSync(chatCssPath, 'utf8').replace(/^\uFEFF/, '')
const bubbleCss = fs.readFileSync(bubbleCssPath, 'utf8').replace(/^\uFEFF/, '')
const chrome = [
  process.env.CHROME_PATH,
  path.join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
  path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find(candidate => candidate && fs.existsSync(candidate))

function rowMarkup(index) {
  return `<div class="virtual-row" data-index="${index}" data-msg-id="fixture-${index}" style="position:absolute;top:0;left:0;width:100%"><div class="message-wrap message-wrap--assistant"><div class="message-avatar" aria-hidden="true"></div><div class="message-bubble-wrap"><div class="message-bubble message-bubble--assistant"><div class="message-content"><p><strong>Response ${index + 1}.</strong> This full-length OCR-friendly paragraph checks virtualized message wrapping and why every following row must use its current measured height. After narrowing the right panel, this sentence takes more lines and the virtual list must recalculate its transforms.</p></div></div></div></div></div>`
}

function buildFixture() {
  const rows = Array.from({ length: 42 }, (_, index) => rowMarkup(index)).join('')
  const style = `${chatCss}\n${bubbleCss}\n
html,body{height:100%;width:100%;margin:0;overflow:hidden;background:#131419;color:#ececf2;font-family:"Segoe UI",Arial,sans-serif}
.chat-layout{height:100%;width:100%}.chat-body{height:100%;width:100%;display:flex;gap:8px;padding:12px;overflow:hidden}.sidebar{flex:0 0 225px;min-width:0;overflow:hidden;padding:8px;border-right:1px solid #333}.rp-chat-area{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}.right-panel-wrapper{flex:0 0 330px;min-width:0;min-height:0;overflow:hidden}.right-panel-inner,.right-panel{width:100%;height:100%}.right-panel{padding:12px;background:#1b1d24}.chat-main{--chat-content-max:880px;flex:1;min-width:0;width:100%;background:#1a1b21;border-radius:10px}
.message-content{font-size:14px;line-height:1.65;overflow-wrap:anywhere;word-break:break-word}.message-content p{margin:0 0 8px}.message-wrap{display:flex;gap:10px;align-items:flex-start;padding:4px 8px;position:relative;contain:layout style}.message-wrap--assistant{flex-direction:row}.message-bubble-wrap{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1;position:relative}.message-avatar{width:28px;height:28px;flex:0 0 28px;border-radius:50%;background:#35394a}.message-bubble--assistant{background:transparent;border:none;padding:0}
`
  const script = `
const track=document.querySelector('[data-testid="track"]');
const panel=document.querySelector('.right-panel-wrapper');
const rows=[...track.querySelectorAll('[data-index]')];
function layoutRows(){let offset=0;for(const row of rows){row.style.transform='translateY(0px)';}for(const row of rows){const height=row.getBoundingClientRect().height;row.style.transform='translateY('+offset+'px)';offset+=height;}track.style.height=offset+'px';}
function inspect(){const main=document.querySelector('.chat-main');const message=document.querySelector('.message-content');const measured=rows.map(row=>{const rect=row.getBoundingClientRect();return{index:Number(row.dataset.index),top:rect.top,bottom:rect.bottom,height:rect.height};});const overlap=measured.slice(1).flatMap((row,index)=>{const previous=measured[index];return row.top<previous.bottom-1?[{previous:previous.index,next:row.index,overlap:+(previous.bottom-row.top).toFixed(2)}]:[];});return{chatWidth:Math.round(main.getBoundingClientRect().width),trackWidth:Math.round(track.getBoundingClientRect().width),messageWidth:Math.round(message.getBoundingClientRect().width),fontSize:parseFloat(getComputedStyle(message).fontSize),lineHeight:parseFloat(getComputedStyle(message).lineHeight),rowsRendered:measured.length,rowsOverlap:overlap,horizontalOverflow:message.scrollWidth>message.clientWidth+1};}
layoutRows();const before=inspect();panel.style.flex='0 0 720px';panel.style.width='720px';layoutRows();const after=inspect();const diagnostic={before,after};document.title='CHAT_VISUAL_DIAGNOSTIC='+JSON.stringify(diagnostic);document.querySelector('#diagnostic').textContent=JSON.stringify(diagnostic);
`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}</style></head><body><div class="chat-layout chat-layout--embedded"><div class="chat-body"><aside class="sidebar">Workstreams</aside><div class="rp-chat-area"><main class="chat-main"><div class="chat-topright-actions">Reading messages</div><div class="chat-messages"><div class="chat-message-track" data-testid="track" style="position:relative">${rows}</div></div><div class="chat-input-wrap"><div class="chat-input-main"><div class="chat-input-box">Composer aligned to the message track</div></div></div></main></div><aside class="right-panel-wrapper right-panel-wrapper--open"><div class="right-panel-inner"><section class="right-panel">Right panel</section></div></aside></div></div><pre id="diagnostic"></pre><script>${script}</script></body></html>`
}

test('ChatPage keeps virtualized rows width-aware and the canvas typography/overflow contract readable', () => {
  assert.match(chatSource, /ResizeObserver\(updateTrackWidth\)/)
  assert.match(chatSource, /chatTrackWidthRef\.current = nextWidth[\s\S]{0,180}virtualizer\.measure\(\)/)
  assert.match(chatSource, /getChatRowHeightCacheKey\(id, chatTrackWidthRef\.current\)/)
  assert.match(chatSource, /ref=\{chatMessageTrackRef\}/)
  assert.match(chatSource, /style=\{\{\s*\.\.\.itemStyle,\s*transform:\s*`translateY\(\$\{vItemStart\}px\)`\s*\}\}/)
  assert.doesNotMatch(chatSource, /itemStyle[\s\S]{0,180}height:/)
  assert.match(chatCss, /\.chat-main\s*\{[\s\S]{0,350}overflow:\s*hidden/)
  assert.match(chatCss, /\.chat-messages\s*\{[\s\S]{0,260}overflow-y:\s*auto[\s\S]{0,80}overflow-x:\s*hidden/)
  assert.match(chatCss, /\.chat-main \.message-wrap\s*\{[^}]*padding-inline:\s*var\(--chat-side-gutter\)/)
  assert.match(chatCss, /\.chat-main\.split-chat-pane\s*\{[\s\S]{0,180}--chat-content-max:/)
  assert.match(bubbleCss, /\.message-content\s*\{[^}]*\bline-height:\s*1\.65\s*;/)
})

test('Chromium visual diagnostic: long rows do not overlap after right-panel resize', { skip: chrome ? false : 'Chrome/Chromium is not installed' }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-chat-canvas-visual-'))
  const htmlPath = path.join(directory, 'chat-canvas.html')
  const screenshotPath = process.env.CHAT_CANVAS_SCREENSHOT_PATH || path.join(directory, 'chat-canvas-after-resize.png')
  try {
    fs.writeFileSync(htmlPath, buildFixture(), 'utf8')
    const result = spawnSync(chrome, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--run-all-compositor-stages-before-draw',
      '--virtual-time-budget=1000', '--window-size=1440,920', `--screenshot=${screenshotPath}`, '--dump-dom',
      `file:///${htmlPath.replace(/\\/g, '/')}`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 45_000, maxBuffer: 8 * 1024 * 1024 })
    assert.equal(result.error, undefined, result.error?.message)
    assert.equal(result.status, 0, `Chrome diagnostic failed: ${result.stderr?.slice(-2000) || ''}`)
    const diagnosticMatch = result.stdout.match(/CHAT_VISUAL_DIAGNOSTIC=(\{[^<]+\})/)
    assert.ok(diagnosticMatch, `Chromium must expose live geometry in the DOM dump: ${result.stdout.slice(-2000)}`)
    const diagnostic = JSON.parse(diagnosticMatch[1])
    assert.ok(diagnostic.after.chatWidth < 500, `Narrow split was not exercised: ${JSON.stringify(diagnostic.after)}`)
    assert.ok(diagnostic.after.trackWidth <= diagnostic.before.trackWidth, 'Message track must shrink with the right panel')
    assert.ok(diagnostic.after.rowsRendered >= 40, 'The focused fixture must render the full long message set')
    assert.deepEqual(diagnostic.before.rowsOverlap, [], `Rows overlap before resize: ${JSON.stringify(diagnostic.before.rowsOverlap)}`)
    assert.deepEqual(diagnostic.after.rowsOverlap, [], `Rows overlap after resize: ${JSON.stringify(diagnostic.after.rowsOverlap)}`)
    assert.ok(diagnostic.after.lineHeight / diagnostic.after.fontSize >= 1.45, `Text rhythm is too compressed: ${JSON.stringify(diagnostic.after)}`)
    assert.equal(diagnostic.after.horizontalOverflow, false, 'Message text must stay inside the readable track')
    assert.ok(fs.existsSync(screenshotPath), 'Focused Chromium screenshot must be written')
    assert.ok(fs.statSync(screenshotPath).size > 1_000, 'Focused screenshot must contain a rendered viewport')
    if (process.env.CHAT_CANVAS_SCREENSHOT_PATH) console.log(`Chat canvas screenshot retained: ${screenshotPath}`)
    console.log(`Chat canvas visual diagnostic: ${JSON.stringify({ before: diagnostic.before, after: diagnostic.after, screenshotBytes: fs.statSync(screenshotPath).size })}`)
  } finally {
    if (!process.env.CHAT_CANVAS_SCREENSHOT_PATH) fs.rmSync(directory, { recursive: true, force: true })
  }
})
