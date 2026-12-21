/* global require, __dirname, setTimeout, clearTimeout */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const hookPath = path.join(__dirname, '..', 'src', 'renderer', 'src', 'hooks', 'usePendingChatDelete.ts')
const hookSource = fs.readFileSync(hookPath, 'utf8')
const sidebarSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'layout', 'Sidebar', 'Sidebar.tsx'),
  'utf8',
)

function loadHook(mocks) {
  const js = ts.transpile(hookSource, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 })
  const module = { exports: {} }
  const context = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'react') return mocks.react
      if (id.includes('Toast')) return { useToast: { getState: () => ({ add: mocks.toast }) } }
      if (id.endsWith('/types')) return {}
      throw new Error(`Unexpected import: ${id}`)
    },
    window: { confirm: mocks.confirm, syntee: { chat: { delete: mocks.deleteChat } } },
    setTimeout,
    clearTimeout,
    console,
  }
  vm.runInNewContext(js, context, { filename: hookPath })
  return module.exports
}

function createHookHarness() {
  const slots = []
  let cursor = 0
  let effects = []
  const render = () => {
    cursor = 0
    effects = []
    const value = hook.usePendingChatDelete({
      delayMs: 25,
      onDeleted: (chat) => deleted.push(chat.id),
      getCascadeWarning: () => warning,
      isChatRunning: () => Boolean(runToken),
      getActiveRunToken: () => runToken,
    })
    for (const effect of effects) effect()
    return value
  }
  const react = {
    useState: (initial) => {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef: (initial) => {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useCallback: (callback) => { cursor++; return callback },
    useEffect: (effect) => { cursor++; effects.push(effect) },
  }
  let warning = null
  let runToken = null
  const deleted = []
  const calls = { confirms: [], deletes: [], toasts: [] }
  const hook = loadHook({
    react,
    toast: (message, type) => calls.toasts.push({ message, type }),
    confirm: (message) => { calls.confirms.push(message); return true },
    deleteChat: async (id) => { calls.deletes.push(id); return { ok: true } },
  })
  return {
    render: () => render(),
    deleted,
    calls,
    setWarning: (value) => { warning = value },
    setRunToken: (value) => { runToken = value },
  }
}

test('chat deletion chooses the nearest non-archived adjacent chat', () => {
  const { chooseChatAfterDeletion } = loadHook({ react: {}, toast: () => {}, confirm: () => true, deleteChat: async () => ({ ok: true }) })
  const chats = [
    { id: 'left', isArchived: false },
    { id: 'deleted', isArchived: false },
    { id: 'right', isArchived: true },
    { id: 'far', isArchived: false },
  ]
  assert.equal(chooseChatAfterDeletion(chats, 'deleted', 'deleted'), 'left')
  assert.equal(chooseChatAfterDeletion(chats, 'deleted', 'other'), 'other')
})

test('one click schedules deletion and cancel prevents IPC', async () => {
  const harness = createHookHarness()
  const api = harness.render()
  assert.equal(api.requestDelete({ id: 'chat-1', title: 'Chat' }), true)
  await new Promise(resolve => setTimeout(resolve, 0))
  const pending = harness.render()
  assert.equal(pending.pending.get('chat-1').status, 'pending')
  pending.cancelDelete('chat-1')
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.deepEqual(harness.calls.deletes, [])
  assert.deepEqual(harness.deleted, [])
})

test('late cascade checks cannot restore a cancelled deletion', async () => {
  let resolveWarning
  const harness = createHookHarness()
  harness.setWarning(new Promise(resolve => { resolveWarning = resolve }))
  const api = harness.render()
  api.requestDelete({ id: 'chat-2', title: 'Chat' })
  harness.render().cancelDelete('chat-2')
  resolveWarning(null)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(harness.render().pending.has('chat-2'), false)
  assert.deepEqual(harness.calls.deletes, [])
})

test('active run requires consent and completed run timestamp is not active', async () => {
  const harness = createHookHarness()
  harness.setRunToken('active-run-1')
  const api = harness.render()
  api.requestDelete({ id: 'active', title: 'Active' })
  assert.equal(harness.calls.confirms.length, 1)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(harness.calls.deletes, ['active'])
  assert.match(sidebarSource, /run\.status === 'running' \|\| run\.status === 'queued' \|\| run\.status === 'compacting'/)
  assert.match(sidebarSource, /chooseChatAfterDeletion\(chatsBeforeDeletion, chat\.id, currentChatId\)/)
})
