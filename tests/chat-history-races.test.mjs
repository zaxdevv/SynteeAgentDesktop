// node --test tests/chat-history-races.test.mjs
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { useChatStore } from '../src/renderer/src/store/chat.store.ts'
import { createHistoryLoader, forkWindow } from '../src/renderer/src/pages/Chat/chatFeed.ts'

const state = useChatStore.getState
const row = (chatId, n, content = String(n)) => ({ chatId, id: `${chatId}-${n}`, createdAt: n, content, role: 'user' })
const rows = (chatId, first, count) => Array.from({ length: count }, (_, i) => row(chatId, first + i))
const page = (messages, hasMore = false) => ({ messages, hasMore })

// Only IPC is deferred. Navigation, history writes, LRU, busy ownership and
// request invalidation are the actual renderer implementations.
function pendingReads() {
  const requests = []
  const loader = createHistoryLoader(state, (...args) => {
    const d = Promise.withResolvers()
    requests.push({ args, ...d })
    return d.promise
  })
  return { loader, requests }
}

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState(), true)
  state().setChats([{ id: 'a' }, { id: 'b' }])
  state().setCurrentChat('a')
})

test('A → B → A: a late failure and a late success cannot release or replace the second A', async () => {
  const { loader, requests } = pendingReads()
  const first = loader.load('a')
  state().setCurrentChat('b')
  const middle = loader.load('b')
  state().setCurrentChat('a')
  const last = loader.load('a')
  assert.equal(state().messagesByChat.a, undefined, 'a pending miss is not an empty cache hit')
  requests[0].reject(new Error('stale'))
  requests[1].resolve(page([row('b', 1)]))
  await Promise.all([first, middle])
  assert.deepEqual(state().messages, [])
  assert.equal(state().messagesByChat.b, undefined)
  requests[2].resolve(page([row('a', 2)], true))
  await last
  assert.deepEqual(state().messages, [row('a', 2)])
  assert.equal(state().hasOlderMessages, true)
})

test('A → B → A without an intervening read still invalidates a delayed refresh', async () => {
  const { loader, requests } = pendingReads()
  const cached = rows('a', 1, 55)
  state().setMessages(cached)
  const refresh = loader.load('a')
  state().setCurrentChat('b')
  assert.deepEqual(state().messages, [])
  state().setCurrentChat('a')
  assert.equal(state().messages, cached)
  requests[0].resolve(page(rows('a', 21, 50), true))
  await refresh
  assert.equal(state().messages, cached)
  assert.equal(state().hasOlderMessages, false)
})

test('cache hit refresh bridges a gap to the cached ancestors without dropping history', async () => {
  state().setMessagesWindow('a', rows('a', 2, 50), true)
  state().setCurrentChat('b')
  state().setCurrentChat('a')
  let reads = 0
  const loader = createHistoryLoader(state, async (chatId, limit, before, id) => {
    reads++
    if (before === undefined) return page(rows('a', 202, 50), true)
    if (before === 202 && id === 'a-202') return page(rows('a', 152, 50), true)
    if (before === 152 && id === 'a-152') return page(rows('a', 102, 50), true)
    if (before === 102 && id === 'a-102') return page(rows('a', 52, 50), true)
    if (before === 52 && id === 'a-52') return page(rows('a', 2, 50), true)
    if (before === 2 && id === 'a-2') return page(rows('a', 1, 1), false)
    throw new Error(`unexpected cursor ${before}/${id}`)
  })
  const changed = await loader.load('a')
  assert.equal(changed, true)
  assert.equal(reads, 5)
  assert.deepEqual(state().messages, rows('a', 2, 250))
  assert.equal(state().messagesByChat.a.messages, state().messages)
  assert.equal(state().hasOlderMessages, true)
})

test('compact while a page is prepended must not mistake the old suffix for newly sent messages', async () => {
  const { loader, requests } = pendingReads()
  state().setMessagesWindow('a', rows('a', 51, 50), true)
  const compact = loader.load('a', true)
  state().prependOlderMessages('a', rows('a', 1, 50), false)
  const local = row('a', 102, 'local')
  state().addMessage(local)
  const fresh = [row('a', 100, 'divider'), row('a', 101)]
  requests[0].resolve(page(fresh, true))
  await compact
  assert.deepEqual(state().messages.map(m => m.id).slice(0, 5), ['a-100', 'a-101', 'a-102'])
  assert.deepEqual(state().messages, [...fresh, local])
})

