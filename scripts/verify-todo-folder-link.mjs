import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  isTodoFolderGroupKey,
  normalizeTodoFolderLink,
  parseTodoFolderRemote,
  sameTodoFolderPath,
  todoFolderDisplayName,
  todoFolderGroupKey,
  todoFolderPathFromGroupKey
} from '../src/shared/todoFolder.ts'
import { parseCaseStoreText } from '../src/main/caseStoreData.ts'

// 1. Unit checks for todoFolder helpers
{
  const local = normalizeTodoFolderLink({ path: '/Users/lawyer/Work/Advisory/' })
  assert.deepEqual(local, { path: '/Users/lawyer/Work/Advisory', name: 'Advisory' })
  assert.equal(todoFolderDisplayName(local), 'Advisory')
  assert.equal(isTodoFolderGroupKey(todoFolderGroupKey(local.path)), true)
  assert.equal(todoFolderPathFromGroupKey(todoFolderGroupKey(local.path)), '/Users/lawyer/Work/Advisory')
  assert.equal(sameTodoFolderPath('/Users/lawyer/Work/Advisory/', '/Users/lawyer/Work/Advisory'), true)

  const remote = normalizeTodoFolderLink({ path: 'ssh://mac-mini/Users/me/Research/', name: '리서치 폴더' })
  assert.deepEqual(remote, { path: 'ssh://mac-mini/Users/me/Research', name: '리서치 폴더' })
  assert.deepEqual(parseTodoFolderRemote(remote.path), { profileId: 'mac-mini', remotePath: '/Users/me/Research' })
  assert.equal(sameTodoFolderPath('ssh://mac-mini/Users/me/Research/', remote.path), true)

  const win = normalizeTodoFolderLink({ path: 'C:\\Legal\\Tax\\' })
  assert.deepEqual(win, { path: 'C:\\Legal\\Tax', name: 'Tax' })

  assert.equal(normalizeTodoFolderLink({ path: 'relative/path' }), null)
  assert.equal(normalizeTodoFolderLink({ path: '/bad\npath' }), null)
  assert.equal(normalizeTodoFolderLink({ path: 'ssh://bad host/path' }), null)

  const parsed = parseCaseStoreText(
    JSON.stringify({
      pairings: {},
      recent: [],
      jsPairings: {},
      todoFolders: {
        'todo-1': { path: '/Users/lawyer/Work/Advisory/', name: '자문폴더', updatedAt: '2026-12-07T00:00:00.000Z' },
        'todo-remote': { path: 'ssh://mac/Users/me/Docs/' },
        'todo-invalid': { path: 'not-absolute' }
      }
    })
  )
  assert.deepEqual(parsed.todoFolders['todo-1'], {
    path: '/Users/lawyer/Work/Advisory',
    name: '자문폴더',
    updatedAt: '2026-12-07T00:00:00.000Z'
  })
  assert.deepEqual(parsed.todoFolders['todo-remote'], {
    path: 'ssh://mac/Users/me/Docs',
    name: 'Docs'
  })
  assert.equal('todo-invalid' in parsed.todoFolders, false)
  console.log('todoFolder unit & caseStoreData checks ok')
}

// 2. End-to-end Electron verification
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-folder-app-'))
const workFolder = path.join(temp, 'advisory-folder')
await fs.mkdir(workFolder)
await fs.writeFile(path.join(workFolder, 'memo.md'), '# Advisory notes\n')
await fs.access(path.join(root, 'out/main/index.js'))

