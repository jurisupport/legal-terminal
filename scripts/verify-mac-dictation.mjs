// Exercise the packaged menu callback without activating a microphone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const src = fs.readFileSync(new URL('../out/main/index.js', import.meta.url), 'utf8')
const start = src.indexOf('function macEditMenu(')
const end = src.indexOf('\n}', src.indexOf('async function toggleMacDictation(', start))
assert.ok(start > 0 && end > start, 'Build the app before running this check')
const sent = []
class MenuItem {
  constructor(options) {
    Object.assign(this, options)
    if (this.role === 'editMenu') {
      this.submenu = {
        items: [{ role: 'undo' }],
        insert(index, item) { this.items.splice(index, 0, item) }
      }
    }
  }
}
let focused = true
const input = {
  matches: selector => selector.startsWith('input,') || selector.startsWith('.term-pane'),
  value: '작업 초안',
  select: () => { input.selected = true },
  focus: () => { document.activeElement = input },
  checkVisibility: () => true,
  closest: () => null
}
const hidden = { checkVisibility: () => false }
const document = {
  execCommand: command => {
    assert.equal(command, 'delete')
    assert.equal(document.activeElement, input)
    assert.ok(input.selected)
    input.value = ''
  },
  activeElement: input, hasFocus: () => true, querySelector: () => null,
  querySelectorAll: () => [hidden, input]
}
const win = {
  isDestroyed: () => false, isEnabled: () => true, isFocused: () => focused,
  webContents: {
    isDestroyed: () => false, isDevToolsFocused: () => false, isFocused: () => true,
    executeJavaScript: code => vm.runInNewContext(code, { document })
  }
}
const electron = {
  MenuItem, BrowserWindow: { getFocusedWindow: () => win },
  Menu: { sendActionToFirstResponder: command => sent.push(command) }
}
const { macEditMenu, toggleMacDictation, clearMacAgentInput } = vm.runInNewContext(
  src.slice(start, end + 2) + '\n;({ macEditMenu, toggleMacDictation, clearMacAgentInput })', { electron, console }
)
const items = macEditMenu().submenu.items
assert.match(items[0].label, /받아쓰기|Dictation/)
assert.equal(items[0].accelerator, 'Command+Control+Shift+M')
assert.equal(items[1].accelerator, 'Command+Control+Shift+K')
assert.equal(items[3].role, 'undo')
items[0].click()
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(sent, ['startDictation:'])
document.activeElement = null
items[0].click()
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(sent, ['startDictation:', 'stopDictation:'])
assert.equal(input.value, '작업 초안')
await toggleMacDictation(win)
assert.equal(document.activeElement, input)
assert.equal(sent.at(-1), 'startDictation:')
items[1].click()
await new Promise(resolve => setImmediate(resolve))
assert.equal(input.value, '')
assert.equal(document.activeElement, input)
assert.deepEqual(sent, ['startDictation:', 'stopDictation:', 'startDictation:', 'stopDictation:'])
// A second press before the focus check returns must cancel the pending start.
await Promise.all([toggleMacDictation(win), toggleMacDictation(win)])
assert.equal(sent.length, 4)
input.value = '남겨둘 초안'
input.selected = false
document.activeElement = { matches: () => true } // protected field
await toggleMacDictation(win)
await clearMacAgentInput(win)
document.activeElement = { matches: selector => selector.startsWith('input,') } // search
await clearMacAgentInput(win)
document.activeElement = { isContentEditable: true, matches: () => false }
await clearMacAgentInput(win)
document.activeElement = null
document.querySelector = () => ({}) // modal
await toggleMacDictation(win)
await clearMacAgentInput(win)
document.querySelector = () => null
document.querySelectorAll = () => [input, { ...input }] // ambiguous split view
await toggleMacDictation(win)
await clearMacAgentInput(win)
assert.equal(document.activeElement, null)
assert.equal(input.value, '남겨둘 초안')
assert.equal(input.selected, false)
document.activeElement = input
const pending = toggleMacDictation(win)
focused = false
await pending
await clearMacAgentInput(win)
assert.equal(input.value, '남겨둘 초안')
assert.equal(sent.length, 4)
console.log('Mac start/stop, pending cancellation, clear, focus, protected fields, dialogs, split view and window switching passed')
