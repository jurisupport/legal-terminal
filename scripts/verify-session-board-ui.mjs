import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'

const root = process.cwd()
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'lt-session-board-ui-'))
const shotDir = path.join(root, '.omx', 'screenshots')
await fs.mkdir(shotDir, { recursive: true })
const kanbanShot = path.join(shotDir, 'session-board-kanban.png')
const casesShot = path.join(shotDir, 'session-board-cases.png')
const detailShot = path.join(shotDir, 'session-board-detail.png')

const stylesCss = await fs.readFile(path.join(root, 'src/renderer/src/styles.css'), 'utf8')
await fs.writeFile(path.join(temp, 'app.css'), stylesCss)

const source = `
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import SessionBoard, { useWorkspaceBoard } from './src/renderer/src/dashboard/SessionBoard.tsx'
import WorkspaceReviews from './src/renderer/src/dashboard/WorkspaceReviews.tsx'
import { DECK_BOARD_CONTROL_EVENT, DECK_BOARD_STATE_EVENT } from './src/shared/deckBridge.ts'

const now = Date.now()
const hour = 3600000
const liveSessions = [
  {
    tabId: 'tab-run',
    sessionId: 'sess-run',
    title: '손해배상 준비서면',
    sessionTitle: '원고 주장 반박 준비서면 작성',
    kind: 'agent',
    provider: 'claude',
    cwd: '/cases/2026가단12345',
    caseNumber: '2026가단12345',
    caseName: '손해배상',
    status: 'working',
    attention: false,
    createdAt: now - 12 * 60000
  },
  {
    tabId: 'tab-q',
    sessionId: 'sess-q',
    title: '임대차 보증금 쟁점',
    sessionTitle: '보증금 반환 범위 및 지연손해금 기산일 확인',
    kind: 'agent',
    provider: 'codex',
    cwd: '/cases/2026가합55012',
    caseNumber: '2026가합55012',
    caseName: '임대차보증금',
    profileId: 'office',
    sshLabel: '사무실 맥미니',
    status: 'question',
    attention: true,
    createdAt: now - 25 * 60000
  },
  {
    tabId: 'tab-done-live',
    sessionId: 'sess-done-live',
    title: '계약서 독소조항 검토',
    kind: 'agent',
    provider: 'claude',
    cwd: '/cases/2026가단12345',
    caseNumber: '2026가단12345',
    caseName: '손해배상',
    status: 'done',
    attention: true,
    createdAt: now - 8 * 60000
  },
  {
    tabId: 'tab-ag',
    sessionId: 'sess-ag-1234',
    title: '일반 질문',
    kind: 'agent',
    provider: 'antigravity',
    cwd: '/cases/2026가합55012',
    caseNumber: '2026가합55012',
    caseName: '임대차보증금',
    profileId: 'office',
    sshLabel: '사무실 맥미니',
    status: 'done',
    attention: false,
    createdAt: now - 15 * 60000
  }
]

liveSessions.push(
  { ...liveSessions[3], tabId: 'tab-ag-copy' },
  { ...liveSessions[3], tabId: 'idle-tab', sessionId: 'idle-sid', status: 'idle', remoteLive: true }
)
const workLogDays = [
  {
    date: new Date(now).toISOString().slice(0, 10),
    epoch: now - hour,
    items: [
      {
        sessionId: 'sess-run',
        cwd: '/cases/2026가단12345',
        caseNumber: '2026가단12345',
        caseName: '손해배상',
        title: '원고 주장 반박 준비서면 작성',
        workSummary: '갑호증 1~7호 대조 후 과실상계 항변 초안 작성 중',
        count: 5,
        lastTs: now - 2 * 60000,
        status: 'running',
        files: [{ path: '/cases/2026가단12345/준비서면_초안.md', kind: 'write' }],
        costUsd: 0.48
      },
      {
        sessionId: 'sess-unfinished',
        cwd: '/cases/2026가단12345',
        caseNumber: '2026가단12345',
        caseName: '손해배상',
        title: '증거설명서 정리',
        firstText: '갑 제1호증부터 제12호증까지 입증취지 표 만들어줘',
        count: 2,
        lastTs: now - 3 * hour,
        status: 'unfinished',
        statusReason: '중지됨',
        files: [],
        costUsd: 0.14
      },
      {
        sessionId: 'sess-done-1',
        cwd: '/cases/2026나7788',
        caseNumber: '2026나7788',
        caseName: '대여금 항소심',
        originDevice: 'android',
        title: '항소이유서 **핵심 판례** 조사',
        workSummary: '**대법원 2021다245678** 등 소멸시효 중단 관련 판례 4건 정리 완료 (\`판례요약.md\` 반영)',
        count: 6,
        lastTs: now - 5 * hour,
        status: 'done',
        files: [
          { path: '/cases/2026나7788/판례요약.md', kind: 'write' },
          { path: '/cases/2026나7788/항소이유서.md', kind: 'edit' }
        ],
        costUsd: 0.62
      }
    ]
  }
]

window.events = []
window.transcriptCalls = []
window.snapshotCalls = []
window.lt = {
  agent: {
    snapshot: async (tabId, opts) => {
      window.snapshotCalls.push([tabId, !!opts?.includeMessages])
      if (tabId === 'tab-ag') {
        return {
          ok: true,
          session: {
            id: tabId,
            cwd: '/cases/2026가합55012',
            provider: 'antigravity',
            source: 'ssh',
            resumeSessionId: 'sess-ag-1234',
            firstUserText: '임대차 보증금 지연손해금 기산일을 정리해 주세요.',
            turnCount: 2,
            messages: [
              { id: 'live-u2', role: 'user', text: '보증금 반환 청구서 초안도 만들어 주세요.' },
              { id: 'live-a2', role: 'assistant', text: '보증금 반환 청구서 초안을 작성했습니다.' }
            ]
          }
        }
      }
      return { ok: false }
    }
  },
  sessions: {
    workLog: async () => workLogDays,
    transcript: async (sessionId, ssh, provider) => {
      window.transcriptCalls.push([sessionId, provider || 'claude', ssh?.host || 'local'])
      if (provider === 'antigravity') {
        return {
          sessionId,
          model: 'gemini-4-neon-high',
          mtime: now,
          files: [{ path: '/cases/2026가합55012/청구서_초안.md', kind: 'write' }],
          messages: [
            { id: 'ag-0', role: 'user', text: '임대차 보증금 지연손해금 기산일을 정리해 주세요.' },
            { id: 'ag-1', role: 'assistant', text: '명도 완료 다음 날부터 연 12% 지연손해금이 기산됩니다.' },
            { id: 'ag-2', role: 'user', text: '보증금 반환 청구서 초안도 만들어 주세요.' }
          ]
        }
      }
      return {
        sessionId,
        messages: [
          { id: 'm1', role: 'user', text: '**핵심 판례**와 입증취지를 정리해 주세요. (\`항소이유서.md\` 참고)' },
          {
            id: 'm2',
            role: 'assistant',
            text: [
              '## 판례 조사 요약',
              '',
              '요청하신 **대법원 판례 4건**과 증거 대조표를 정리했습니다. [판례요약.md](판례요약.md)에도 반영했습니다.',
              '',
              '- **소멸시효 중단**: 재판상 청구 및 최고 효력 검토',
              '- \`항소이유서.md\` 제3장 논거 보강 완료',
              '',
              '| 사건번호 | 핵심 쟁점 | 결론 |',
              '| --- | --- | --- |',
              '| 대법원 2021다245678 | 소멸시효 중단 범위 | 일부 승소 |',
              '| 대법원 2019다299800 | 변제충당 순서 | 원심 파기 |',
              '',
              '\`\`\`ts',
              'const interestRate = 0.12',
              '\`\`\`',
              '',
              '> 추가 확인이 필요한 쟁점은 다음 변론기일 전까지 보완하겠습니다.',
              '',
              '세부 검토 메모: '.repeat(45)
            ].join('\\n')
          }
        ]
      }
    }
  },
  js: {
    listCases: async () => ({
      ok: true,
      cases: [
        {
          id: 'c1',
          caseNumber: '2026가단12345',
          caseName: '손해배상',
          court: '서울중앙지방법원',
          parties: [
            { role: 'client', party: { name: '김철수' } },
            { role: 'opponent', party: { name: '박영희' } }
          ]
        },
        {
          id: 'c2',
          caseNumber: '2026가합55012',
          caseName: '임대차보증금',
          court: '서울동부지방법원',
          parties: [
            { role: 'client', party: { name: '이민수' } },
            { role: 'opponent', party: { name: '최임대' } }
          ]
        },
        {
          id: 'c3',
          caseNumber: '2026나7788',
          caseName: '대여금 항소심',
          court: '서울고등법원',
          parties: [
            { role: 'client', party: { name: '정대여' } }
          ]
        }
      ]
    })
  }
}

function App() {
  const [closed, setClosed] = useState(false)
  const workspace = useWorkspaceBoard(liveSessions, closed, 0)
  if (closed) return <WorkspaceReviews items={workspace.items} onSelect={item => window.events.push(['pick', item.sessionId])} />
  return (
    <div style={{ height: '100vh', width: '100vw' }}>
      <SessionBoard
        liveSessions={liveSessions}
        sshProfiles={[{ id: 'office', label: '사무실 맥미니', host: '10.0.0.2', port: 22, user: 'lawyer' }]}
        onClose={() => { window.events.push(['close']); setClosed(true) }}
        onFocusSession={(tabId) => window.events.push(['focus', tabId])}
        onCloseSession={(tabId) => window.events.push(['closeTab', tabId])}
        onResumeSession={(item, opts) => window.events.push(['resume', item.sessionId, !!opts?.newTab])}
        onOpenFile={(file, profileId) => window.events.push(['openFile', file, profileId || ''])}
        onStartGeneralChat={() => window.events.push(['generalChat'])}
        onOpenCase={(c) => window.events.push(['openCase', c.id])}
        onOpenFolder={() => window.events.push(['openFolder'])}
      />
    </div>
  )
}

let deckBoard
window.addEventListener(DECK_BOARD_STATE_EVENT, (e) => { deckBoard = e.detail })
createRoot(document.getElementById('root')).render(<App />)

window.uiCheck = async () => {
  const wait = async (fn, msg) => {
    for (let i = 0; i < 100; i++) {
      if (fn()) return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('Timeout: ' + msg)
  }
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }
  await wait(() => document.querySelectorAll('.sb-card').length === 6, '6 unified cards (4 live + 2 past, sess-run deduplicated)')
  await wait(() => document.querySelector('.sb-lane-running .sb-card-case')?.textContent?.includes('김철수 / 박영희'), 'party names shown next to case number and case name')
  check(document.querySelectorAll('.sb-lane').length === 3, '3 intuitive lanes (진행 중 / 확인 필요 / 완료)')
  check(document.querySelectorAll('.sb-lane-running .sb-card').length === 1, '1 running card')
  check(document.querySelectorAll('.sb-lane-review .sb-card').length === 4, '4 review cards (question + live AI done + antigravity result + unfinished)')
  check(document.querySelectorAll('.sb-lane-done .sb-card').length === 1, '1 done card')

  const search = document.querySelector('.sb-search')
  const setSearch = value => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, value)
    search.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const selectFilter = (label, value) => {
    const field = document.querySelector('.sb-toolbar select[aria-label="' + label + '"]')
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }
  selectFilter('AI 제공자', 'antigravity')
  await wait(() => document.querySelectorAll('.sb-card').length === 1 && deckBoard?.counts.review === 1, 'AI scope on board and deck')
  selectFilter('검색 범위', 'title')
  setSearch('일반 질문'.normalize('NFD'))
  await wait(() => document.querySelector('.sb-card-title')?.textContent.includes('일반 질문'), 'normalized title')
  setSearch('없는 제목')
  await wait(() => !document.querySelector('.sb-card') && deckBoard?.counts.review === 0, 'no title match')
  const reset = [...document.querySelectorAll('.sb-toolbar button')].find(b => b.textContent === '필터 초기화')
  reset.click()
  await wait(() => !search.value && document.querySelectorAll('.sb-card').length === 6, 'reset provider and title')
  setSearch('증거설명서 정리')
  await wait(() => deckBoard?.counts.review === 1 && document.querySelectorAll('.sb-lane-review .sb-card').length === 1, 'deck matches filtered lane')
  check(deckBoard.items[0].sessionId === 'sess-unfinished', 'same review after search')
  setSearch('')
  await wait(() => deckBoard?.counts.review === 4, 'reset search restores reviews')
  // The deck sends this command on a long press of a review card.
  const toggle = (card, done) => {
    const { overrideKey, sessionId, tabId, lastTs } = card
    const event = new CustomEvent(DECK_BOARD_CONTROL_EVENT, {
      cancelable: true, detail: { toggleDone: { type: 'board_toggle_done', overrideKey, sessionId, tabId, lastTs, done } }
    })
    check(!window.dispatchEvent(event), 'open board consumed the deck action')
  }
  const question = () => deckBoard?.items.find((item) => item.sessionId === 'sess-q')
  await wait(() => question()?.lane === 'review', 'deck received question')
  toggle(question(), true)
  await wait(() => question()?.lane === 'done' && deckBoard.counts.review === 3, 'deck marked old question done')
  toggle({ overrideKey: 'session:office:loading', sessionId: 'loading', lastTs: now }, true)
  const saved = JSON.parse(localStorage.getItem('lt:session-board:overrides:v1'))
  check(saved['sid:loading']?.state === 'done', 'deck completion survives missing card during refresh')
  check(saved['sid:sess-q']?.state === 'done' && saved['tab:tab-q']?.state === 'done', 'session and tab aliases saved')
  toggle(question(), false)
  await wait(() => question()?.lane === 'review' && deckBoard.counts.review === 4, 'deck reopened question')

  // 1-click "✓ 완료" moves card from 확인 필요 -> 완료
  document.querySelector('.sb-lane-review .sb-card-done-btn').click()
  await wait(() => document.querySelectorAll('.sb-lane-review .sb-card').length === 3 && document.querySelectorAll('.sb-lane-done .sb-card').length === 2, '1-click complete moves card to done lane')

  // 1-click "↩ 다시 확인" moves card back from 완료 -> 확인 필요
  document.querySelector('.sb-lane-done .sb-card-reopen-btn').click()
  await wait(() => document.querySelectorAll('.sb-lane-review .sb-card').length === 4 && document.querySelectorAll('.sb-lane-done .sb-card').length === 1, '1-click reopen moves card back to review lane')

  // Cards render markdown as rich text without raw syntax markers or nested <a>
  const doneCard = document.querySelector('.sb-lane-done .sb-card')
  check(doneCard.querySelector('.sb-card-title strong')?.textContent === '핵심 판례', 'card title renders bold markdown')
  check(doneCard.querySelector('.sb-card-summary strong')?.textContent === '대법원 2021다245678', 'card summary renders bold markdown')
  check(doneCard.querySelector('.sb-card-summary code')?.textContent === '판례요약.md', 'card summary renders inline code')
  check(!doneCard.textContent.includes('**'), 'card hides raw markdown markers')
  check(doneCard.querySelectorAll('a').length === 0, 'card does not nest anchor tags inside clickable card')

  // Open detail modal on done card and inspect rich-text markdown + table + code + file click
  doneCard.click()
  await wait(() => document.querySelector('.sb-dialog[open]')?.textContent.includes('요청하신 대법원 판례'), 'transcript preview rendered')
  const dialog = document.querySelector('.sb-dialog[open]')
  check(dialog.querySelector('.sb-detail-summary strong')?.textContent === '대법원 2021다245678', 'detail summary renders rich markdown')
  check(dialog.querySelector('.sb-transcript-preview h2')?.textContent === '판례 조사 요약', 'transcript renders markdown heading')
  check(dialog.querySelector('.sb-transcript-preview .sb-table-scroll table') !== null, 'transcript wraps markdown table in scroll container')
  check(dialog.querySelector('.sb-transcript-preview .agent-code-block .agent-code-copy-btn') !== null, 'transcript renders highlighted code block with copy button')
  check(dialog.querySelector('.sb-transcript-preview blockquote') !== null, 'transcript renders blockquote')
  check(!dialog.querySelector('.sb-transcript-preview').textContent.includes('## '), 'transcript hides raw heading syntax')
  const toggleBtn = dialog.querySelector('.sb-msg-toggle')
  check(toggleBtn && toggleBtn.textContent === '전체 보기', 'long message shows expand toggle')
  toggleBtn.click()
  await wait(() => dialog.querySelector('.sb-msg-toggle')?.textContent === '접기', 'expand toggle expands full message')
  dialog.querySelector('.sb-transcript-preview a').click()
  check(window.events.at(-1)[0] === 'openFile' && window.events.at(-1)[1] === '/cases/2026나7788/판례요약.md', 'markdown file link opens resolved file')
  document.querySelector('.sb-dialog .sb-file-chip').click()
  check(window.events.at(-1)[0] === 'openFile', 'file chip opens file')
  document.querySelector('.sb-dialog .sb-dialog-head button').click()
  await wait(() => !document.querySelector('.sb-dialog[open]'), 'detail modal closed')

  // Open detail modal on Antigravity card and verify merged disk + live preview, summary, count, and files
  const agCard = [...document.querySelectorAll('.sb-lane-review .sb-card')].find((el) =>
    el.querySelector('.sb-card-title')?.textContent?.includes('일반 질문')
  )
  check(!!agCard, 'antigravity card rendered in review lane')
  agCard.click()
  await wait(
    () => document.querySelector('.sb-dialog[open]')?.textContent?.includes('보증금 반환 청구서 초안을 작성했습니다.'),
    'antigravity live + disk transcript preview rendered'
  )
  const agDialog = document.querySelector('.sb-dialog[open]')
  check(
    window.snapshotCalls.some((c) => c[0] === 'tab-ag' && c[1] === true),
    'antigravity detail fetches live snapshot with includeMessages'
  )
  check(
    window.transcriptCalls.some((c) => c[0] === 'sess-ag-1234' && c[1] === 'antigravity' && c[2] === '10.0.0.2'),
    'antigravity detail fetches remote antigravity transcript'
  )
  check(
    agDialog.querySelector('.sb-detail-summary')?.textContent?.includes('임대차 보증금 지연손해금 기산일을 정리해 주세요.'),
    'antigravity detail shows fallback work summary from user prompt'
  )
  check(
    agDialog.querySelector('.sb-meta-grid')?.textContent?.includes('2회'),
    'antigravity detail shows turn count'
  )
  check(
    agDialog.querySelector('.sb-file-chip')?.textContent?.includes('청구서_초안.md'),
    'antigravity detail shows files from transcript'
  )
  const agMsgs = [...agDialog.querySelectorAll('.sb-transcript-preview .sb-msg')]
  check(agMsgs.length === 4, 'antigravity merged preview deduplicates overlapping prompt (expected 4, got ' + agMsgs.length + ')')
  agDialog.querySelector('.sb-dialog-head button').click()
  await wait(() => !document.querySelector('.sb-dialog[open]'), 'antigravity detail modal closed')

  // Direct 1-click jump from running live card
  document.querySelector('.sb-lane-running .sb-card-jump').click()
  check(window.events.some((e) => e[0] === 'focus' && e[1] === 'tab-run'), 'live card jump focuses tab')

  await wait(() => document.querySelectorAll('.workspace-reviews li').length === 4, 'all reviews survive return to workspace')
  const menu = document.querySelector('.workspace-reviews')
  check(menu.querySelector('summary span').textContent === '4', 'workspace review count')
  menu.querySelector('summary').click()
  const rows = [...menu.querySelectorAll('li button')]
  const expected = deckBoard.items.filter(item => item.lane === 'review')
  check(rows.every((row, i) => row.querySelector('strong').textContent === expected[i].title), 'same titles and order as board')
  rows.find(row => row.textContent.includes('증거설명서 정리')).click()
  check(window.events.at(-1)[1] === 'sess-unfinished' && !menu.open, 'select a work-log session')
  return { ok: true, reviews: rows.length }
}
`

