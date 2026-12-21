// 설정 > AI · 에이전트 「홈 폴더에서 시작한 사건 대화 정리」 화면 스모크 테스트(합성 데이터, IPC 목업).
// 실행 전 electron-vite build 필요: node scripts/verify-home-session-moves-ui.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'home-session-moves-ui-'))
const screenshot = path.join(root, '.omx/screenshots/home-session-moves-ui.png')
await fs.mkdir(path.dirname(screenshot), { recursive: true })
await fs.access(path.join(root, 'out/main/index.js'))

function runApp({ root, temp, screenshot }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const fs = require('node:fs')
  const assert = require('node:assert/strict')
  const calls = [], rendererErrors = []
  require('node:os').homedir = () => require('node:path').join(temp, 'home')
  const settings = { sshProfiles: [], agentDefaultProvider: 'claude', agentDefaultPermissionMode: 'ask', notifyDone: false }
  const items = [
    { key: 'p-home:12c52c8f-30ce', sessionId: '12c52c8f-30ce', caseId: 'c1', caseNumber: '2025가합1', caseName: '손해배상', title: '준비서면 검토', cwd: '/Users/me', mtime: Date.parse('2026-12-05'), profileId: 'p-home', location: '집', target: '/Users/me/작성서류/사건1' },
    { key: 'p-home:9747128f-0000', sessionId: '9747128f-0000', caseId: 'c1', caseNumber: '2025가합1', title: '증거 정리', cwd: '/Users/me', mtime: Date.parse('2026-11-27'), profileId: 'p-home', location: '집', target: '/Users/me/작성서류/사건1' },
    { key: 'p-home:aaaa0000-0000', sessionId: 'aaaa0000-0000', caseId: 'c2', caseNumber: '2025가단2', cwd: '~', mtime: Date.parse('2026-11-20'), profileId: 'p-home', location: '집', reason: 'noFolder' }
  ]
  app.setPath('userData', require('node:path').join(temp, 'profile'))
  BrowserWindow.prototype.show = function () {}
  global.fetch = async () => { throw Error('Smoke test blocked external fetch') }
  const register = ipcMain.handle.bind(ipcMain)
  const originalOn = ipcMain.on.bind(ipcMain)
  ipcMain.on = (channel, callback) => originalOn(channel, channel === 'fs:watch' || channel.startsWith('pty:') ? () => {} : callback)
  ipcMain.handle = (channel, handler) => register(channel, async (event, ...args) => {
    calls.push({ channel, args })
    if (['app:info', 'app:setWindowTitle', 'tabs:ready'].includes(channel)) return handler(event, ...args)
    if (channel === 'app:generalChatDirectory') return new Promise(() => {})
    if (channel === 'settings:get') return settings
    if (channel === 'settings:set') return Object.assign(settings, args[0])
    if (channel === 'setup:status') return { items: [], ready: true }
    if (channel === 'caseSessions:previewHomeMoves') return { ok: true, items }
    if (channel === 'caseSessions:runHomeMoves') return { ok: true, results: args[0].map((key) => {
      const item = items.find((i) => i.key === key)
      return { key, sessionId: item.sessionId, profileId: item.profileId, target: item.target, status: 'moved' }
    }) }
    if (channel === 'dialog:message') return true
    if (channel === 'js:hasToken') return true
    if (channel === 'js:tokenStatus') return 'ok'
    if (channel === 'js:listCases') return { ok: true, cases: [] }
    if (channel === 'todo:list') return { ok: true, todos: [] }
    if (channel === 'workBoard:counts') return {}
    if (['case:history', 'case:pairingsForCase', 'case:addHistory', 'fs:list', 'fs:listPdfs', 'sessions:list', 'sessions:recent', 'sessions:saveBoardState'].includes(channel)) return []
    if (channel === 'sessions:workLog') return []
    if (channel === 'sessions:loadBoardState') return { version: 1, updatedAt: 0, overrides: {} }
    if (channel === 'sessions:saveActivityState') return { ok: true }
    if (channel === 'sessions:loadActivityState') return { version: 1, updatedAt: 0, sidebarActivity: { cases: {}, tasks: {} } }
    if (channel === 'fs:listDocumentDrafts' || channel === 'workspace:list') return { ok: true, entries: [] }
    if (channel === 'sessions:byCase') return {}
    if (channel === 'sessions:byFolder') return []
    if (channel === 'todo:capabilities') return { ok: true, capabilities: {} }
    if (channel === 'todo:listFolderLinks') return { ok: true, links: {} }
    if (channel === 'todo:setFolderLink') return { ok: true, links: {} }
    if (channel === 'agent:departments') return { ok: true, teams: [] }
    if (channel.startsWith('workspace:auto')) return { ok: true, snapshots: [] }
    if (channel === 'pty:create' || channel === 'fs:mkdir' || channel === 'agent:moveTranscript') throw Error(`Forbidden smoke-test side effect: ${channel}`)
    return null // 이 테스트와 무관한 조회는 빈 값
  })
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true })))
  let win
  const windowReady = new Promise((resolve) => app.once('browser-window-created', (_event, window) => {
    win = window
    window.setSize(1280, 900)
    window.webContents.on('console-message', (details) => { if (details.level === 'error' && /SMOKE_/.test(details.message)) rendererErrors.push(details.message) })
    window.webContents.on('render-process-gone', (_event, details) => rendererErrors.push(`Renderer exited: ${details.reason}`))
    window.webContents.once('did-finish-load', resolve)
  }))
  require(require('node:path').join(root, 'out/main/index.js'))
  const wait = async (check, label) => { for (let i = 0; i < 150; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 40)) } throw Error(`Timed out: ${label}`) }
  const evaluate = (source) => win.webContents.executeJavaScript(source, true)
  ;(async () => {
    try {
      await windowReady
      await evaluate(`window.addEventListener('error', e => console.error('SMOKE_RUNTIME_ERROR: '+e.message)); window.addEventListener('unhandledrejection', e => console.error('SMOKE_REJECTION: '+e.reason));
        window.__moved = []; window.addEventListener('lt:case-sessions-moved', e => window.__moved.push(e.detail));
        window.smokeButton = (label) => { const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label); if (!b || b.disabled) throw Error('Missing/disabled button: ' + label); b.click() }; true`)
      await wait(() => evaluate(`!!document.querySelector('.activity-item[title="설정"]')`), 'activity bar')
      await evaluate(`document.querySelector('.activity-item[title="설정"]').click()`)
      await wait(() => evaluate(`!!document.querySelector('.settings-nav')`), 'settings open')
      await evaluate(`smokeButton('AI · 에이전트')`)
      await wait(() => evaluate(`!!document.querySelector('.home-session-moves')`), 'tool rendered in AI settings')
      await evaluate(`smokeButton('대상 찾기')`)
      await wait(() => evaluate(`document.querySelectorAll('.home-session-moves-list tbody tr').length === 3`), 'preview rows')
      const state = await evaluate(`(() => {
        const boxes = [...document.querySelectorAll('.home-session-moves-list tbody input[type=checkbox]')]
        return { checked: boxes.map(b => b.checked), disabled: boxes.map(b => b.disabled),
          text: document.querySelector('.home-session-moves').innerText }
      })()`)
      assert.deepEqual(state.checked, [true, true, false], '옮길 수 있는 대화만 기본 선택')
      assert.deepEqual(state.disabled, [false, false, true], '작업폴더가 없는 대화는 고를 수 없다')
      assert.match(state.text, /3건 중 옮길 수 있는 대화 2건/)
      assert.match(state.text, /작업폴더 미지정/)
      assert.match(state.text, /\/Users\/me\/작성서류\/사건1/)
      await evaluate(`document.querySelectorAll('.home-session-moves-list tbody input[type=checkbox]')[1].click()`)
      await wait(() => evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '선택한 1건 옮기기')`), 'selection count')
      await evaluate(`smokeButton('선택한 1건 옮기기')`)
      await wait(() => evaluate(`document.querySelector('.home-session-moves-status.moved')?.textContent === '옮김'`), 'result shown')
      const run = calls.filter((c) => c.channel === 'caseSessions:runHomeMoves')
      if (run.length !== 1 || JSON.stringify(run[0].args[0]) !== JSON.stringify(['p-home:12c52c8f-30ce'])) throw Error('run keys: ' + JSON.stringify(run.map((c) => c.args)))
      if (!calls.some((c) => c.channel === 'dialog:message' && c.args[0] === 'confirm')) throw Error('confirm dialog not shown')
      const moved = await evaluate(`window.__moved`)
      if (JSON.stringify(moved) !== JSON.stringify([{ sessions: [{ sessionId: '12c52c8f-30ce', profileId: 'p-home', cwd: '/Users/me/작성서류/사건1' }] }])) throw Error('moved event: ' + JSON.stringify(moved))
      fs.writeFileSync(screenshot, (await win.webContents.capturePage()).toPNG())
      if (rendererErrors.length) throw Error('renderer errors: ' + rendererErrors.join('\n'))
      console.log('HOME_MOVES_UI_RESULT ' + JSON.stringify({ ok: true, screenshot }))
      app.exit(0)
    } catch (error) {
      console.error(error)
      console.error('HOME_MOVES_UI_DEBUG ' + JSON.stringify({ rendererErrors, calls: calls.map((c) => c.channel).slice(-40), dom: win ? await evaluate('document.body.innerText.slice(0, 3000)').catch(() => '') : '' }))
      app.exit(1)
    }
  })()
}

await fs.writeFile(path.join(temp, 'main.cjs'), `(${runApp.toString()})(${JSON.stringify({ root, temp, screenshot })})`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
delete env.LEGAL_TERMINAL_CHECK_UPDATE_IN_DEV
try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(createRequire(import.meta.url)('electron'), [path.join(temp, 'main.cjs'), `--user-data-dir=${path.join(temp, 'profile')}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, output }))
    setTimeout(() => { child.kill(); reject(Error(`App smoke timeout\n${output}`)) }, 45000).unref()
  })
  assert.equal(result.code, 0, result.output)
  console.log(result.output.split('\n').filter((line) => line.includes('HOME_MOVES_UI_RESULT')).join('\n'))
} finally {
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
