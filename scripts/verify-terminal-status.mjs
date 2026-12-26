import assert from 'node:assert/strict'
import {
  getClaudeIdleStatus,
  isClaudeInputPromptLine,
  stripAnsi
} from '../src/renderer/src/terminal/statusTracker.ts'

assert.equal(stripAnsi('\x1b[32mhello\x1b[0m'), 'hello')
assert.equal(isClaudeInputPromptLine('› '), true)
assert.equal(isClaudeInputPromptLine('│ › '), true)
assert.equal(isClaudeInputPromptLine('building chunk 42/90'), false)

assert.equal(
  getClaudeIdleStatus('running tests\nchunk 42/90', 'building chunk 42/90'),
  'working',
  'quiet long output without a returned Claude prompt must stay working'
)
assert.equal(getClaudeIdleStatus('done\n', '› '), 'done')
assert.equal(getClaudeIdleStatus('Do you want to continue? (y/n)', 'Do you want to continue?'), 'question')

console.log('terminal status ok')

// Windows node-pty writes to a separate ConPTY input socket. Simulate its
// asynchronous failure without requiring a live Windows shell.
const { EventEmitter } = await import('node:events')
const { readFileSync } = await import('node:fs')
const { runInNewContext } = await import('node:vm')
const { default: ts } = await import('typescript')
const source = readFileSync(new URL('../src/main/pty/claude-pty.ts', import.meta.url), 'utf8')
const input = new EventEmitter()
const writes = [], messages = []
let exit
const terminal = {
  _agent: { inSocket: input },
  onData() {},
  onExit(handler) { exit = handler },
  write(text) { writes.push(text) }
}
const api = {}
runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, {
  exports: api, process: { platform: 'win32', env: {} }, setTimeout, clearTimeout,
  require: name => {
    if (name === '@lydell/node-pty') return { spawn: () => terminal }
    if (['os', 'child_process', '../sshOptions'].includes(name)) return {}
    throw new Error(name)
  }
})
const viewer = Object.assign(new EventEmitter(), {
  id: 1, isDestroyed: () => false, send: (channel, data) => messages.push({ channel, ...data })
})
api.createPty({ id: 'win', cwd: 'C:\\case', cols: 80, rows: 24 }, viewer)
api.writePty('win', 'before')
await Promise.resolve()
input.emit('error', Object.assign(new Error('write EOF'), { code: 'EOF' }))
api.writePty('win', 'after')
exit({ exitCode: 1 })
assert.deepEqual(writes, ['before'])
assert.ok(messages.some(m => m.channel === 'pty:data' && m.data.includes('입력 연결')))
assert.equal(messages.filter(m => m.channel === 'pty:exit').length, 1)
console.log('Windows terminal input disconnect handled')
