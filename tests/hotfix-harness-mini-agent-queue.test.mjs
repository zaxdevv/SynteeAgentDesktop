/* Read-only production audit: mini-agent lifecycle and delegated queue contracts. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import ts from 'typescript'

function load(file) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  new Function('module', 'exports', js)(module, module.exports)
  return module.exports
}

const runtime = load('src/main/services/delegatedChatRuntime.ts')
const { DelegatedStartupCancelledError, runDelegatedStartupWithRetry } = runtime
const settings = load('src/shared/delegatedChatsSettings.ts')
const managerSource = readFileSync(new URL('../src/main/managers/AgentManager.ts', import.meta.url), 'utf8')
const delegatedSource = readFileSync(new URL('../src/main/services/delegatedChats.ts', import.meta.url), 'utf8')

test('delegated startup never retries after cancellation, including a late provider rejection', async () => {
  const controller = new AbortController()
  let attempts = 0
  const operation = runDelegatedStartupWithRetry(async () => {
    attempts++
    await new Promise(resolve => setImmediate(resolve))
    throw new Error('provider late failure')
  }, controller.signal, { maxAttempts: 5, sleep: async () => assert.fail('cancelled startup must not back off') })
  controller.abort()
  await assert.rejects(operation, DelegatedStartupCancelledError)
  assert.equal(attempts, 1)
})

test('delegated concurrency normalization is integer-bounded and never creates zero slots', () => {
  assert.equal(settings.normalizeDelegatedConcurrency(-10), settings.DELEGATED_CONCURRENCY_MIN)
  assert.equal(settings.normalizeDelegatedConcurrency(99), settings.DELEGATED_CONCURRENCY_MAX)
  assert.equal(settings.normalizeDelegatedConcurrency(3.9), 3)
  assert.equal(settings.normalizeDelegatedConcurrency('3'), settings.DEFAULT_DELEGATED_CONCURRENCY)
})

test('mini-agent lifecycle has explicit duplicate-ID rejection before record replacement', () => {
  const spawn = managerSource.slice(managerSource.indexOf('async spawn('), managerSource.indexOf('cancel(id: string)'))
  assert.match(spawn, /this\.agents\.has\(opts\.id\)/,
    'duplicate IDs must be rejected before agents.set(opts.id, record)')
  assert.match(spawn, /agents\.set\(opts\.id, record\)/)
})

test('delegated shutdown terminates active jobs and does not leave scheduler slots behind', () => {
  const shutdown = delegatedSource.slice(delegatedSource.indexOf('export function shutdownDelegatedChats'), delegatedSource.indexOf('export function setDelegatedConcurrency'))
  assert.match(shutdown, /job\.controller\.abort\(\)/)
  assert.match(shutdown, /job\.backend\.stop\(/)
  assert.match(shutdown, /jobs\.clear\(\)/)
  assert.match(shutdown, /slots\.clear\(\)/)
})
