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
  matches: selector => selector.startsWith('input,'),
  focus: () => { document.activeElement = input },
  checkVisibility: () => true,
  closest: () => null
}
const hidden = { checkVisibility: () => false }
const document = {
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
const { macEditMenu, toggleMacDictation } = vm.runInNewContext(
  src.slice(start, end + 2) + '\n;({ macEditMenu, toggleMacDictation })', { electron, console }
)
const items = macEditMenu().submenu.items
assert.match(items[0].label, /받아쓰기|Dictation/)
assert.equal(items[2].role, 'undo')
items[0].click()
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(sent, ['startDictation:'])
document.activeElement = null
await toggleMacDictation(win)
assert.equal(document.activeElement, input)
assert.equal(sent.length, 2)
document.activeElement = { matches: () => true } // protected field
await toggleMacDictation(win)
document.activeElement = null
document.querySelector = () => ({}) // modal
await toggleMacDictation(win)
document.querySelector = () => null
document.querySelectorAll = () => [input, { ...input }] // ambiguous split view
await toggleMacDictation(win)
assert.equal(document.activeElement, null)
document.activeElement = input
const pending = toggleMacDictation(win)
focused = false
await pending
assert.equal(sent.length, 2)
console.log('Mac dictation menu, focus, protected fields, dialogs, split view and window switching passed')
