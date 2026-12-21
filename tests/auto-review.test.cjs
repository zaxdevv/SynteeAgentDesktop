/* global require, __dirname, AbortController */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const sourcePath = path.join(__dirname, '../src/core/agent/review/autoReview.ts')
const js = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: sourcePath,
}).outputText
const compiledModule = { exports: {} }
new Function('require', 'module', 'exports', js)(require, compiledModule, compiledModule.exports)
const review = compiledModule.exports
const pass = { status: 'pass', reason: 'Критерии подтверждены.', issues: [] }
const issue = { status: 'issues', reason: 'В файле отсутствует проверка.', issues: [{ finding: 'Нет проверки входа', evidenceIds: ['read-1'] }] }

function judgeReturning(value) { return async () => value }

test('off by default, bounded pass count, and goal/plan/orchestration eligibility', () => {
  assert.deepEqual(review.normalizeAutoReviewSettings(undefined), { enabled: false, maxPasses: 2 })
  assert.deepEqual(review.normalizeAutoReviewSettings({ enabled: true, maxPasses: 100 }), { enabled: true, maxPasses: 5 })
  assert.equal(review.isAutoReviewEligible({ settings: { enabled: true }, assistantsEnabled: true, role: 'main', hasGoal: false, planningMode: false, orchestration: false }), true)
  for (const blocked of [
    { hasGoal: true }, { planningMode: true }, { orchestration: true }, { role: 'subagent' }, { assistantsEnabled: false },
  ]) {
    assert.equal(review.isAutoReviewEligible({ settings: { enabled: true }, assistantsEnabled: true, role: 'main', hasGoal: false, planningMode: false, orchestration: false, ...blocked }), false)
  }
})

test('review evidence links must name existing bounded evidence; correction is limited to the cited target', () => {
  const parsed = review.parseAutoReviewVerdict(JSON.stringify(issue))
  assert.equal(review.validateAutoReviewEvidenceLinks(parsed.issues, [{ id: 'read-1', source: 'read_file', status: 'success', content: 'source excerpt', target: 'src/handler.ts' }]), true)
  assert.equal(review.validateAutoReviewEvidenceLinks(parsed.issues, [{ id: 'other', source: 'read_file', status: 'success', content: 'source excerpt' }]), false)
  assert.equal(review.parseAutoReviewVerdict({ status: 'issues', reason: 'claim without proof', issues: [{ finding: 'bad', evidenceIds: [] }] }), null)
  assert.equal(review.validateAutoReviewEvidenceLinks(parsed.issues, [{ id: 'other', source: 'read_file', status: 'success', content: 'source excerpt' }]), false)
  assert.equal(review.isAutoReviewCorrectionTool('run_command'), false)
  assert.equal(review.isAutoReviewCorrectionTool('mcp__fixture__write'), false)
  assert.equal(review.isAutoReviewCorrectionTool('edit_file'), true)
  const prompt = review.buildAutoReviewCorrectionPrompt({ task: 'repair', answer: 'not yet fixed', issues: parsed.issues, evidence: [
    { id: 'read-1', source: 'read_file', status: 'success', content: 'snippet', target: 'src/handler.ts' },
    { id: 'other', source: 'read_file', status: 'success', content: 'unrelated', target: 'src/other.ts' },
  ] })
  assert.match(prompt, /src\/handler\.ts/)
  assert.doesNotMatch(prompt, /src\/other\.ts/)
})

test('judge prompt masks configured secrets and credential-shaped values', () => {
  const prompt = review.buildAutoReviewPrompt({
    task: 'Use api-key=long-secret-value', criteria: ['credential check'], answer: 'Bearer abcdefghijklmnopqrst',
    evidence: [{ id: 'read-1', source: 'read_file', status: 'success', content: 'long-secret-value api_key: another-secret-value', target: 'src/handler.ts' }],
    secrets: ['long-secret-value'],
  })
  assert.doesNotMatch(prompt, /long-secret-value|abcdefghijklmnopqrst|another-secret-value/)
  assert.match(prompt, /\[REDACTED\]/)
})

test('success exits after one review and never asks for a correction', async t => {
  const session = new review.AutoReviewSession({ enabled: true, maxPasses: 4 })
  t.after(() => session.dispose())
  let calls = 0
  const result = await session.inspect({ task: 'Implement feature', criteria: ['Feature works'], answer: 'Done', evidence: [], judge: async () => { calls++; return pass } })
  assert.equal(result.action, 'accept')
  assert.equal(result.reason, 'success')
  assert.equal(calls, 1)
})

