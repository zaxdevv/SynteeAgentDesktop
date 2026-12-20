// node --test src/renderer/src/pages/Chat/chatFeed.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCompactStream, followIfPinned, selectShowLiveBubble } from './chatFeed.ts'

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
