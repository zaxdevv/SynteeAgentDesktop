const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

const read = relativePath => readFileSync(resolve(__dirname, '..', relativePath), 'utf8')
const html = read('src/renderer/index.html')
const globalCss = read('src/renderer/src/styles/globals.css')
const dialog = read('src/renderer/src/components/ui/AgentConfirmDialog/AgentConfirmDialog.tsx')
const dialogCss = read('src/renderer/src/components/ui/AgentConfirmDialog/AgentConfirmDialog.css')
const permissionCard = read('src/renderer/src/components/ui/AgentPermissionCard/AgentPermissionCard.tsx')
const permissionCardCss = read('src/renderer/src/components/ui/AgentPermissionCard/AgentPermissionCard.css')

function themeBlock(selector) {
  const escaped = selector.split(',').map(part => part.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*,\\s*')
  const match = globalCss.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`))
  assert.ok(match, `expected theme block ${selector}`)
  return match[1]
}

function declaration(block, name) {
  const match = block.match(new RegExp(`(?:^|\\n)\\s*${name}:\\s*(#[0-9a-f]{6})\\s*;`, 'i'))
  assert.ok(match, `expected hex color declaration ${name}`)
  return match[1]
}

function relativeLuminance(hex) {
  const [r, g, b] = hex.match(/[a-f\d]{2}/gi).map(channel => parseInt(channel, 16) / 255)
  const linear = value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrastRatio(foreground, background) {
  const values = [relativeLuminance(foreground), relativeLuminance(background)].sort((a, b) => b - a)
  return (values[0] + 0.05) / (values[1] + 0.05)
}

test('viewport and dialog sizing retain responsive CSS contracts for 100/125/150% zoom follow-up', () => {
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0"\s*\/>/)
  assert.match(dialogCss, /width:\s*min\(560px,\s*calc\(100vw - 48px\)\)/)
  assert.match(dialogCss, /max-height:\s*calc\(100vh - 48px\)/)
  assert.match(dialogCss, /@media\s*\(max-width:\s*520px\)/)
  assert.match(dialogCss, /\.agent-confirm-dialog\s*\{[^}]*width:\s*100%/s)
  assert.match(dialogCss, /\.agent-confirm-body\s*\{[^}]*overflow-y:\s*auto/s)
})

test('keyboard focus is visible and the confirmation dialog has basic keyboard entry and dismissal', () => {
  assert.match(globalCss, /:where\(button, input, textarea, select, \[role="button"\], \[tabindex\]\):focus-visible\s*\{[^}]*outline:\s*2px/s)
  assert.match(dialogCss, /\.agent-confirm-btn:focus-visible[\s\S]*?outline:\s*2px/)
  assert.match(dialog, /if \(current\) denyButtonRef\.current\?\.focus\(\)/)
  assert.match(dialog, /if \(e\.key === 'Escape'\)[\s\S]*?respond\(current\.reqId, false\)/)
  // Static source checks cannot confirm tab containment or focus restoration in a live modal.
})

test('reduced-motion preference has a global CSS fallback and stops dialog CSS loops', () => {
  assert.match(globalCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?animation-duration:\s*1ms\s*!important[\s\S]*?transition-duration:\s*1ms\s*!important/)
  assert.match(dialogCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.agent-confirm-icon-pulse,[\s\S]*?\.agent-confirm-queue-dot\s*\{\s*animation:\s*none/s)
})

test('long Cyrillic labels and unbroken Latin identifiers have wrapping styles without source truncation', () => {
  const samples = [
    'Разрешать все вызовы этого инструмента для выбранного проекта и последующих запусков агента',
    `plugin_${'VeryLongLatinIdentifier'.repeat(12)}`,
  ]
  assert.ok(samples.every(sample => sample.length > 80))
  assert.match(dialogCss, /\.agent-confirm-btn\s*\{[^}]*min-width:\s*0[;\s\S]*?white-space:\s*normal/s)
  assert.match(dialogCss, /\.agent-confirm-tool\s*\{[^}]*overflow-wrap:\s*anywhere/s)
  assert.match(permissionCardCss, /overflow-wrap:\s*anywhere/)
  assert.match(permissionCardCss, /white-space:\s*pre-wrap/)
  assert.match(permissionCard, /\{toolName\}/)
  assert.match(permissionCard, /\{formatValue\(value\)\}/)
  assert.ok(!dialog.includes('.slice(0, 120)'))
  assert.ok(!permissionCard.includes('.slice(0, 120)'))
})

test('WCAG 2.2 AA contrast audit: primary and secondary text meet the 4.5:1 benchmark', () => {
  const themes = [
    { name: 'dark', selector: ':root,\n[data-theme="dark"]' },
    { name: 'light', selector: '[data-theme="light"]' },
  ].map(({ name, selector }) => {
    const block = themeBlock(selector)
    const background = declaration(block, '--body-bg')
    const ratios = Object.fromEntries(['--text-primary', '--text-secondary', '--text-muted'].map(token => [
      token,
      contrastRatio(declaration(block, token), background),
    ]))
    return { name, ratios }
  })

  for (const theme of themes) {
    assert.ok(theme.ratios['--text-primary'] >= 4.5, `${theme.name} primary text is below 4.5:1`)
    assert.ok(theme.ratios['--text-secondary'] >= 4.5, `${theme.name} secondary text is below 4.5:1`)
  }

  console.info('Contrast snapshot (opaque body background; real translucent surfaces still need runtime measurement):',
    JSON.stringify(themes.map(({ name, ratios }) => ({
      theme: name,
      primary: Number(ratios['--text-primary'].toFixed(2)),
      secondary: Number(ratios['--text-secondary'].toFixed(2)),
      muted: Number(ratios['--text-muted'].toFixed(2)),
      mutedAA: ratios['--text-muted'] >= 4.5,
    }))))
})

test.todo('WCAG 2.2 AA: muted tokens are below 4.5:1 on the opaque body backgrounds (dark 2.92:1, light 2.41:1); review actual text usage and contrast on translucent surfaces')
test.todo('Manual runtime pass: measure rendered layout at 100%, 125%, and 150% zoom; static CSS checks do not prove no clipping')
test.todo('Manual runtime pass: verify OS reduced-motion behavior and keyboard tab containment/focus return in the live modal')
