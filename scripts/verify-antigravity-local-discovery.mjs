// Run with node --experimental-strip-types --no-warnings. Every read uses a synthetic home.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import * as workLog from '../src/main/workLogData.ts'
import * as remote from '../src/main/advisoryTimeRemote.ts'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'lt-ag-discovery-')))
const require = createRequire(import.meta.url)
function load() {
  const source = readFileSync(new URL('../src/main/sessions.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  const module = { exports: {} }
  const dep = key => {
    if (key === 'os') return { homedir: () => home, hostname: () => 'fixture' }
    if (key === 'electron') return { app: { getPath: () => home } }
    if (key === './settings') return { getSettings: async () => ({ sshProfiles: [] }) }
    if (key === './workLogData') return workLog
    if (key === './advisoryTimeRemote') return remote
    if (/^(?:node:)?(?:fs(?:\/promises)?|path|crypto)$/.test(key)) return require(key)
    return {}
  }
  new Function('require', 'module', 'exports', outputText)(dep, module, module.exports)
  return module.exports
}
const app = 'antigravity'
const cli = 'antigravity-cli'
const full = 'transcript_full.jsonl'
const short = 'transcript.jsonl'
const now = Date.now() - 120000
const record = (content, at = now) => JSON.stringify({ type:'USER_INPUT', content, created_at: at }) + '\n'
const folder = (root, id) => join(home, '.gemini', root, 'brain', id, '.system_generated', 'logs')
function write(root, id, name, data, ts = now) {
  const file = join(folder(root, id), name)
  mkdirSync(dirname(file), { recursive:true })
  writeFileSync(file, data)
  utimesSync(file, ts / 1000, ts / 1000)
  return file
}

try {
  const api = load()
  const rows = async (days = 30) => (await api.listWorkLog(days)).flatMap(d => d.items).filter(i => i.provider === app)
  const byId = async id => (await rows()).filter(i => i.sessionId === id)
  const textOf = async id => (await api.readSessionTranscript(id, undefined, app))?.messages[0]?.text
  const sourceOf = id => api.findAdvisorySessionFile(app, id)
  const sid = 'desktop-session'
  const original = write(app, sid, short, record('short'))
  const command = write(cli, 'command-session', full, record('command'))
  assert.deepEqual((await rows()).map(r => r.sessionId).sort(), ['command-session', sid])
  assert.equal(await sourceOf('command-session'), command)
  assert.equal(await sourceOf(sid), original)
  assert.equal(await textOf(sid), 'short')
  // Same size and timestamp as the old file. A new source must invalidate both caches.
  const preferred = write(app, sid, full, record('whole'))
  assert.equal(await sourceOf(sid), preferred)
  assert.equal(await textOf(sid), 'whole')
  assert.deepEqual((await byId(sid)).map(r => r.firstText), ['whole'])
  assert.equal((await rows()).length, 2)
  assert.equal((await load().listWorkLog()).flatMap(d => d.items).find(r => r.sessionId === sid)?.firstText, 'whole')
  rmSync(preferred)
  assert.equal(await textOf(sid), 'short')
  assert.deepEqual((await byId(sid)).map(r => r.firstText), ['short'])

  // A second root with the same session ID is ambiguous even if only one copy is full.
  const collision = write(cli, sid, full, record('other'))
  assert.equal(await sourceOf(sid), undefined)
  assert.equal(await textOf(sid), undefined)
  assert.deepEqual(await byId(sid), [])
  rmSync(collision)
  assert.equal((await byId(sid)).length, 1)
  assert.equal(await sourceOf('../outside'), undefined)

  const boundary = new Date(Date.now() - 30 * 86400000).setHours(0,0,0,0)
  write(app, 'boundary-session', full, record('first day',boundary),boundary)
  assert.equal((await byId('boundary-session')).length,1)
  const old = now - 50 * 86400000
  write(app, 'older-session', full, record('older',old),old)
  assert.equal((await byId('older-session')).length, 0)
  assert((await rows(90)).some(r => r.sessionId === 'older-session'))
  const big = JSON.stringify({ type:'GENERIC', content:'x'.repeat(6 * 1024 * 1024) })
  write(app,'long-session',full,record('begin') + big + '\n' + record('end',now+1))
  assert.equal((await byId('long-session'))[0]?.count,2)

  const external = join(home, 'outside')
  mkdirSync(external)
  writeFileSync(join(external, full), record('not a session'))
  mkdirSync(dirname(folder(app,'linked-session')), {recursive:true})
  symlinkSync(external, folder(app,'linked-session'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await sourceOf('linked-session'), undefined)
  assert.equal(await textOf('linked-session'), undefined)
  assert.deepEqual(await byId('linked-session'), [])
  console.log('PASS desktop + CLI discovery, full/short precedence, mtime/size cache switch, duplicate IDs, date window, long session and symlink rejection')
} finally { rmSync(home, { recursive: true, force: true }) }
