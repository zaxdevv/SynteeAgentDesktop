import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import ts from 'typescript'

const source = readFileSync(new URL('../src/main/services/delegatedChatRuntime.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const module = { exports: {} }
new Function('module', 'exports', js)(module, module.exports)
const { DelegatedStartupCancelledError, runDelegatedStartupWithRetry } = module.exports

test('delegated startup retries transient failures with bounded exponential delays', async () => {
  let attempts = 0
  const delays = []
  const result = await runDelegatedStartupWithRetry(async attempt => {
    attempts++
    if (attempt < 3) throw new Error('temporary IPC failure')
    return 'acknowledged'
  }, new AbortController().signal, {
    maxAttempts: 3,
    baseDelayMs: 20,
    maxDelayMs: 25,
    sleep: async delay => delays.push(delay),
  })
  assert.equal(result, 'acknowledged')
  assert.equal(attempts, 3)
  assert.deepEqual(delays, [20, 25])
})

test('delegated startup stops retrying for non-retryable failures', async () => {
  let attempts = 0
  await assert.rejects(runDelegatedStartupWithRetry(async () => {
    attempts++
    throw new Error('request already accepted')
  }, new AbortController().signal, {
    shouldRetry: () => false,
    sleep: async () => assert.fail('non-retryable failure must not sleep'),
  }), /request already accepted/)
  assert.equal(attempts, 1)
})

test('delegated startup cancellation interrupts retry backoff', async () => {
  const controller = new AbortController()
  let attempts = 0
  const pendingSleep = new Promise((resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new DelegatedStartupCancelledError()), { once: true })
  })
  const run = runDelegatedStartupWithRetry(async () => {
    attempts++
    throw new Error('temporary')
  }, controller.signal, { sleep: () => pendingSleep })
  await Promise.resolve()
  controller.abort()
  await assert.rejects(run, DelegatedStartupCancelledError)
  assert.equal(attempts, 1)
})

test('delegated startup observes cancellation and exhausts at its attempt bound', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(runDelegatedStartupWithRetry(async () => 'never', controller.signal), DelegatedStartupCancelledError)

  let attempts = 0
  await assert.rejects(runDelegatedStartupWithRetry(async () => {
    attempts++
    throw new Error('offline')
  }, new AbortController().signal, { maxAttempts: 2, sleep: async () => {} }), /offline/)
  assert.equal(attempts, 2)
})
