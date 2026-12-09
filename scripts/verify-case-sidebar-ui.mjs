import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'case-sidebar-ui-'))
const screenshot = path.join(os.tmpdir(), 'legal-terminal-case-sidebar.png')
function runApp({ root, temp, screenshot }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const assert = require('node:assert/strict')
  const calls = [], errors = [], agents = new Map()
  const sharedUiModule = { exports: {} }
  const sharedUiCode = require(require('node:path').join(root, 'node_modules/typescript')).transpileModule(
    require('node:fs').readFileSync(require('node:path').join(root, 'src/shared/sharedUiState.ts'), 'utf8'),
    { compilerOptions: { module: 1, target: 9 } }).outputText
  require('node:vm').runInNewContext(sharedUiCode, { module: sharedUiModule, exports: sharedUiModule.exports })
  const uiStates = new Map()
  const now = Date.now(), day = 86400000
  const profile = { id: 'server', label: '사무실', host: 'example.invalid', user: 'lawyer' }
  const history = [
    { drafts: '/cases/kim', name: '김민수 · 손해배상', ts: now },
    { drafts: '/cases/lee', name: '이서연 · 임대차보증금', ts: now - day },
    ...Array.from({ length: 5 }, (_, i) => ({ drafts: `/cases/history-${i}`, name: `이전 사건 ${i + 1}`, ts: now - (i + 2) * day })),
    { drafts: 'ssh://server/cases/kim', name: '박지훈 · 원격 사건', ts: now - 8 * day },
    { drafts: 'ssh://missing/cases/kim', name: '연결 설정이 없는 사건', ts: now - 9 * day }
  ]
  const snapshots = history.slice(0, 2).map((entry, i) => ({
    version: 1, savedAt: new Date().toISOString(), mode: 'explorer', workspaceOpen: true,
    currentCase: { drafts: entry.drafts, name: entry.name }, docs: [], activeTerm: `agent-${i}`,
    terminals: [{ id: `agent-${i}`, title: i ? '보증금 반환 검토' : '준비서면 쟁점 정리', kind: 'agent',
      agentProvider: 'claude', cwd: entry.drafts, resumeSessionId: `open-session-${i}`, createdAt: now - 60 * day }]
  }))
  const meta = { court: '서울중앙지방법원', division: '제55민사단독', caseNumber: '2026가단12345', caseName: '손해배상(기)', client: '김민수', opponent: '주식회사 대한건설', partyNames: '김민수 / 주식회사 대한건설' }
  snapshots[0].currentCase.meta = meta
  Object.assign(snapshots[0].terminals[0], meta, { originDevice: 'android' })
  const remoteSnapshot = { version: 1, savedAt: new Date(now - 8 * day).toISOString(), workspaceOpen: false,
    currentCase: { drafts: '/cases/kim', name: '박지훈 · 원격 사건', meta: { caseNumber: '2026나123', caseName: '대여금', client: '박지훈', opponent: '김철수', partyNames: '박지훈 / 김철수' } },
    docs: [], terminals: [] }
  const phoneSnapshot = { version: 1, savedAt: new Date(now - 10 * day).toISOString(), workspaceDevice: 'Android',
    currentCase: { drafts: '/cases/phone-only', name: '폰에서 시작한 사건' }, docs: [], activeTerm: 'mobile-only',
    terminals: [{ id: 'mobile-only', title: '폰에서 작성한 초안', kind: 'agent', agentProvider: 'claude',
      cwd: '/cases/phone-only', resumeSessionId: 'phone-session', side: 'right', originDevice: 'android' }] }
  const sessions = Array.from({ length: 46 }, (_, i) => ({
    sessionId: `past-session-${i}`, title: `이전 작업 ${i}`, transcriptTitle: i === 0 ? '증거목록 검토' : `이전 작업 ${i}`,
    cwd: '/cases/kim', mtime: now - (i === 0 ? 2 : 9 + i) * day,
    lastPromptAt: i === 0 ? now - 4 * day : now - (10 + i) * day
  }))
  let failLee = true
  let dashboardReady = false
  let releaseSearch
  let delaySessionList = false
  let activeProfile = profile, holdDiscovery = false, releaseDiscovery
  app.setPath('userData', require('node:path').join(temp, 'profile'))
  BrowserWindow.prototype.show = function () {}
  global.fetch = async () => { throw Error('External network blocked by test') }
  const handle = ipcMain.handle.bind(ipcMain), on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (channel, callback) => on(channel, channel.startsWith('fs:') || channel.startsWith('pty:') ? () => {} : callback)
  const real = new Set(['app:info', 'app:setWindowTitle', 'tabs:ready', 'caseManagement:get', 'caseManagement:update'])
  ipcMain.handle = (channel, handler) => handle(channel, async (event, ...args) => {
    if (channel === 'workBoard:counts') return {}
    calls.push({ channel, args })
    if (real.has(channel)) return handler(event, ...args)
    // The user opens a case while the general-chat directory is still loading.
    if (channel === 'app:generalChatDirectory') return new Promise(() => {})
    if (channel === 'setup:status') return { items: [], ready: true }
    if (channel === 'settings:get') return { sshProfiles: [activeProfile], notifyDone: false }
    if (channel === 'case:history' || channel === 'case:addHistory') return history
    if (channel === 'js:tokenStatus') return dashboardReady ? 'ok' : 'missing'
    if (channel === 'js:hasToken') return false
    if (channel === 'js:listCases' && args[0]?.search === '늦은검색') await new Promise((resolve) => { releaseSearch = resolve })
    if (channel === 'js:listCases') return { ok: true, cases: args[0]?.search || !dashboardReady ? [] : [
      { id: 'kim', ...meta, status: 'active', caseType: 'civil', parties: [], hearings: [] },
      { id: 'lee', court: '서울서부지방법원', division: '제2민사부', caseNumber: '2025가단54321', caseName: '임대차보증금', status: 'active', caseType: 'civil', parties: [], hearings: [] }
    ] }
    if (channel === 'sessions:byCase') return {}
    if (channel === 'sessions:byFolder') return []
    if (channel === 'js:upcomingHearings') return { ok: true, hearings: [], complete: true, fetchedAt: new Date().toISOString() }
    if (channel === 'js:hearingSummary') return { ok: true, summary: { todayCount: 0, weekCount: 0 } }
    if (channel === 'todo:list') return { ok: true, todos: [] }
    if (channel === 'todo:capabilities') return { ok: true, capabilities: {} }
    if (channel === 'todo:listFolderLinks') return { ok: true, links: {} }
    if (channel === 'todo:setFolderLink') return { ok: true, links: {} }
    if (['fs:list', 'fs:listPdfs'].includes(channel)) return []
    if (channel === 'fs:listDocumentDrafts') return { ok: true, entries: [] }
    if (channel === 'case:pairingsForCase') return []
    if (channel === 'sessions:saveBoardState') return { ok: true }
    if (channel === 'sessions:loadBoardState') return { version: 1, updatedAt: 0, overrides: {} }
    if (channel === 'sessions:saveActivityState') return { ok: true }
    if (channel === 'sessions:loadActivityState') return { version: 1, updatedAt: 0, sidebarActivity: { cases: {}, tasks: {} } }
    if (['case:getPairing', 'case:getJsPairing', 'sessions:current'].includes(channel)) return null
    if (channel === 'sessions:remember') return { ok: true }
    if (channel === 'sessions:list') {
      const { cwd, ssh, limit } = args[0]
      if (delaySessionList) await new Promise((resolve) => setTimeout(resolve, 300))
      if (cwd === '/cases/lee' && failLee) throw Error('검증용 연결 오류')
      if (cwd === '/cases/phone-only' && ssh) return [{ sessionId: 'phone-session', title: '폰에서 작성한 초안', cwd, mtime: now, originDevice: 'android' }]
      if (cwd !== '/cases/kim') return []
      if (ssh) return [{ sessionId: 'remote-session', title: '원격 기록 검토', cwd, mtime: now }]
      return [{ sessionId: 'open-session-0', title: '중복되면 안 되는 작업', mtime: now - 3 * day, lastPromptAt: now - 1 * day }, ...sessions].slice(0, limit ?? 40)
    }
    if (channel === 'sessions:transcript') return { sessionId: args[0], messages: [{ role: 'user', text: '사건의 쟁점을 검토해 주세요.' }] }
    if (channel === 'workspace:autoList') {
      if (!args[0]) return { ok: true, snapshots }
      if (holdDiscovery && args[0].host === profile.host) {
        await new Promise((resolve) => { releaseDiscovery = resolve })
        return { ok: true, snapshots: [{ ...remoteSnapshot, workspaceOpen: true, savedAt: new Date().toISOString(), currentCase: { drafts: '/cases/obsolete', name: '이전 서버에서 늦게 도착한 사건' } }] }
      }
      if (args[0].host !== profile.host) return { ok: true, snapshots: [{ ...remoteSnapshot, workspaceOpen: true, savedAt: new Date().toISOString(), currentCase: { drafts: '/cases/new-server', name: '변경된 서버의 사건' } }] }
      return { ok: true, snapshots: args[1] ? [remoteSnapshot, phoneSnapshot] : [] }
    }
    if (channel === 'workspace:autoLoad') return { ok: true, remote: { ok: true, snapshot: args[0].ssh
      ? args[0].cwd === '/cases/phone-only' ? phoneSnapshot : remoteSnapshot
      : snapshots.find((s) => s.currentCase.drafts === args[0].cwd &&
        (!args[0].caseId || s.currentCase.meta?.jsId === args[0].caseId)) } }
    if (channel === 'workspace:autoSave') {
      const { location, snapshot } = args[0]
      if (!location.ssh) {
        const index = snapshots.findIndex((saved) => saved.currentCase.drafts === location.cwd &&
          (saved.currentCase.meta?.jsId ?? '') === (location.caseId ?? ''))
        if (index < 0) snapshots.push(structuredClone(snapshot))
        else snapshots[index] = structuredClone(snapshot)
      }
      return { ok: true }
    }
    if (channel === 'workspace:sharedUiRead' || channel === 'workspace:sharedUiApply') {
      const host = `${args[0].user}@${args[0].host}:${args[0].port ?? 22}`
      const state = uiStates.get(host) ?? sharedUiModule.exports.emptySharedUiState()
      if (channel === 'workspace:sharedUiApply') sharedUiModule.exports.applySharedUiOperation(state, args[1])
      uiStates.set(host, state)
      return { ok: true, state: structuredClone(state) }
    }
    if (channel === 'workspace:list') return { ok: true, entries: [{ id: 'legacy', label: history[1].name, cwd: history[1].drafts, caseNumber: '2025가단54321', caseName: '임대차보증금', client: '이서연', savedAt: new Date().toISOString() }] }
    if (channel === 'workspace:autoObserve') return
    if (channel === 'agent:create') { agents.set(args[0].id, args[0]); return { ok: true } }
    if (channel === 'agent:snapshot') return { ok: true, session: agents.get(args[0]) }
    if (channel === 'agent:models') return { ok: true, models: [] }
    if (channel === 'agent:departments') return { ok: true, teams: [], current: {} }
    if (channel === 'agent:close') return { ok: true }
    if (channel === 'dialog:message') return { response: 0 }
    throw Error(`Unexpected IPC: ${channel}`)
  })
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true })))
  let win
  const ready = new Promise((resolve) => app.once('browser-window-created', (_event, window) => {
    win = window
    window.webContents.on('console-message', (details) => { if (details.level === 'error') errors.push(details.message) })
    window.webContents.once('did-finish-load', resolve)
  }))
  require(require('node:path').join(root, 'out/main/index.js'))
  const evaluate = (source) => win.webContents.executeJavaScript(source, true)
  const wait = async (check) => {
    for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 40)) }
    throw Error('Timed out waiting for case sidebar')
  }
  const group = (title) => `[...document.querySelectorAll('.case-sidebar-group')].find(el => el.querySelector('.case-sidebar-case')?.textContent.includes(${JSON.stringify(title)}))`
  const clickText = (title, text) => evaluate(`[...${group(title)}.querySelectorAll('button')].find(el => el.textContent.includes(${JSON.stringify(text)})).click()`)
  const openCaseOrder = () => evaluate(`[...document.querySelectorAll('.case-sidebar-group[data-open="true"]')].map(el => el.dataset.caseId)`)
  const recentTask = (title) => `[...document.querySelectorAll('.case-sidebar-recent-task')].find(el => el.querySelector('.case-sidebar-task-title')?.textContent === ${JSON.stringify(title)})`
  const searchCases = (query) => evaluate(`{
    const input = document.querySelector('.case-sidebar-search');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(query)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }`)
  ;(async () => {
    try {
      await ready
      await wait(() => evaluate(`${group('김민수')}?.querySelector('.case-sidebar-case-participants')?.textContent.includes('대한건설')`))
      assert.equal(agents.size, 0, 'startup does not activate saved agents')
      assert.equal(calls.some((call) => ['sessions:list', 'sessions:transcript', 'workspace:autoLoad', 'workspace:autoSave'].includes(call.channel)), false, 'startup only discovers case names')
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-tasks').length`), 0, 'all groups start collapsed')
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-heading').textContent.includes('사건별 작업')`), true, 'one case navigator replaces the recent-only heading')
      assert.equal(await evaluate(`!!document.querySelector('.case-tabs-trigger, .case-tabs-flyout')`), false, 'the duplicate case-tabs navigator is removed')
      assert.equal(await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case-title').textContent`), '2026가단12345 손해배상(기)')
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('/cases/kim')`), false, 'paths do not crowd the party line')
      assert.equal(await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case-participants').textContent`), '이서연', 'legacy history uses locally saved party information without opening the case')
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-search').getAttribute('aria-label')`), '사건별 작업 검색')
      for (const query of ['2026 가단 12345', '손해배상 대한건설', '김민수'.normalize('NFD'), '서울중앙 55민사', '제55 민사 단독']) {
        await searchCases(query)
        assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length`), 1, `one matching case for ${query}`)
        assert.equal(await evaluate(`!!${group('김민수')}`), true)
      }
      await searchCases('/CASES/LEE')
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length === 1 && !!${group('이서연')}`), true, 'folder names are searchable without case sensitivity')
      await searchCases('이전 사건 5')
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length === 1 && !!${group('이전 사건 5')}`), true, 'search reaches history beyond the initial page')
      await searchCases('검색결과없음987654')
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-empty[role="status"]').textContent`), '검색 결과가 없습니다.')
      await searchCases('대한건설')
      await evaluate(`document.querySelector('.case-sidebar-filter input').click()`)
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-empty').textContent`), '확인이 필요한 사건 중 검색 결과가 없습니다.', 'search respects the attention filter')
      await evaluate(`document.querySelector('.case-sidebar-filter input').click()`)
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length`), 1)
      await evaluate(`document.querySelector('.case-sidebar-search').focus(); document.querySelector('.case-sidebar-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))`)
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-search').value`), '대한건설', 'IME Escape does not clear search')
      await evaluate(`document.querySelector('.case-sidebar-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-search').value`), '', 'Escape clears search')
      assert.equal(await evaluate(`document.activeElement === document.querySelector('.case-sidebar-search')`), true, 'clearing retains input focus')
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length`), 6, 'clearing restores the original page')
      assert.equal(calls.some((call) => ['sessions:list', 'sessions:transcript', 'workspace:autoLoad'].includes(call.channel)), false, 'search does not load conversations or activate cases')
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => agents.has('agent-0'))
      assert.equal(await evaluate(`${group('김민수')}.dataset.open`), 'true', 'opened cases are marked in the same list')
      assert.equal(await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case-status').textContent.includes('열림')`), true)
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-manage').focus(); ${group('김민수')}.querySelector('.case-sidebar-manage').click()`)
      await wait(() => evaluate(`!!document.querySelector('.tab-context-menu')`))
      await wait(() => evaluate(`document.activeElement === document.querySelector('.tab-context-menu-item')`))
      assert.equal(await evaluate(`document.querySelector('.tab-context-menu').textContent.includes('사건 닫기') && document.querySelector('.tab-context-menu').textContent.includes('소송기록 폴더 지정')`), true, 'sidebar management preserves both former popup actions')
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`)
      assert.equal(await evaluate(`document.activeElement.textContent.includes('에이전트 탭 모두 닫기')`), true, 'keyboard navigation reaches bulk close')
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`)
      assert.equal(await evaluate(`document.activeElement.textContent.includes('사건 닫기')`), true, 'keyboard navigation reaches case close')
      await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').focus(); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`)
      assert.equal(await evaluate(`document.activeElement === document.querySelector('select[aria-label="최근 작업 기간"]')`), true, 'menu arrows do not steal focus from another control')
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      assert.equal(await evaluate(`document.activeElement === ${group('김민수')}.querySelector('.case-sidebar-manage')`), true, 'Escape returns focus to case management')
      await wait(() => evaluate(`${group('김민수')}?.textContent.includes('증거목록 검토')`))
      assert.equal(agents.has('agent-1'), false, 'opening one case leaves other agents unloaded')
      assert.equal(calls.filter((call) => call.channel === 'workspace:autoLoad').length, 1)
      const readsBeforeFocus = calls.filter((call) => call.channel === 'sessions:list').length
      const discoveriesBeforeFocus = calls.filter((call) => call.channel === 'workspace:autoList').length
      await evaluate(`window.sidebarLoadingFlashed = false; window.sidebarObserver = new MutationObserver(() => { if (document.querySelector('.case-sidebar')?.textContent.includes('작업 불러오는 중')) window.sidebarLoadingFlashed = true }); window.sidebarObserver.observe(document.querySelector('.case-sidebar'), { childList: true, subtree: true, characterData: true }); window.dispatchEvent(new Event('focus'))`)
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(calls.filter((call) => call.channel === 'sessions:list').length, readsBeforeFocus, 'focus reuses the fresh session list')
      await wait(() => calls.filter((call) => call.channel === 'workspace:autoList').length > discoveriesBeforeFocus)
      delaySessionList = true
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-refresh').click()`)
      await wait(() => calls.filter((call) => call.channel === 'sessions:list').length > readsBeforeFocus)
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('증거목록 검토')`), true, 'refresh keeps loaded rows')
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('작업 불러오는 중')`), false, 'refresh does not replace loaded data with loading text')
      await wait(() => evaluate(`!${group('김민수')}.querySelector('.case-sidebar-refresh').disabled`))
      assert.equal(await evaluate('window.sidebarLoadingFlashed'), false, 'no loading flash after focus or refresh')
      await evaluate('window.sidebarObserver.disconnect()')
      delaySessionList = false
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length`), 6, 'initial case page')
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('이전 작업 1')`), false, 'old work is hidden initially')
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('중복되면')`), false, 'open and saved conversation are deduplicated')
      assert.equal(await evaluate(`${group('김민수')}.textContent.includes('준비서면 쟁점 정리')`), true, 'an older open task stays reachable')
      assert.equal(await evaluate(`${group('김민수')}.querySelector('.case-sidebar-task-origin')?.textContent`), '폰',
        'restored open tasks show their phone creator')
      assert.equal(await evaluate(`${group('김민수')}.querySelectorAll('.case-sidebar-task-origin').length`), 1,
        'unknown history entries do not receive a phone label')
      await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value = '14'; document.querySelector('select[aria-label="최근 작업 기간"]').dispatchEvent(new Event('change', { bubbles: true }))`)
      await wait(() => evaluate(`${group('김민수')}.textContent.includes('이전 작업 1')`))
      await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value = '7'; document.querySelector('select[aria-label="최근 작업 기간"]').dispatchEvent(new Event('change', { bubbles: true }))`)
      await clickText('김민수', '더 보기')
      await wait(() => evaluate(`${group('김민수')}.textContent.includes('이전 작업 1')`))
      for (let page = 0; page < 12 && !await evaluate(`${group('김민수')}.textContent.includes('이전 작업 45')`); page++) {
        await wait(() => evaluate(`!!${group('김민수')}.querySelector('.case-sidebar-more-tasks:not(:disabled)')`))
        await clickText('김민수', '더 보기')
      }
      await wait(() => evaluate(`${group('김민수')}.textContent.includes('이전 작업 45')`))
      assert.ok(calls.some((call) => call.channel === 'sessions:list' && call.args[0].limit > 40), 'older pages fetch beyond the initial server limit')
      await clickText('김민수', '최근 작업만')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-toggle').click()`)
      await wait(() => evaluate(`${group('이서연')}.textContent.includes('다시 시도')`))
      failLee = false
      await clickText('이서연', '다시')
      await wait(() => evaluate(`!${group('이서연')}.textContent.includes('다시')`))
      await evaluate(`document.querySelector('.case-sidebar-more-cases').click()`)
      await wait(() => evaluate(`document.querySelectorAll('.case-sidebar-group').length === 10`))
      assert.equal(agents.has('mobile-only'), false, 'discovering a phone case does not activate its conversation')
      assert.equal(calls.some((call) => call.channel === 'sessions:list' && call.args[0]?.cwd.includes('ssh://')), false, 'SSH URI never scanned as a local folder')
      const remoteReads = calls.filter((call) => call.channel === 'sessions:list' && call.args[0].ssh).length
      assert.equal(remoteReads, 0, 'more cases does not open remote histories')
      await evaluate(`${group('박지훈')}.querySelector('.case-sidebar-toggle').click()`)
      await wait(() => evaluate(`${group('박지훈')}?.textContent.includes('원격 기록 검토')`))
      assert.equal(calls.some((call) => call.channel === 'sessions:transcript' && call.args[1]), false, 'remote history expansion does not preload conversations')
      await clickText('박지훈', '원격 기록 검토')
      await wait(() => [...agents.values()].some((agent) => agent.resumeSessionId === 'remote-session'))
      const remote = [...agents.values()].find((agent) => agent.resumeSessionId === 'remote-session')
      assert.equal(remote.cwd, '/cases/kim')
      assert.equal(remote.ssh.host, profile.host, 'resume retains selected SSH host despite same local cwd')
      assert.equal(await evaluate(`${group('박지훈')}.querySelector('.case-sidebar-case-participants').textContent`), '박지훈 / 김철수', 'direct history resume preserves both parties from a closed case')
      await evaluate(`{
        const select = document.querySelector('.agent-panel[data-visible="true"] .agent-provider-select');
        select.value = 'antigravity';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }`)
      await wait(() => [...agents.values()].some(agent => agent.provider === 'antigravity'))
      const agy = [...agents.values()].find(agent => agent.provider === 'antigravity')
      assert.equal(agy.source, 'ssh')
      assert.equal(agy.cwd, remote.cwd)
      assert.deepEqual(agy.ssh, remote.ssh)
      assert.deepEqual(agy.workspaceContext, remote.workspaceContext)
      assert.notEqual(agy.id, remote.id)
      assert.equal(agy.resumeSessionId, undefined, 'a new provider must not receive a Claude session ID')
      assert.ok(!calls.some(call => call.channel === 'agent:close' && call.args[0] === remote.id), 'keep the original remote conversation')
      await evaluate(`${group('폰에서 시작한 사건')}.querySelector('.case-sidebar-toggle').click()`)
      await wait(() => evaluate(`${group('폰에서 시작한 사건')}?.textContent.includes('폰에서 작성한 초안')`))
      assert.equal(await evaluate(`${group('폰에서 시작한 사건')}.querySelector('.case-sidebar-task-origin')?.textContent`), '폰',
        'phone origin appears on history tasks before opening')
      await clickText('폰에서 시작한 사건', '폰에서 작성한 초안')
      await wait(() => [...agents.values()].some((agent) => agent.resumeSessionId === 'phone-session'))
      const phone = [...agents.values()].find((agent) => agent.resumeSessionId === 'phone-session')
      assert.equal(phone.cwd, '/cases/phone-only', 'phone-only history resumes in its original folder')
      assert.equal(phone.ssh.host, profile.host, 'phone-only history resumes on its original host')
      await wait(() => calls.some((call) => call.channel === 'workspace:autoSave' &&
        call.args[0].snapshot.terminals.some((tab) => tab.resumeSessionId === 'phone-session' && tab.originDevice === 'android')))
      await clickText('김민수', '증거목록 검토')
      await wait(() => [...agents.values()].some((agent) => agent.resumeSessionId === 'past-session-0'))
      const resumed = [...agents.values()].find((agent) => agent.resumeSessionId === 'past-session-0')
      assert.equal(resumed.cwd, '/cases/kim')
      assert.equal(resumed.ssh, undefined, 'switching from remote restores local source')
      const before = agents.size
      await clickText('김민수', '증거목록 검토')
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(agents.size, before, 'repeated selection reuses the open task')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-new-task').click()`)
      await wait(() => [...agents.values()].some((agent) => agent.cwd === '/cases/lee' && agent.id !== 'agent-1'))
      assert.equal(calls.some((call) => call.channel === 'agent:send'), false, 'navigation does not submit prompts')
      const fixedCaseOrder = await openCaseOrder()
      const leeCaseId = await evaluate(`${group('이서연')}.dataset.caseId`)
      const kimCaseId = await evaluate(`${group('김민수')}.dataset.caseId`)
      const leeTaskId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(kimCaseId)}`))
      assert.deepEqual(await openCaseOrder(), fixedCaseOrder, 'selecting a case keeps the case tab order fixed')
      await wait(() => evaluate(`!!${recentTask('증거목록 검토')}`))
      assert.equal(await evaluate(`${recentTask('증거목록 검토')}.textContent.includes('|') && ${recentTask('증거목록 검토')}.querySelector('.case-sidebar-task-case').textContent.includes('2026가단12345')`), true,
        'recent rows show session title followed by case information')
      assert.equal(await evaluate(`!!document.querySelector('.case-sidebar-recent') && !!(document.querySelector('.case-sidebar-group').compareDocumentPosition(document.querySelector('.case-sidebar-recent')) & Node.DOCUMENT_POSITION_FOLLOWING)`), true,
        'recent sessions appear below the case tabs')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(leeCaseId)}`))
      const agentsBeforeRecent = agents.size
      await evaluate(`${recentTask('증거목록 검토')}.click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(kimCaseId)}`))
      await wait(() => evaluate(`document.querySelector('.case-sidebar-recent-task .case-sidebar-task-title')?.textContent === '증거목록 검토'`))
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-recent-task .case-sidebar-task-title').textContent`), '증거목록 검토',
        'selecting a recent session moves that session to the top')
      assert.equal(await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`), resumed.id,
        'a recent session opens its corresponding conversation')
      assert.equal(agents.size, agentsBeforeRecent, 'recent navigation reuses an open agent')
      assert.deepEqual(await openCaseOrder(), fixedCaseOrder, 'recent session navigation does not reorder case tabs')
      await evaluate(`{
        const source = ${group('이서연')}.querySelector('.case-sidebar-case');
        const target = document.querySelector('.case-sidebar-group[data-open="true"] .case-sidebar-case');
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
        if (!dataTransfer.types.includes('application/x-lt-case-tab')) throw Error('Case drag must identify its own payload');
        const rect = target.getBoundingClientRect();
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientY: rect.top + 1 }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, clientY: rect.top + 1 }));
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
      }`)
      const draggedCaseOrder = [leeCaseId, ...fixedCaseOrder.filter((id) => id !== leeCaseId)]
      assert.deepEqual(await openCaseOrder(), draggedCaseOrder, 'dragging a case changes its position')
      assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem('lt:case-tab-order'))`), draggedCaseOrder,
        'dragged case order is saved for the next launch')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))`)
      assert.deepEqual(await openCaseOrder(), [draggedCaseOrder[1], draggedCaseOrder[0], ...draggedCaseOrder.slice(2)],
        'Alt+ArrowDown provides keyboard case reordering')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))`)
      assert.deepEqual(await openCaseOrder(), draggedCaseOrder, 'Alt+ArrowUp restores the previous case position')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId === ${JSON.stringify(leeTaskId)}`))
      await evaluate(`[...document.querySelectorAll('.side-view-switch button')].find(el => el.textContent.includes('파일')).click()`)
      await wait(() => evaluate(`!!document.querySelector('.tree')`))
      const selectedTask = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      assert.ok(selectedTask && agents.get(selectedTask)?.cwd === '/cases/lee')
      // Deliver the old pane's queued focus after switching to the files sidebar.
      await evaluate(`document.querySelector('[data-term-id="agent-0"]').dispatchEvent(new FocusEvent('focusin', { bubbles: true }))`)
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`), selectedTask,
        'switching to files must not reactivate a background case through a delayed focus event')
      assert.equal(calls.filter((call) => call.channel === 'fs:list').at(-1)?.args[0], '/cases/lee',
        'the files sidebar must retain the selected case folder')
      await wait(() => evaluate(`!!document.querySelector('.side-col > .sidebar')`))
      await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      await wait(() => evaluate(`!!document.querySelector('.case-sidebar')`))
      assert.deepEqual(await openCaseOrder(), draggedCaseOrder, 'manual case order survives sidebar remount')
      await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      assert.equal(await evaluate(`document.querySelectorAll('#case-sidebar').length === 1 && !document.querySelector('.case-tabs-flyout')`), true, 'repeated case navigation keeps one sidebar visible')
      await evaluate(`document.querySelector('.activity-item[title^="탐색기 표시"]').click()`)
      await wait(() => evaluate(`!document.querySelector('.side-col')`))
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', code: 'KeyO', shiftKey: true, metaKey: ${process.platform === 'darwin'}, ctrlKey: ${process.platform !== 'darwin'}, bubbles: true }))`)
      await wait(() => evaluate(`!!document.querySelector('#case-sidebar')`))
      await evaluate(`[...document.querySelectorAll('.side-view-switch button')].find(el => el.textContent.includes('파일')).click()`)
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'O', code: 'KeyO', shiftKey: true, metaKey: ${process.platform === 'darwin'}, ctrlKey: ${process.platform !== 'darwin'}, bubbles: true }))`)
      await wait(() => evaluate(`!!document.querySelector('#case-sidebar')`))
      assert.equal(await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value`), '7')
      await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value = '30'; document.querySelector('select[aria-label="최근 작업 기간"]').dispatchEvent(new Event('change', { bubbles: true }))`)
      await evaluate(`[...document.querySelectorAll('.side-view-switch button')].find(el => el.textContent.includes('파일')).click()`)
      await evaluate(`[...document.querySelectorAll('.side-view-switch button')].find(el => el.textContent.includes('사건')).click()`)
      assert.equal(await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value`), '30', 'chosen period survives sidebar remount')
      await evaluate(`document.querySelector('select[aria-label="최근 작업 기간"]').value = '7'; document.querySelector('select[aria-label="최근 작업 기간"]').dispatchEvent(new Event('change', { bubbles: true }))`)
      assert.equal(await evaluate(`!!${group('김민수')}.querySelector('.case-sidebar-tasks')`), false, 'remount keeps initial groups collapsed')
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-toggle').click()`)
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-toggle').click()`)
      assert.equal(await evaluate(`!!${group('김민수')}.querySelector('.case-sidebar-tasks')`), false, 'case can collapse')
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-toggle').click()`)
      await evaluate(`document.querySelector('.case-sidebar-add-case').click()`)
      await wait(() => evaluate(`!!document.querySelector('.new-case-launcher')`))
      await evaluate(`document.querySelector('.modal-overlay').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
      await evaluate(`document.querySelector('.shell').style.setProperty('--side-pane-width', '160px')`)
      assert.equal(await evaluate(`document.querySelector('.case-sidebar').scrollWidth <= document.querySelector('.side-col').clientWidth`), true, 'minimum width does not overflow')
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-search').getBoundingClientRect().right <= document.querySelector('.side-col').getBoundingClientRect().right`), true, 'search field fits the minimum sidebar width')
      assert.equal(await evaluate(`[...document.querySelectorAll('.case-sidebar-recent-task')].every(el => el.getBoundingClientRect().right <= document.querySelector('.side-col').getBoundingClientRect().right && el.scrollWidth <= el.clientWidth)`), true,
        'recent session names and case information fit the minimum sidebar width')
      await evaluate(`document.querySelector('.shell').style.setProperty('--side-pane-width', '272px')`)
      await clickText('김민수', '증거목록 검토')
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      win.setSize(1440, 940)
      await new Promise((resolve) => setTimeout(resolve, 200))
      await require('node:fs/promises').writeFile(screenshot, (await win.webContents.capturePage()).toPNG())
      await searchCases('제55 민사 단독')
      assert.equal(await evaluate(`document.querySelectorAll('.case-sidebar-group').length === 1 && !!${group('김민수')}`), true, 'division survives restoring and resuming an open case')
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      await require('node:fs/promises').writeFile(screenshot.replace('.png', '-search.png'), (await win.webContents.capturePage()).toPNG())
      await searchCases('')
      const localAgentIds = [...agents.values()].filter((agent) => agent.cwd === '/cases/kim' && !agent.ssh).map((agent) => agent.id)
      assert.ok(localAgentIds.length >= 2, 'bulk close covers multiple open agents')
      const closeCount = calls.filter((call) => call.channel === 'agent:close').length
      const dialogCount = calls.filter((call) => call.channel === 'dialog:message').length
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 220, clientY: 935 }))`)
      await wait(() => evaluate(`!!document.querySelector('.tab-context-menu')`))
      const bulkCloseButton = `[...document.querySelectorAll('.tab-context-menu-item')].find(el => el.textContent.includes('에이전트 탭 모두 닫기'))`
      assert.equal(await evaluate(`${bulkCloseButton}.disabled`), false)
      assert.equal(await evaluate(`document.querySelector('.tab-context-menu').getBoundingClientRect().bottom <= innerHeight`), true, 'expanded case menu stays on screen')
      await require('node:fs/promises').writeFile(screenshot.replace('.png', '-close-agents.png'), (await win.webContents.capturePage()).toPNG())
      await evaluate(`${bulkCloseButton}.click()`)
      await wait(() => calls.filter((call) => call.channel === 'agent:close').length >= closeCount + localAgentIds.length)
      const newlyClosed = calls.filter((call) => call.channel === 'agent:close').slice(closeCount).map((call) => call.args[0])
      assert.deepEqual([...new Set(newlyClosed)].sort(), localAgentIds.sort(), 'bulk close stops only this case’s local agents')
      assert.equal(calls.filter((call) => call.channel === 'dialog:message').length, dialogCount, 'idle tabs close without a confirmation')
      await wait(() => evaluate(`![...document.querySelectorAll('.tab')].some(el => el.textContent.includes('증거목록 검토') || el.textContent.includes('준비서면 쟁점 정리'))`))
      assert.equal(await evaluate(`!!${group('김민수')}`), true, 'closing all agents leaves the case open')
      await wait(() => calls.some((call) => call.channel === 'workspace:autoSave' &&
        call.args[0].location.cwd === '/cases/kim' && !call.args[0].location.ssh && call.args[0].snapshot.terminals.length === 0))
      await evaluate(`${group('김민수')}.querySelector('button[title="사건 관리"]').click()`)
      await wait(() => evaluate(`!!document.querySelector('.tab-context-menu')`))
      assert.equal(await evaluate(`${bulkCloseButton}.disabled`), true, 'no open agents disables the action')
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`)
      assert.equal(await evaluate(`document.activeElement.textContent.trim()`), '사건 닫기', 'keyboard navigation skips the disabled action')
      await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      holdDiscovery = true
      await evaluate(`window.dispatchEvent(new Event('online'))`)
      await wait(() => typeof releaseDiscovery === 'function')
      activeProfile = { ...profile, host: 'new-server.invalid', label: '새 사무실' }
      await evaluate(`window.dispatchEvent(new CustomEvent('lt:settings-updated', { detail: ${JSON.stringify({ sshProfiles: [activeProfile], notifyDone: false })} }))`)
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      releaseDiscovery()
      await wait(() => evaluate(`document.querySelector('.case-sidebar').textContent.includes('변경된 서버의 사건')`))
      assert.equal(await evaluate(`document.querySelector('.case-sidebar').textContent.includes('이전 서버에서 늦게 도착한 사건')`), false, 'stale discovery cannot put a previous SSH host back in the sidebar')
      assert.equal(calls.some((call) => call.channel === 'workspace:autoLoad' && call.args[0].cwd === '/cases/new-server'), false)
      dashboardReady = true
      await evaluate(`document.querySelector('.activitybar-top .activity-item').click()`)
      await wait(() => evaluate(`!!document.querySelector('.dash-search')`))
      await wait(() => evaluate(`document.querySelectorAll('.case-card').length === 2`))
      await evaluate(`{
        const input = document.querySelector('.dash-search');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '늦은검색');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }`)
      await wait(() => typeof releaseSearch === 'function')
      for (const query of ['제55 민사 단독', '서울중앙 55민사']) {
        await evaluate(`{
          const input = document.querySelector('.dash-search');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(query)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }`)
        await wait(() => calls.some((call) => call.channel === 'js:listCases' && call.args[0]?.search === query))
        await wait(() => evaluate(`document.querySelectorAll('.case-card').length === 1 && document.querySelector('.case-card').textContent.includes('제55민사단독')`))
      }
      releaseSearch()
      await evaluate('new Promise(resolve => setTimeout(resolve, 150))')
      assert.equal(await evaluate(`document.querySelectorAll('.case-card').length === 1 && document.querySelector('.case-card').textContent.includes('제55민사단독')`), true, 'a delayed older query cannot replace the latest results')
      await require('node:fs/promises').writeFile(screenshot.replace('.png', '-dashboard-search.png'), (await win.webContents.capturePage()).toPNG())
      const registered = { version: 1, savedAt: new Date().toISOString(), workspaceOpen: true,
        currentCase: { drafts: '/cases/shared-folder', name: '등록 사건 유지', meta: { jsId: 'registered-case' } },
        docs: [], activeTerm: 'registered-agent', terminals: [{ id: 'registered-agent', title: '등록 사건 유지',
          kind: 'agent', agentProvider: 'claude', cwd: '/cases/shared-folder', jsId: 'registered-case' }] }
      snapshots.push(registered)
      await evaluate(`document.querySelector('.case-sidebar-trigger').click(); window.dispatchEvent(new Event('online'))`)
      await searchCases('등록 사건 유지')
      await wait(() => evaluate(`!!${group('등록 사건 유지')}`))
      await evaluate(`${group('등록 사건 유지')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('[data-term-id="registered-agent"]')?.getClientRects().length > 0`))
      const registeredId = await evaluate(`${group('등록 사건 유지')}.dataset.caseId`)
      const filesButton = await evaluate(`(() => {
        const rect = [...document.querySelectorAll('.side-view-switch button')].find(el => el.textContent.includes('파일')).getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`)
      win.webContents.sendInputEvent({ type: 'mouseMove', ...filesButton })
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...filesButton })
      await wait(() => evaluate(`!!document.querySelector('.tree')`))
      const previousCloses = calls.filter(call => call.channel === 'agent:close').length
      // The server still has an older phone folder-close alongside the open registered case.
      snapshots.unshift({ ...registered, savedAt: new Date(now - day).toISOString(), workspaceOpen: false,
        currentCase: { drafts: registered.currentCase.drafts, name: registered.currentCase.name }, terminals: [] })
      snapshots.unshift({ ...registered, savedAt: new Date(now - day).toISOString(), workspaceOpen: false,
        currentCase: { ...registered.currentCase, drafts: '/' }, terminals: [] })
      snapshots.unshift({ ...registered, savedAt: new Date(now - day).toISOString(),
        currentCase: { ...registered.currentCase, drafts: '/cases/old-folder' }, terminals: [] })
      for (let refresh = 0; refresh < 2; refresh++) {
        const reads = calls.filter(call => call.channel === 'workspace:autoList').length
        await evaluate(`window.dispatchEvent(new Event('online'))`)
        await wait(() => calls.filter(call => call.channel === 'workspace:autoList').length > reads)
        await evaluate('new Promise(resolve => setTimeout(resolve, 250))')
        assert.equal(await evaluate(`document.querySelector('[data-term-id="registered-agent"]')?.getClientRects().length > 0`), true,
          'legacy or previous-location closure must not close the selected registered case while viewing files')
        assert.equal(calls.filter(call => call.channel === 'agent:close').length, previousCloses)
      }
      await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      await searchCases('등록 사건 유지')
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId`), registeredId,
        'returning from files keeps the original case selected through repeated shared refreshes')
      const savedCaseOrder = await evaluate(`JSON.parse(localStorage.getItem('lt:case-tab-order'))`)
      const savedVisits = await evaluate(`JSON.parse(localStorage.getItem('lt:session-visits'))`)
      const savedEvidenceVisit = savedVisits.find((visit) => visit.task.sessionId === 'past-session-0')
      assert.ok(savedEvidenceVisit, 'the previously viewed history session has a saved visit')
      const reloaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
      win.webContents.reload()
      await reloaded
      await wait(() => evaluate(`!!document.querySelector('.case-sidebar-trigger')`))
      if (!await evaluate(`!!document.querySelector('.case-sidebar')`)) await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      await wait(() => evaluate(`!!${group('김민수')} && !!${group('이서연')}`))
      assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem('lt:case-tab-order'))`), savedCaseOrder,
        'saved manual order survives a full renderer reload')
      await wait(() => evaluate(`!!${recentTask('증거목록 검토')}`))
      assert.equal(await evaluate(`JSON.parse(localStorage.getItem('lt:session-visits')).find(visit => visit.task.sessionId === 'past-session-0')?.openedAt`), savedEvidenceVisit.openedAt,
        'reload retains the saved visit time without treating discovery as a session selection')
      assert.equal(await evaluate(`${recentTask('증거목록 검토')}.querySelector('.case-sidebar-task-case').textContent.includes('2026가단12345')`), true,
        'a saved recent history session renders before opening its case after reload')
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(kimCaseId)}`))
      assert.equal(await evaluate(`!!document.querySelector('[data-term-id="agent-0"]')`), false, 'reload does not reopen an agent closed before saving')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(leeCaseId)}`))
      await wait(() => evaluate(`[...document.querySelectorAll('.term-pane')].some(el => el.getClientRects().length)`))
      const restoredLeeAgentId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      assert.deepEqual((await openCaseOrder()).filter((id) => id === kimCaseId || id === leeCaseId), savedCaseOrder.filter((id) => id === kimCaseId || id === leeCaseId),
        'reopened cases honor saved ordering rather than opening order after reload')
      await evaluate(`${recentTask('증거목록 검토')}.click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(kimCaseId)}`))
      await wait(async () => {
        const activeId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
        return agents.get(activeId)?.resumeSessionId === 'past-session-0'
      })
      await wait(() => evaluate(`document.querySelector('.case-sidebar-recent-task .case-sidebar-task-title')?.textContent === '증거목록 검토'`))
      assert.equal(await evaluate(`document.querySelector('.case-sidebar-recent-task .case-sidebar-task-title').textContent`), '증거목록 검토',
        'a saved recent session resumes and becomes most recent after reload')
      const recentOrderBeforeStatus = await evaluate(`[...document.querySelectorAll('.case-sidebar-recent-task')].map(el => el.title)`)
      win.webContents.send('agent:event', { type: 'status', sessionId: restoredLeeAgentId, status: 'working' })
      await wait(() => evaluate(`${group('이서연')}.querySelector('.case-sidebar-case-status')?.textContent.includes('작업 중')`))
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('.case-sidebar-recent-task')].map(el => el.title)`), recentOrderBeforeStatus,
        'background agent status updates do not reorder recent sessions')
      win.webContents.send('agent:event', { type: 'status', sessionId: restoredLeeAgentId, status: 'idle' })
      await wait(() => evaluate(`!${group('이서연')}.querySelector('.case-sidebar-case-status')?.textContent.includes('작업 중')`))
      const selectedTerm = () => evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      const termBeforeRemoval = await selectedTerm()
      await evaluate(`${recentTask('증거목록 검토')}.parentElement.querySelector('.case-sidebar-recent-remove').click()`)
      await wait(() => evaluate(`!${recentTask('증거목록 검토')}`))
      assert.equal(await selectedTerm(), termBeforeRemoval, 'removing the active recent entry leaves its conversation open')
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(leeCaseId)}`))
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`!!${recentTask('증거목록 검토')}`))
      await evaluate(`${recentTask('증거목록 검토')}.parentElement.querySelector('.case-sidebar-recent-remove').click()`)
      await wait(() => evaluate(`!${recentTask('증거목록 검토')}`))
      const afterRemoval = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
      win.webContents.reload()
      await afterRemoval
      await wait(() => evaluate(`!!document.querySelector('.case-sidebar-trigger')`))
      if (!await evaluate(`!!document.querySelector('.case-sidebar')`)) await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      await wait(() => evaluate(`!!${group('김민수')} && !!${group('이서연')}`))
      assert.equal(await evaluate(`!!${recentTask('증거목록 검토')}`), false, 'removed recents stay absent after reload')

      // Verify case and conversation sort controls (updated / prompt / custom) and conversation drag/keyboard reorder.
      assert.deepEqual(
        await evaluate(`[...document.querySelectorAll('select[aria-label="사건 정렬 기준"] option')].map(el => [el.value, el.textContent])`),
        [['updated', '최신 업데이트'], ['prompt', '최신 프롬프트'], ['custom', '임의']]
      )
      assert.deepEqual(
        await evaluate(`[...document.querySelectorAll('select[aria-label="대화 정렬 기준"] option')].map(el => [el.value, el.textContent])`),
        [['updated', '최신 업데이트'], ['prompt', '최신 프롬프트'], ['custom', '임의']]
      )
      const setSelect = (label, value) => evaluate(`{
        const el = document.querySelector(${JSON.stringify(`select[aria-label="${label}"]`)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }`)
      const kimTaskTitles = () => evaluate(`[...${group('김민수')}.querySelectorAll('.case-sidebar-tasks .case-sidebar-task-title')].map(el => el.textContent)`)
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`${group('김민수')}?.textContent.includes('증거목록 검토')`))
      // Add an open agent to 김민수 so both open cases have live agents, and verify conversation sort inside 김민수.
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-new-task').click()`)
      await wait(() => evaluate(`[...document.querySelectorAll('.term-pane')].some(el => el.getClientRects().length)`))
      const kimLiveAgentId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      await evaluate(`${group('이서연')}.querySelector('.case-sidebar-case').click()`)
      await wait(() => evaluate(`document.querySelector('.case-sidebar-group.active')?.dataset.caseId === ${JSON.stringify(leeCaseId)}`))
      const leeLiveAgentId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)

      // Case sorting: prompt vs updated vs custom
      const basePromptTs = Date.now() - 20_000
      win.webContents.send('agent:event', { type: 'message:user', sessionId: leeLiveAgentId, messageId: 'm-lee', text: '이서연 질문', timestamp: basePromptTs, attachments: [] })
      win.webContents.send('agent:event', { type: 'message:user', sessionId: kimLiveAgentId, messageId: 'm-kim', text: '김민수 질문', timestamp: basePromptTs + 10_000, attachments: [] })
      await setSelect('사건 정렬 기준', 'prompt')
      await wait(async () => (await openCaseOrder())[0] === kimCaseId)
      assert.equal((await openCaseOrder())[0], kimCaseId, 'prompt sort places the most recently prompted case first')
      // Background update on 이서연 must not overtake 김민수 in prompt mode, but MUST overtake in updated mode.
      await new Promise((resolve) => setTimeout(resolve, 20))
      win.webContents.send('agent:event', { type: 'status', sessionId: leeLiveAgentId, status: 'working' })
      await wait(() => evaluate(`${group('이서연')}.querySelector('.case-sidebar-case-status')?.textContent.includes('작업 중')`))
      assert.equal((await openCaseOrder())[0], kimCaseId, 'background update does not reorder cases in prompt sort mode')
      await setSelect('사건 정렬 기준', 'updated')
      await wait(async () => (await openCaseOrder())[0] === leeCaseId)
      assert.equal((await openCaseOrder())[0], leeCaseId, 'updated sort promotes the most recently updated case')
      // Dragging 김민수 onto 이서연 while in updated mode auto-switches case sort to custom.
      await evaluate(`{
        const source = ${group('김민수')}.querySelector('.case-sidebar-case');
        const target = ${group('이서연')}.querySelector('.case-sidebar-case');
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
      }`)
      await wait(() => evaluate(`document.querySelector('select[aria-label="사건 정렬 기준"]').value === 'custom'`))
      assert.equal((await openCaseOrder())[0], kimCaseId, 'dragging a case from updated mode switches to custom and keeps dropped order')

      // Conversation sorting inside 김민수: updated vs prompt vs custom
      if (!await evaluate(`!!${group('김민수')}.querySelector('.case-sidebar-tasks')`)) {
        await evaluate(`${group('김민수')}.querySelector('.case-sidebar-toggle').click()`)
      }
      await wait(async () => (await kimTaskTitles()).includes('증거목록 검토'))
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-new-task').click()`)
      await wait(async () => (await kimTaskTitles()).length >= 3)
      const kimSecondAgentId = await evaluate(`[...document.querySelectorAll('.term-pane')].find(el => el.getClientRects().length)?.dataset.termId`)
      assert.notEqual(kimSecondAgentId, kimLiveAgentId)
      win.webContents.send('agent:event', { type: 'message:user', sessionId: kimSecondAgentId, messageId: 'm-kim-2', text: '이전 프롬프트', timestamp: basePromptTs + 5_000, attachments: [] })
      win.webContents.send('agent:event', { type: 'message:user', sessionId: kimLiveAgentId, messageId: 'm-kim-3', text: '최신 프롬프트', timestamp: basePromptTs + 15_000, attachments: [] })
      await new Promise((resolve) => setTimeout(resolve, 20))
      win.webContents.send('agent:event', { type: 'message:assistant_done', sessionId: kimSecondAgentId, messageId: 'a-kim-2' })
      await setSelect('대화 정렬 기준', 'updated')
      const kimTaskKeys = () => evaluate(`[...${group('김민수')}.querySelectorAll('.case-sidebar-tasks .case-sidebar-task')].map(el => el.dataset.taskKey)`)
      await wait(async () => (await kimTaskKeys())[0] === kimSecondAgentId)
      assert.equal((await kimTaskKeys())[0], kimSecondAgentId, 'updated conversation sort puts the latest updated conversation first')
      await setSelect('대화 정렬 기준', 'prompt')
      await wait(async () => (await kimTaskKeys())[0] === kimLiveAgentId)
      assert.equal((await kimTaskKeys())[0], kimLiveAgentId, 'prompt conversation sort puts the latest prompted conversation first')
      const beforeTaskDrag = await kimTaskKeys()
      await evaluate(`{
        const tasks = [...${group('김민수')}.querySelectorAll('.case-sidebar-tasks .case-sidebar-task')];
        const source = tasks[1];
        const target = tasks[0];
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
      }`)
      await wait(() => evaluate(`document.querySelector('select[aria-label="대화 정렬 기준"]').value === 'custom'`))
      assert.deepEqual((await kimTaskKeys()).slice(0, 2), [beforeTaskDrag[1], beforeTaskDrag[0]], 'dragging a conversation switches to custom and moves it')
      await evaluate(`${group('김민수')}.querySelector('.case-sidebar-tasks .case-sidebar-task').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))`)
      assert.deepEqual((await kimTaskKeys()).slice(0, 2), [beforeTaskDrag[0], beforeTaskDrag[1]], 'Alt+ArrowDown reorders conversations')

      // Persist selected sort modes across full reload
      await setSelect('사건 정렬 기준', 'prompt')
      await setSelect('대화 정렬 기준', 'custom')
      const afterSortReload = new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
      win.webContents.reload()
      await afterSortReload
      await wait(() => evaluate(`!!document.querySelector('.case-sidebar-trigger')`))
      if (!await evaluate(`!!document.querySelector('.case-sidebar')`)) await evaluate(`document.querySelector('.case-sidebar-trigger').click()`)
      await wait(() => evaluate(`!!document.querySelector('select[aria-label="사건 정렬 기준"]')`))
      assert.equal(await evaluate(`document.querySelector('select[aria-label="사건 정렬 기준"]').value`), 'prompt', 'case sort mode persists across reload')
      assert.equal(await evaluate(`document.querySelector('select[aria-label="대화 정렬 기준"]').value`), 'custom', 'conversation sort mode persists across reload')

      assert.deepEqual(errors, [])
      console.log('case sidebar UI: fixed case order, sort modes (updated/prompt/custom), drag/keyboard reorder, reload persistence, recent session resume, background status stability, narrow layout, search, attention filter, IME/Escape, lazy startup, pagination, retry and SSH resume isolation OK')
      console.log(`Screenshot: ${screenshot}`)
      app.exit(0)
    } catch (error) {
      console.error(error)
      console.error(JSON.stringify({ errors, dom: await evaluate('document.body.innerText').catch(() => '') }))
      app.exit(1)
    }
  })()
}
await fs.writeFile(path.join(temp, 'main.cjs'), `(${runApp.toString()})(${JSON.stringify({ root, temp, screenshot })})`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
try {
  const code = await new Promise((resolve, reject) => {
    const proc = spawn(createRequire(import.meta.url)('electron'), [path.join(temp, 'main.cjs')], { env, stdio: 'inherit' })
    proc.on('error', reject)
    proc.on('exit', resolve)
  })
  assert.equal(code, 0)
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
