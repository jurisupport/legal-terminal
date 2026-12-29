import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

// Run the main process handlers without a desktop session.
const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
function section(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}
const handlers = {}
const workspaceWindows = new Set()
const detachedWindows = new WeakMap()
const owners = new Map()
const away = { x: -3000, y: 900 }
let cursor = away
let lastWindow
let nextId = 1
const context = {
  workspaceWindows, detachedWindows, setTimeout,
  focusWindowInput: win => { win.focusChecks++ },
  ipcMain: { handle: (key, fn) => { handlers[key] = fn } },
  screen: { getCursorScreenPoint: () => cursor },
  BrowserWindow: {
    fromId: id => [...workspaceWindows].find(win => win.id === id),
    fromWebContents: sender => [...workspaceWindows].find(win => win.webContents === sender),
    getAllWindows: () => [...workspaceWindows]
  },
  moveWorkspaceAgentTab: (id, owner) => owners.set(id, owner),
  createWindow: (_main, opts) => makeWindow(1000, opts)
}
function evaluate(code, locals = {}) {
  vm.runInNewContext(ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText, { ...context, ...locals })
}
function makeWindow(x, opts = {}) {
  const id = nextId++
  const docOnly = !!opts.docOnly
  const detached = docOnly || !!opts.termOnly
  const win = {
    id, received: [], minimized: false, focusChecks: 0,
    isDestroyed: () => false, isVisible: () => true,
    isMinimized: () => win.minimized, restore: () => { win.minimized = false },
    getBounds: () => ({ x, y: 0, width: 900, height: 700 }),
    getContentBounds: () => ({ x, y: 30, width: 900, height: 670 }),
    focus: () => {},
    webContents: {
      id: 100 + id,
      isDestroyed: () => false, isLoadingMainFrame: () => false, isCrashed: () => false,
      getZoomFactor: () => 1.5,
      send: (name, payload) => { assert.equal(name, 'tabs:receive'); win.received.push(payload) },
      executeJavaScript: code => vm.runInNewContext(code, { document: {
        elementFromPoint: (cx, cy) => {
          const bar = { dataset: { dropSide: cx < 300 ? 'left' : 'right' } }
          const pane = { querySelector: () => bar }
          return { closest: selector => selector.startsWith('.tabs') ? cy < 32 ? bar : null : pane }
        }
      } })
    }
  }
  evaluate(section('  workspaceWindows.add(win)', '  const observerId = win.webContents.id'), { win, opts, detached, docOnly })
  lastWindow = win
  return win
}
evaluate(section('let pendingTabDrag:', '// 새 창 (새 작업환경)') +
  section("ipcMain.handle('tabs:beginDrag'", '// 앱 정보 핑'))
const call = (win, method, arg) => handlers['tabs:' + method]({ sender: win.webContents }, arg)
const main = makeWindow(-900)
const original = makeWindow(0)
const agent = { kind: 'terminal', tab: { kind: 'agent', id: 'agent', side: 'right' } }
const doc = { kind: 'doc', tab: { id: 'doc', path: '/test.md', side: 'left' } }
async function detach(win, payload) {
  cursor = away
  call(win, 'beginDrag', payload)
  assert.equal((await call(win, 'endDrag')).removeSource, true)
  const detached = lastWindow
  call(detached, 'ready')
  assert.equal(detached.received.length, 1)
  return detached
}
const child = await detach(original, agent)
assert.equal(original.focusChecks, 1, 'reconnect input in the source when the native drag ends')
assert.equal(main.focusChecks, 0, 'leave unrelated workspaces alone')
assert.equal(owners.get('agent'), child.webContents.id)
call(child, 'beginDrag', agent)
assert.equal((await call(main, 'endDrag')).action, 'none')
call(original, 'dropOnTabBar', { side: 'left' })
call(original, 'dropOnTabBar', { side: 'right' })
assert.equal((await call(child, 'endDrag')).removeSource, true)
assert.equal(original.received.length, 1)
assert.equal(original.received[0].tab.side, 'left')
assert.equal(owners.get('agent'), original.webContents.id)

const docWindow = await detach(original, doc)
call(docWindow, 'beginDrag', doc)
cursor = { x: 390, y: 300 }
assert.equal((await call(docWindow, 'endDrag')).removeSource, true)
assert.equal(original.received.at(-1).tab.id, 'doc')
assert.equal(original.received.at(-1).tab.side, 'left', 'content coordinates account for zoom')
assert.equal(lastWindow, docWindow, 'a pane drop must not create a new window')

// The source can finish before the other renderer reports its drop.
cursor = away
call(child, 'beginDrag', agent)
const count = original.received.length
const finishing = call(child, 'endDrag', true)
call(original, 'dropOnTabBar', { side: 'left' })
assert.equal((await finishing).removeSource, true)
assert.equal(original.received.length, count + 1, 'late drop reaches the original window once')
assert.equal(original.received.at(-1).tab.side, 'left')
assert.equal(lastWindow, docWindow, 'late drop must not tear out a second time')

// A native title bar has no DOM target. The cursor may move after mouse-up.
cursor = { x: 635, y: 18 }
call(docWindow, 'beginDrag', doc)
const headerDrop = call(docWindow, 'endDrag', true)
cursor = away
assert.equal((await headerDrop).removeSource, true)
assert.equal(original.received.at(-1).tab.id, 'doc')
assert.equal(original.received.at(-1).tab.side, 'left')
assert.equal(lastWindow, docWindow)

for (cursor of [away, { x: 1100, y: 320 }]) {
  call(docWindow, 'beginDrag', doc)
  assert.equal((await call(docWindow, 'endDrag', true)).action, 'none')
  assert.equal(lastWindow, docWindow, 'a lone detached tab stays put on a missed drop')
}

call(original, 'beginDrag', agent)
cursor = { x: 390, y: 72 }
assert.equal((await call(original, 'endDrag')).removeSource, false, 'title bar offset and zoom')
call(original, 'beginDrag', agent)
cursor = away
call(original, 'dropOnTabBar', { side: 'right' })
assert.equal((await call(original, 'endDrag')).action, 'none', 'same-side reorder')
assert.equal(lastWindow, docWindow)

call(child, 'beginDrag', agent)
call(docWindow, 'dropOnTabBar', { side: 'left' })
assert.equal((await call(child, 'endDrag')).action, 'none', 'incompatible window must not consume a tab')
const nested = await detach(docWindow, doc)
workspaceWindows.delete(docWindow)
original.minimized = true
assert.equal(call(nested, 'returnToWindow', doc).removeSource, true)
assert.equal(original.minimized, false)
assert.equal(original.received.at(-1).tab.id, 'doc')
workspaceWindows.delete(original)
assert.equal(call(nested, 'returnToWindow', doc).action, 'none', 'keep tab if origin closed')
assert.equal(main.received.length, 0, 'do not silently change workspace')
console.log('PASS: cross-window drops, zoom, reordering, ownership, original-window return and closed targets')