function runApp({ root, temp, workFolder }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const fs = require('node:fs')
  const assert = require('node:assert/strict')
  const calls = [], rendererErrors = [], unexpected = [], sessions = new Map()
  const rows = [
    { id: 'folder-task', type: 'todo', title: '자문 폴더 검토 할일', status: 'pending', dueDate: '2099-01-01', createdAt: '2026-01-01', version: 1 }
  ]
  const home = require('node:path').join(temp, 'home')
  fs.mkdirSync(home, { recursive: true })
  require('node:os').homedir = () => home
  app.setPath('home', home)
  const settings = { draftsRoot: temp, sshProfiles: [], agentDefaultProvider: 'codex', agentDefaultPermissionMode: 'ask', notifyDone: false }
  app.setPath('userData', require('node:path').join(temp, 'profile'))
  BrowserWindow.prototype.show = function () {}
  global.fetch = async () => { throw Error('Smoke test blocked external fetch') }
  const register = ipcMain.handle.bind(ipcMain)
  const originalOn = ipcMain.on.bind(ipcMain)
  ipcMain.on = (channel, callback) => originalOn(channel, channel === 'fs:watch' || channel.startsWith('pty:') ? () => {} : callback)
  const realChannels = new Set([
    'app:generalChatDirectory',
    'app:info',
    'app:setWindowTitle',
    'tabs:ready',
    'workspace:save',
    'workspace:list',
    'workspace:load',
    'caseManagement:get',
    'caseManagement:update',
    'todo:listFolderLinks',
    'todo:setFolderLink',
    'fs:stat'
  ])
  ipcMain.handle = (channel, handler) => register(channel, async (event, ...args) => {
    const call = { channel, args }
    calls.push(call)
    if (realChannels.has(channel)) {
      const result = await handler(event, ...args)
      call.result = result
      return result
    }
    if (channel === 'workBoard:counts') return {}
    if (channel === 'setup:status') return { items: [], ready: true }
    if (channel === 'settings:get') return settings
    if (channel === 'settings:set') return Object.assign(settings, args[0])
    if (channel === 'js:hasToken') return true
    if (channel === 'js:tokenStatus') return { hasToken: true, error: null }
    if (channel === 'js:listCases') return { ok: true, cases: [] }
    if (channel === 'js:upcomingHearings') return { ok: true, complete: true, fetchedAt: new Date().toISOString(), hearings: [] }
    if (channel === 'js:hearingSummary') return { ok: true, summary: { todayCount: 0, weekCount: 0, fetchedAt: new Date().toISOString() } }
    if (channel === 'todo:list') return { ok: true, todos: args[0]?.type === 'memo' ? [] : rows }
    if (channel === 'todo:get') {
      const todo = rows.find((t) => t.id === args[0])
      return { ok: true, todo }
    }
    if (channel === 'todo:create') {
      const todo = { ...args[0], id: 'created-' + rows.length, type: 'todo', status: 'pending', version: 1 }
      rows.push(todo)
      return { ok: true, todo }
    }
    if (channel === 'todo:capabilities') {
      return {
        ok: true,
        capabilities: {
          queryFields: ['fields', 'includeClosed'],
          createFields: ['reviewAt', 'priority', 'parentId'],
          updateFields: ['reviewAt', 'priority', 'parentId', 'evidence'],
          statusFields: ['childDispositions'],
          evidenceSuggestions: true
        }
      }
    }
    if (channel === 'dialog:pickFolder') return { path: workFolder, name: 'advisory-folder' }
    if (channel === 'dialog:message') return true
    if (channel === 'case:history' || channel === 'case:pairingsForCase' || channel === 'fs:list' || channel === 'fs:listPdfs' || channel === 'sessions:list') return []
    if (channel === 'fs:listDocumentDrafts') return { ok: true, entries: [] }
    if (channel === 'sessions:saveBoardState') return { ok: true }
    if (channel === 'sessions:workLog') return []
    if (channel === 'sessions:loadBoardState') return { version: 1, updatedAt: 0, overrides: {} }
    if (channel === 'sessions:saveActivityState') return { ok: true }
    if (channel === 'sessions:loadActivityState') return { version: 1, updatedAt: 0, sidebarActivity: { cases: {}, tasks: {} } }
    if (channel === 'sessions:current' || channel === 'case:getPairing' || channel === 'case:getJsPairing') return null
    if (channel === 'case:addHistory') return []
    if (channel === 'sessions:remember') return undefined
    if (channel === 'workspace:autoLoad') return { ok: true }
    if (channel === 'workspace:autoList') return { ok: true, snapshots: [] }
    if (channel === 'workspace:autoSave') return { ok: true, savedAt: new Date().toISOString() }
    if (channel === 'agent:create') {
      const options = args[0]
      sessions.set(options.id, options)
      setTimeout(() => {
        if (event.sender.isDestroyed()) return
        event.sender.send('agent:event', { type: 'auth:status', sessionId: options.id, state: 'authenticated' })
        event.sender.send('agent:event', { type: 'status', sessionId: options.id, status: 'idle' })
      }, 30)
      return { ok: true, sessionId: options.id }
    }
    if (channel === 'agent:snapshot') return { ok: true, session: sessions.get(args[0]) }
    if (channel === 'agent:models') return { ok: true, models: [{ id: 'synthetic', model: 'synthetic', displayName: '검증용 모델', isDefault: true }] }
    if (channel === 'agent:departments') return { ok: true, teams: [] }
    if (channel === 'agent:close') return { ok: true }
    unexpected.push(channel)
    throw Error(`Unmocked IPC: ${channel}`)
  })
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true })))
  let win
  const windowReady = new Promise((resolve) => app.once('browser-window-created', (_event, window) => {
    win = window
    window.setSize(1440, 1000)
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') rendererErrors.push(details.message)
    })
    window.webContents.on('render-process-gone', (_event, details) => rendererErrors.push(`Renderer exited: ${details.reason}`))
    window.webContents.once('did-finish-load', resolve)
  }))
  require(require('node:path').join(root, 'out/main/index.js'))
  const wait = async (check, label) => { for (let i = 0; i < 150; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 40)) } throw Error(`Timed out: ${label}`) }
  const evaluate = (source) => win.webContents.executeJavaScript(source, true)
  ;(async () => {
    try {
      await windowReady
      await wait(() => evaluate(`!!document.querySelector('.activity-item[title="할일"]')`), 'Todos activity button')
      await evaluate(`document.querySelector('.activity-item[title="할일"]').click()`)
      await wait(() => evaluate(`document.querySelectorAll('.todo-card').length === 1`), 'Initial unlinked todo card')

      // Initially has "📁 폴더 연결" button and no "폴더 작업환경 열기"
      const initialButtons = await evaluate(`[...document.querySelector('.todo-card').querySelectorAll('button')].map(b => b.textContent.trim())`)
      assert.ok(initialButtons.includes('📁 폴더 연결'), 'Unlinked card offers folder linking button: ' + initialButtons.join(', '))
      assert.ok(!initialButtons.includes('폴더 작업환경 열기'), 'Unlinked card does not show open folder button yet')

      // Click "📁 폴더 연결" -> picks workFolder and persists it
      await evaluate(`[...document.querySelector('.todo-card').querySelectorAll('button')].find(b => b.textContent.trim() === '📁 폴더 연결').click()`)
      await wait(() => evaluate(`document.querySelector('.todo-card')?.textContent.includes('📁 advisory-folder')`), 'Linked folder badge rendered')

      const linkedButtons = await evaluate(`[...document.querySelector('.todo-card').querySelectorAll('button')].map(b => b.textContent.trim())`)
      assert.ok(linkedButtons.includes('폴더 작업환경 열기'), 'Linked card shows open folder workspace button')
      assert.ok(linkedButtons.includes('폴더 해제'), 'Linked card details show unlink folder button')

      // Sidebar shows folder group
      const sidebarHasFolder = await evaluate(`document.querySelector('.todo-sidebar')?.textContent.includes('📁 advisory-folder')`)
      assert.equal(sidebarHasFolder, true, 'TodoSidebar shows linked folder group')

      // Verify persistence in cases.json
      const stored = await evaluate(`window.lt.todo.listFolderLinks()`)
      assert.equal(stored.ok, true)
      assert.equal(stored.links['folder-task']?.path, workFolder)

      // Open folder workspace from the todo card!
      await evaluate(`[...document.querySelector('.todo-card').querySelectorAll('button')].find(b => b.textContent.trim() === '폴더 작업환경 열기').click()`)
      await wait(() => evaluate(`document.querySelector('.workspace-todo-header')?.textContent.includes('내 다음 행동: 자문 폴더 검토 할일')`), 'Workspace header shows selected folder task')
      assert.equal(await evaluate(`document.querySelector('.workspace-todo-header')?.textContent.includes('폴더 업무')`), true, 'Workspace header offers 폴더 업무 shortcut')

      // Return to Todos via 폴더 업무 button -> filters to that folder & pre-fills newFolder
      await evaluate(`[...document.querySelectorAll('.workspace-todo-header button')].find(b => b.textContent.trim() === '폴더 업무').click()`)
      await wait(() => evaluate(`document.querySelector('.todo-filter-count')?.textContent.includes('선택한 폴더의 업무')`), 'Filtered to linked folder')

      // Create a new todo while filtered to the folder -> automatically links the folder!
      await evaluate(`{
        const input = document.querySelector('.todo-create-input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '새 폴더 할일');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }`)
      await evaluate(`[...document.querySelectorAll('.todo-create button')].find(b => b.textContent.trim() === '추가').click()`)
      await wait(() => evaluate(`document.querySelectorAll('.todo-card').length === 2`), 'New folder-linked todo appears in folder filter')
      const storedAfterCreate = await evaluate(`window.lt.todo.listFolderLinks()`)
      assert.equal(storedAfterCreate.links['created-1']?.path, workFolder, 'Newly created todo inherited folder link')

      // Start AI session on the folder-linked todo -> opens agent tab in workFolder (not general chat)
      await evaluate(`{
        const card = [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === '자문 폴더 검토 할일');
        [...card.querySelectorAll('button')].find(b => b.textContent.trim() === 'AI 세션 시작').click();
      }`)
      await wait(() => calls.some((c) => c.channel === 'agent:create'), 'AI session created for folder todo')
      const createdAgent = calls.find((c) => c.channel === 'agent:create')
      assert.equal(createdAgent.args[0].cwd, workFolder, 'AI session runs in the linked folder')

      // Unlink folder on folder-task
      await evaluate(`document.querySelector('.activity-item[title="할일"]').click()`)
      await wait(() => evaluate(`document.querySelectorAll('.todo-card').length >= 1`), 'Back on todos view')
      await evaluate(`{
        const card = [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === '자문 폴더 검토 할일');
        [...card.querySelectorAll('button')].find(b => b.textContent.trim() === '폴더 해제').click();
      }`)
      await wait(async () => {
        const current = await evaluate(`window.lt.todo.listFolderLinks()`)
        return !current.links?.['folder-task']
      }, 'Folder link removed')

      assert.deepEqual(rendererErrors, [], 'No renderer errors: ' + rendererErrors.join('; '))
      assert.deepEqual(unexpected, [], 'No unexpected IPC calls: ' + unexpected.join(', '))
      console.log('TODO_FOLDER_LINK_RESULT', JSON.stringify({ ok: true, agentCwd: createdAgent.args[0].cwd, rendererErrors }))
      app.exit(0)
    } catch (error) {
      console.error('TODO_FOLDER_LINK_FAILED', error)
      app.exit(1)
    }
  })()
}

const mainFile = path.join(temp, 'main.cjs')
await fs.writeFile(mainFile, `(${runApp.toString()})(${JSON.stringify({ root, temp, workFolder })})`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
delete env.LEGAL_TERMINAL_CHECK_UPDATE_IN_DEV
try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(
      createRequire(import.meta.url)('electron'),
      [mainFile, `--user-data-dir=${path.join(temp, 'profile')}`],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let output = ''
    child.stdout.on('data', (data) => { output += data })
    child.stderr.on('data', (data) => { output += data })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, output }))
    setTimeout(() => { child.kill(); reject(Error(`Todo folder link smoke timeout\n${output}`)) }, 45000).unref()
  })
  assert.equal(result.code, 0, result.output)
  const resultLines = result.output.split('\n').filter((line) => line.includes('TODO_FOLDER_LINK_RESULT'))
  assert.ok(resultLines.length > 0, result.output)
  console.log(resultLines.join('\n'))
} finally {
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