test('time, budget, provider error, no progress, and stop all end without another review request', async t => {
  const noBudget = new review.AutoReviewSession({ enabled: true, maxPasses: 3 }, { maxTokens: 1 })
  t.after(() => noBudget.dispose())
  const budgetResult = await noBudget.inspect({ task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [], judge: judgeReturning(pass) })
  assert.equal(budgetResult.reason, 'budget_limit')

  const expired = new review.AutoReviewSession({ enabled: true }, { now: () => 10, maxDurationMs: 1 })
  t.after(() => expired.dispose())
  const timeResult = await expired.inspect({ task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [], judge: judgeReturning(pass), now: () => 12 })
  assert.equal(timeResult.reason, 'time_limit')

  const failed = new review.AutoReviewSession({ enabled: true })
  t.after(() => failed.dispose())
  const errorResult = await failed.inspect({ task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [], judge: async () => { throw new Error('provider unavailable') } })
  assert.equal(errorResult.reason, 'error')

  const stagnant = new review.AutoReviewSession({ enabled: true, maxPasses: 4 })
  t.after(() => stagnant.dispose())
  const evidence = [{ id: 'read-1', source: 'read_file', status: 'success', content: 'still missing validation', target: 'src/handler.ts' }]
  const first = await stagnant.inspect({ task: 'Implement feature', criteria: ['validate input'], answer: 'Original', evidence, judge: judgeReturning(issue) })
  assert.equal(first.action, 'correct')
  stagnant.recordUsage(100, 100)
  const repeated = await stagnant.inspect({ task: 'Implement feature', criteria: ['validate input'], answer: 'Corrected text', evidence, judge: judgeReturning(issue) })
  assert.equal(repeated.reason, 'no_progress')
  assert.equal(repeated.pass, 2)

  const stopped = new review.AutoReviewSession({ enabled: true })
  t.after(() => stopped.dispose())
  const controller = new AbortController()
  controller.abort()
  const stopResult = await stopped.inspect({ task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [], judge: judgeReturning(pass), signal: controller.signal })
  assert.equal(stopResult.reason, 'stopped')
})

test('deadline cancels an in-flight reviewer even when the wall clock has not reached the deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const session = new review.AutoReviewSession({ enabled: true }, { maxDurationMs: 15 })
  t.after(() => session.dispose())
  let reviewerSignal
  const pending = session.inspect({
    task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [],
    now: () => session.startedAt,
    judge: ({ signal }) => {
      reviewerSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    },
  })
  assert.equal(reviewerSignal?.aborted, false)
  t.mock.timers.tick(15)
  assert.equal(reviewerSignal.aborted, true)
  const result = await pending
  assert.equal(result.reason, 'time_limit')
  assert.equal(session.timedOut, true)
})

test('user abort and a change to the task interrupt the reviewer without marking it timed out', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  for (const reason of ['stopped', 'interrupted']) {
    const session = new review.AutoReviewSession({ enabled: true }, { maxDurationMs: 15 })
    t.after(() => session.dispose())
    const user = new AbortController()
    let reviewerSignal
    const pending = session.inspect({
      task: 'Implement feature', criteria: ['works'], answer: 'Done', evidence: [], signal: user.signal,
      judge: ({ signal }) => {
        reviewerSignal = signal
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      },
    })
    assert.equal(reviewerSignal?.aborted, false)
    if (reason === 'stopped') user.abort()
    else session.interrupt()
    assert.equal(reviewerSignal.aborted, true)
    assert.equal((await pending).reason, reason)
    if (reason === 'stopped') session.dispose()
    t.mock.timers.tick(15)
    assert.equal(session.timedOut, false)
  }
})

test('session normalizes repeated whitespace so no-op rewrites stop', async t => {
  const session = new review.AutoReviewSession({ enabled: true, maxPasses: 4 })
  t.after(() => session.dispose())
  const evidence = [{ id: 'read-1', source: 'read_file', status: 'success', content: 'missing', target: 'src/handler.ts' }]
  const first = await session.inspect({ task: 'Fix input', criteria: ['validation'], answer: 'No validation', evidence, judge: judgeReturning(issue) })
  assert.equal(first.action, 'correct')
  const second = await session.inspect({ task: 'Fix input', criteria: ['validation'], answer: 'No   validation', evidence, judge: judgeReturning(issue) })
  assert.equal(second.reason, 'no_progress')
})
