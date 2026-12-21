// node --test src/renderer/src/pages/Chat/chatFeed.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createCompactStream,
  createHistoryRequestLedger,
  followIfPinned,
  isHistoryRequestCurrent,
  forkWindow,
  restorePrependScroll,
  selectLatestMessages,
  selectShowLiveBubble,
} from './chatFeed.ts'

function fakeFrames(t) {
  const frames = new Map()
  let id = 0
  globalThis.requestAnimationFrame = callback => { frames.set(++id, callback); return id }
  globalThis.cancelAnimationFrame = key => frames.delete(key)
  t.after(() => {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  return () => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback()
    return callbacks.length
  }
}

test('live row visibility is stable across id promotion, text flushes and tool progress', () => {
  const idle = { msgId: null, isTyping: false, text: '', iters: [], steps: [], toolProgress: {} }
  const select = live => selectShowLiveBubble({ currentChatId: 'a', liveByChat: { a: live } })
  assert.equal(select(idle), false)
  assert.equal(select({ ...idle, isTyping: true, msgId: 'streaming-pending' }), true)
  for (let i = 1; i <= 1000; i++) {
    assert.equal(select({ ...idle, msgId: 'id', text: 'x'.repeat(i) }), true)
  }
  assert.equal(select({ ...idle, msgId: 'id', toolProgress: { task: {} } }), true)
  assert.equal(select({ ...idle, msgId: 'id' }), false)
})

test('compact: 1000 chunks, one frame; virtual unmount keeps text but cancels work', t => {
  const flush = fakeFrames(t)
  const stream = createCompactStream()
  const seen = []
  const unsubscribe = stream.subscribe(() => seen.push(stream.get('a')))
  for (let i = 0; i < 1000; i++) stream.append('a', 'x')
  assert.equal(flush(), 1)
  assert.deepEqual(seen, ['x'.repeat(1000)])
  stream.append('a', 'y')
  unsubscribe()
  stream.append('a', 'z')
  stream.append('b', 'other')
  assert.equal(flush(), 0)
  assert.equal(stream.get('a'), 'x'.repeat(1000) + 'yz')
  stream.reset('a')
  assert.equal(stream.get('a'), '')
  assert.equal(stream.get('b'), 'other')
})

test('deferred follow respects reading above the bottom and switching chats', t => {
  const flush = fakeFrames(t)
  const pinned = { current: true }
  let current = 'a'
  const calls = []
  const follow = () => followIfPinned('a', pinned, () => current, instant => calls.push(instant))
  follow()
  pinned.current = false
  flush()
  follow()
  assert.equal(flush(), 0)
  pinned.current = true
  follow()
  current = 'b'
  flush()
  assert.deepEqual(calls, [])
  current = 'a'
  follow()
  flush()
  assert.deepEqual(calls, [true])
})

test('history ledger rejects stale A -> B -> A completions', () => {
  const ledger = createHistoryRequestLedger()
  const a1 = ledger.begin('a')
  const b = ledger.begin('b')
  const a2 = ledger.begin('a')
  assert.equal(ledger.isCurrent(a1), false)
  assert.equal(ledger.isCurrent(b), true)
  assert.equal(ledger.isCurrent(a2), true)
  ledger.finish(a1)
  assert.equal(ledger.isCurrent(a2), true)
  ledger.cancel(b)
  assert.equal(ledger.isCurrent(b), false)
  ledger.finish(a2)
  assert.equal(ledger.isCurrent(a2), false)
})

test('history ledger cancels pending request on error without blocking retry', () => {
  const ledger = createHistoryRequestLedger()
  const failed = ledger.begin('chat')
  assert.equal(ledger.isCurrent(failed), true)
  ledger.cancel(failed)
  assert.equal(ledger.isCurrent(failed), false)
  const retry = ledger.begin('chat')
  assert.equal(retry.sequence, failed.sequence + 1)
  assert.equal(ledger.isCurrent(retry), true)
})

test('history request owner rejects a response after chat switch or owner replacement', () => {
  const owner = Symbol('older')
  const state = { currentChatId: 'a', historySession: 4, olderRequest: owner }
  const request = { chatId: 'a', session: 4, owner }
  assert.equal(isHistoryRequestCurrent(request, state), true)
  state.historySession = 5
  assert.equal(isHistoryRequestCurrent(request, state), false)
  state.historySession = 4
  state.olderRequest = Symbol('new-owner')
  assert.equal(isHistoryRequestCurrent(request, state), false)
})

test('fork window canonicalizes equal timestamps before selecting the cursor page', () => {
  const source = Array.from({ length: 70 }, (_, index) => ({
    chatId: 'fork', id: `m${String(index).padStart(3, '0')}`,
    createdAt: index < 30 ? index : 30 + Math.floor((index - 30) / 3),
  })).reverse()
  const selected = forkWindow('fork', source)
  assert.ok(selected)
  assert.deepEqual(selected.messages, [...source].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(-50))
  assert.equal(selected.hasMore, true)
  assert.equal(forkWindow('fork', [...source, { ...source[0], chatId: 'other' }]), null)
})

test('prepend restore preserves reader offset and rejects a stale chat snapshot', () => {
  const element = { scrollHeight: 1800, scrollTop: 300 }
  const snapshot = { oldScrollHeight: 1200, oldScrollTop: 240, chatId: 'a' }
  assert.equal(restorePrependScroll(snapshot, element, 'b'), false)
  assert.equal(element.scrollTop, 300)
  assert.equal(restorePrependScroll(snapshot, element, 'a'), true)
  assert.equal(element.scrollTop, 840)
  assert.equal(restorePrependScroll(snapshot, { scrollHeight: 1200, scrollTop: 240 }, 'a'), false)
})

test('latest message window keeps only the requested tail', () => {
  const messages = Array.from({ length: 125 }, (_, id) => id)
  assert.deepEqual(selectLatestMessages(messages, 50), messages.slice(-50))
  assert.deepEqual(selectLatestMessages(messages, 0), [])
  assert.deepEqual(selectLatestMessages(messages, 200), messages)
})