await build({
  stdin: { contents: source, resolveDir: root, loader: 'tsx' },
  bundle: true,
  outfile: path.join(temp, 'ui.js'),
  platform: 'browser',
  jsx: 'automatic'
})
await fs.writeFile(
  path.join(temp, 'index.html'),
  '<html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"><link rel="stylesheet" href="ui.css"></head><body><div id="root"></div><script src="ui.js"></script></body></html>'
)
await fs.writeFile(
  path.join(temp, 'main.cjs'),
  `const { app, BrowserWindow } = require('electron')
const fs = require('fs')
app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1360, height: 860, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } })
  try {
    await w.loadFile(${JSON.stringify(path.join(temp, 'index.html'))})
    for (let i = 0; i < 100; i++) {
      if (await w.webContents.executeJavaScript('typeof window.uiCheck === "function"')) break
      await new Promise((r) => setTimeout(r, 25))
    }
    await w.webContents.executeJavaScript('new Promise(r => setTimeout(r, 120))')
    fs.writeFileSync(${JSON.stringify(kanbanShot)}, (await w.webContents.capturePage()).toPNG())
    await w.webContents.executeJavaScript('[...document.querySelectorAll(".sb-view-tabs button")].find(b => b.textContent.trim() === "사건별 보기").click()')
    await w.webContents.executeJavaScript('new Promise(r => setTimeout(r, 120))')
    fs.writeFileSync(${JSON.stringify(casesShot)}, (await w.webContents.capturePage()).toPNG())
    await w.webContents.executeJavaScript('[...document.querySelectorAll(".sb-view-tabs button")].find(b => b.textContent.trim() === "상태별 보드").click()')
    await w.webContents.executeJavaScript('new Promise(r => setTimeout(r, 80))')
    await w.webContents.executeJavaScript('document.querySelector(".sb-lane-done .sb-card").click()')
    await w.webContents.executeJavaScript('new Promise(r => setTimeout(r, 180))')
    fs.writeFileSync(${JSON.stringify(detailShot)}, (await w.webContents.capturePage()).toPNG())
    await w.webContents.executeJavaScript('document.querySelector(".sb-dialog .sb-dialog-head button").click()')
    await w.webContents.executeJavaScript('new Promise(r => setTimeout(r, 80))')
    const res = await w.webContents.executeJavaScript('window.uiCheck()')
    console.log('SESSION_BOARD_UI_RESULT ' + JSON.stringify(res))
    app.exit(0)
  } catch (err) {
    console.error(err)
    app.exit(1)
  }
})`
)

const electron =
  process.platform === 'darwin'
    ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    : path.join(root, 'node_modules/electron/dist/electron')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(electron, [path.join(temp, 'main.cjs'), `--user-data-dir=${path.join(temp, 'profile')}`], { env })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, output }))
    setTimeout(() => {
      child.kill()
      reject(new Error('SessionBoard UI test timeout'))
    }, 30000).unref()
  })
  assert.equal(result.code, 0, result.output)
  console.log(result.output.split('\n').filter((line) => line.includes('SESSION_BOARD_UI_RESULT')).join('\n'))
  console.log('Screenshots:', kanbanShot, casesShot)
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
