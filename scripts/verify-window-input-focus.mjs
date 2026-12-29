import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
let recovery, inputFocus, focusListener, mouseListener, menuClick
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'recoverWindowInput') recovery = node
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'focusWindowInput') inputFocus = node
  if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'win.on' &&
      node.arguments[0]?.text === 'focus') focusListener = node.arguments[1]
  if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'win.webContents.on' &&
      node.arguments[0]?.text === 'before-mouse-event') mouseListener = node.arguments[1]
  if (ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
    ts.isPropertyAssignment(property) && property.name.getText(parsed) === 'label' &&
    property.initializer.text === '입력 다시 활성화')) {
    menuClick = node.properties.find((property) =>
      ts.isPropertyAssignment(property) && property.name.getText(parsed) === 'click')?.initializer
  }
  ts.forEachChild(node, visit)
}
visit(parsed)
function evaluate(node, context) {
  assert.ok(node, 'locate the recovery helper, focus listener and recovery menu in the actual source')
  const code = ts.transpileModule(`(${node.getText(parsed)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText
  return vm.runInNewContext(code, context)
}

// ponytail: Electron objects are mocked; this checks recovery wiring, not the native lock's cause.
function makeWindow(id, { destroyed = false, enabled = true, contentsDestroyed = false, devTools = false, focused = false, windowFocused = true } = {}) {
  const calls = []
  const unexpected = () => assert.fail('input recovery must not reload or close the window')
  return {
    id, calls,
    isDestroyed: () => destroyed,
    isEnabled: () => enabled,
    isFocused: () => windowFocused,
    blur: () => calls.push('blur'),
    focus: () => calls.push('focus'),
    blurWebView: () => calls.push('blurWebView'),
    focusOnWebView: () => calls.push('focusOnWebView'),
    close: unexpected, destroy: unexpected, reload: unexpected,
    webContents: {
      isDestroyed: () => contentsDestroyed,
      isDevToolsFocused: () => devTools,
      isFocused: () => focused,
      focus: () => calls.push('webContents.focus'),
      reload: unexpected, forcefullyCrashRenderer: unexpected
    }
  }
}
const focusWindowInput = evaluate(inputFocus, {})
const recoverWindowInput = evaluate(recovery, { focusWindowInput })
const mainWindow = makeWindow(1)
const secondaryWindow = makeWindow(2)
const recovered = ['blurWebView', 'blur', 'focus', 'webContents.focus', 'focusOnWebView']
recoverWindowInput(secondaryWindow)
assert.deepEqual(secondaryWindow.calls, recovered, 'recovery restores the window before the web contents')
assert.deepEqual(mainWindow.calls, [], 'recovering another window leaves the main window untouched')
recoverWindowInput(null)
for (const state of [{ destroyed: true }, { enabled: false }, { contentsDestroyed: true }, { devTools: true }]) {
  const win = makeWindow(3, state)
  recoverWindowInput(win)
  assert.deepEqual(win.calls, [], `unsafe recovery is ignored: ${JSON.stringify(state)}`)
}

for (const state of [{}, { destroyed: true }, { contentsDestroyed: true }, { devTools: true }, { enabled: false }, { focused: true }, { windowFocused: false }]) {
  const win = makeWindow(4, state)
  evaluate(focusListener, {
    win,
    focusWindowInput,
    stopWindowAttention: (target) => {
      assert.equal(target, win)
      target.calls.push('stopWindowAttention')
    }
  })()
  assert.deepEqual(win.calls,
    state.destroyed || state.contentsDestroyed || state.devTools || state.enabled === false || state.windowFocused === false
      ? ['stopWindowAttention'] : ['stopWindowAttention', ...(!state.focused ? ['webContents.focus'] : []), 'focusOnWebView'],
    'window activation restores input only for live contents outside developer tools')

  win.calls.length = 0
  const onMouse = evaluate(mouseListener, { win, focusWindowInput })
  const event = { preventDefault: () => assert.fail('normal mouse input must not be cancelled') }
  for (const type of ['mouseMove', 'mouseUp', 'mouseWheel']) onMouse(event, { type })
  assert.deepEqual(win.calls, [], 'hover, drag movement and release must not change focus')
  onMouse(event, { type: 'mouseDown' })
  assert.deepEqual(win.calls,
    state.destroyed || state.contentsDestroyed || state.devTools || state.enabled === false || state.windowFocused === false
      ? [] : [...(!state.focused ? ['webContents.focus'] : []), 'focusOnWebView'],
    'click repairs widget focus even when native webContents reports focused, without blurring selection or IME')
}

let focusedWindow = mainWindow
const lookups = []
const click = evaluate(menuClick, {
  recoverWindowInput, mainWindow,
  BrowserWindow: {
    fromId: (id) => { lookups.push(id); return id === secondaryWindow.id ? secondaryWindow : null },
    getFocusedWindow: () => { lookups.push('focused'); return focusedWindow }
  }
})
secondaryWindow.calls.length = 0
click({}, { id: secondaryWindow.id })
assert.deepEqual(lookups, [secondaryWindow.id], 'the clicked window is resolved by its own id')
assert.deepEqual(secondaryWindow.calls, recovered, 'the clicked window receives recovery')
assert.deepEqual(mainWindow.calls, [], 'the menu must not redirect recovery to the main window')
lookups.length = 0
click({}, { id: 999 })
assert.deepEqual(lookups, [999], 'a vanished clicked window must not redirect to another window')
assert.deepEqual(mainWindow.calls, [])
click({}, undefined)
assert.deepEqual(mainWindow.calls, recovered, 'without a clicked window, recover the focused window')
assert.equal(lookups.at(-1), 'focused')
focusedWindow = null
click({}, undefined)
assert.deepEqual(mainWindow.calls, recovered, 'without a focused window, do nothing')
console.log('window input recovery preserves window ownership, native modal guards and developer-tool focus')

// Run the actual listeners together so the warning and its asynchronous reply
// share the same per-window state, just as they do inside createWindow.
const start = source.indexOf('  let lastRendererRecoveryAt')
const end = source.indexOf('  let revealed =', start)
assert.ok(start >= 0 && end > start)
const listeners = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText
const events = new Map()
const on = (name, fn) => events.set(name, fn)
const prompts = []
const win = makeWindow(5)
win.on = win.webContents.on = on
win.webContents.forcefullyCrashRenderer = () => win.calls.push('restart')
vm.runInNewContext(listeners, {
  win, focusWindowInput, AbortController, closeGuardReady: true, setImmediate,
  console: { error: () => {} },
  dialog: { showMessageBox: (owner, opts) => new Promise(resolve => {
    assert.equal(owner, win)
    prompts.push({ opts, resolve })
  }) }
})
const settle = () => new Promise(resolve => setImmediate(resolve))
events.get('unresponsive')()
events.get('unresponsive')()
assert.equal(prompts.length, 1, 'a stall opens just one warning')
assert.ok(events.has('responsive'), 'a recovered renderer must dismiss its stale modal warning')
events.get('responsive')()
assert.equal(prompts[0].opts.signal.aborted, true)
prompts[0].resolve({ response: 1 })
await settle()
assert.ok(!win.calls.includes('restart'), 'a late reload response cannot restart a recovered renderer')
assert.ok(win.calls.includes('focusOnWebView'), 'the recovered window accepts input again')
events.get('unresponsive')()
prompts[1].resolve({ response: 0 })
await settle()
assert.ok(!win.calls.includes('restart'), 'waiting preserves unsaved work')
events.get('unresponsive')()
prompts[2].resolve({ response: 1 })
await settle()
assert.equal(win.calls.filter(call => call === 'restart').length, 1, 'explicit reload still works during a hang')
console.log('renderer recovery releases the stale warning and ignores a late reload')