test('compact and cache refresh do not undo a newer same-chat restore', async () => {
  const { loader, requests } = pendingReads()
  state().setMessages(rows('a', 1, 8))
  const refresh = loader.load('a')
  const compact = loader.load('a', true)
  const restored = rows('a', 1, 3)
  state().setMessages(restored)
  requests[1].resolve(page([row('a', 9)]))
  requests[0].resolve(page(rows('a', 1, 8)))
  await Promise.all([refresh, compact])
  assert.equal(state().messages, restored)
  assert.equal(state().messagesByChat.a.messages, restored)
})

test('deleting the last chat during a miss cannot resurrect the visible window or the LRU', async () => {
  state().setChats([{ id: 'a' }])
  const { loader, requests } = pendingReads()
  const load = loader.load('a')
  state().dropChatState('a')
  state().setChats([])
  requests[0].resolve(page([row('a', 3)], true))
  await load
  assert.equal(state().currentChatId, null)
  assert.deepEqual(state().messages, [])
  assert.equal(state().messagesByChat.a, undefined)
  assert.deepEqual(state().cacheOrder, [])
  assert.equal(state().hasOlderMessages, false)
})

test('background and foreground pagination own separate visible loading flags', () => {
  state().setMessagesWindow('a', rows('a', 51, 50), true)
  const background = state().beginOlderRequest('a', state().historySession, 'background')
  assert.ok(background)
  assert.equal(state().isLoadingOlder, false)
  assert.equal(state().isLoadingOlderBackground, true)
  assert.equal(state().beginOlderRequest('a', state().historySession, 'foreground'), null)
  state().finishOlderRequest(background)
  assert.equal(state().isLoadingOlder, false)
  assert.equal(state().isLoadingOlderBackground, false)
  const foreground = state().beginOlderRequest('a', state().historySession, 'foreground')
  assert.ok(foreground)
  assert.equal(state().isLoadingOlder, true)
  assert.equal(state().isLoadingOlderBackground, false)
  state().finishOlderRequest(foreground)
  assert.equal(state().isLoadingOlder, false)
})

test('late finally after deletion does not release the new cursor owner', () => {
  state().setMessagesWindow('a', rows('a', 2, 2), true)
  const owner = state().beginOlderRequest('a', state().historySession)
  assert.ok(owner)
  state().dropChatState('a')
  assert.equal(state().olderRequest, null)
  assert.equal(state().isLoadingOlder, false)
  state().setCurrentChat('b')
  state().setMessagesWindow('b', rows('b', 3, 2), true)
  const next = state().beginOlderRequest('b', state().historySession)
  assert.ok(next)
  state().finishOlderRequest(owner)
  assert.equal(state().olderRequest, next)
  assert.equal(state().isLoadingOlder, true)
  state().finishOlderRequest(next)
  assert.equal(state().isLoadingOlder, false)
})

test('fork: page backwards from the actual fork cursor, not the source; full cache survives a revisit', async () => {
  const source = rows('a', 1, 127)
  const copy = rows('b', 1, 127)
  state().setMessages(source)
  const tail = forkWindow('b', copy)
  assert.equal(tail.messages.length, 50)
  assert.equal(tail.hasMore, true)
  state().setCurrentChat('b')
  state().setMessagesWindow('b', tail.messages, tail.hasMore)
  for (const offset of [77, 27]) {
    assert.equal(state().messages[0].id, copy[offset].id)
    const start = Math.max(0, offset - 50)
    state().prependOlderMessages('b', copy.slice(start, offset), start > 0)
  }
  state().setCurrentChat('a')
  assert.equal(state().messages, source)
  state().setCurrentChat('b')
  const { loader, requests } = pendingReads()
  const refresh = loader.load('b')
  requests[0].resolve(page(copy.slice(-50), true))
  await refresh
  assert.deepEqual(state().messages, copy)
  assert.equal(state().hasOlderMessages, false)
})
