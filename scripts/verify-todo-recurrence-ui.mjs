import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'todo-recurrence-ui-'))
const screenshot = path.join(root, '.omx/screenshots/todo-recurrence-ui.png')
await fs.mkdir(path.dirname(screenshot), { recursive: true })

const source = `
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import TodosDashboard from './src/renderer/src/dashboard/TodosDashboard'
import TodayTodos from './src/renderer/src/dashboard/TodayTodos'
import { useTodoSnapshot } from './src/renderer/src/dashboard/useTodoSnapshot'
import { emptyCaseManagementUi } from './src/shared/caseManagement'
import { kstDateKey } from './src/shared/todoSummary'
import './src/renderer/src/styles.css'

const weeklyFri = { frequency: 'weekly', interval: 1, daysOfWeek: [5] }
let seq = 10
let rows = [
  { id: 'm14-offset', title: 'M14 오프셋 할일', status: 'pending', caseId: 'case-1', caseName: '대여금 사건', caseNumber: '2026가단100', dueDate: '2026-12-11T00:00:00+09:00', version: 1 },
  { id: 'm14-utc', title: 'M14 UTC 할일', status: 'pending', caseId: 'case-1', caseName: '대여금 사건', caseNumber: '2026가단100', dueDate: '2026-12-10T15:00:00Z', version: 1 },
  { id: 'm14-date', title: 'M14 날짜전용 할일', status: 'pending', caseId: 'case-1', caseName: '대여금 사건', caseNumber: '2026가단100', dueDate: '2026-12-11', version: 1 },
  { id: 'stop-me', title: '중단 테스트 할일', status: 'pending', caseId: 'case-1', caseName: '대여금 사건', caseNumber: '2026가단100', dueDate: '2026-12-11', version: 1, recurrence: weeklyFri, recurrenceSeriesId: 'series-stop', recurrenceOccurrence: 3 },
  { id: 'stop-complete', title: '완료중단 테스트 할일', status: 'pending', caseId: 'case-1', caseName: '대여금 사건', caseNumber: '2026가단100', dueDate: '2026-12-11', version: 1, recurrence: weeklyFri, recurrenceSeriesId: 'series-stop2', recurrenceOccurrence: 2 }
]
const capabilities = {
  queryFields: ['fields', 'includeClosed', 'recurrenceSeriesId'],
  createFields: ['priority', 'parentId', 'reviewAt', 'recurrence'],
  updateFields: ['priority', 'reviewAt', 'evidence', 'waitingFor', 'recurrence'],
  statusFields: ['childDispositions', 'version', 'stopRecurrence'],
  evidenceSuggestions: false,
  caseClosure: true,
  caseEngagement: true
}
window.calls = []
window.lt = {
  todo: {
    capabilities: async () => ({ ok: true, capabilities }),
    list: async (params = {}) => {
      window.calls.push(['list', params])
      if (params.recurrenceSeriesId) {
        return { ok: true, todos: rows.filter(r => r.recurrenceSeriesId === params.recurrenceSeriesId) }
      }
      if (params.openOnly) {
        return { ok: true, todos: rows.filter(r => ['pending', 'in_progress'].includes(r.status)) }
      }
      return { ok: true, todos: [...rows] }
    },
    get: async (id) => ({ ok: true, todo: rows.find(r => r.id === id) ?? null }),
    create: async (input) => {
      window.calls.push(['create', input])
      const id = 'created-' + (++seq)
      const todo = {
        ...input,
        id,
        status: 'pending',
        version: 1,
        recurrence: input.recurrence ?? null,
        recurrenceSeriesId: input.recurrence ? 'series-' + id : null,
        recurrenceOccurrence: input.recurrence ? 1 : null
      }
      rows = [todo, ...rows]
      return { ok: true, todo }
    },
    update: async (id, patch) => {
      window.calls.push(['update', id, patch])
      let updated = null
      rows = rows.map(r => {
        if (r.id !== id) return r
        updated = { ...r, ...patch, version: (r.version ?? 1) + 1 }
        return updated
      })
      return { ok: true, todo: updated, nextTask: null }
    },
    complete: async (id, _text, _ctx, options = {}) => {
      window.calls.push(['complete', id, options])
      const target = rows.find(r => r.id === id)
      const done = { ...target, status: 'completed', version: (target?.version ?? 1) + 1, ...(options.stopRecurrence ? { recurrence: null } : {}) }
      let nextTask = null
      if (target?.recurrence && !options.stopRecurrence) {
        nextTask = {
          ...target,
          id: 'next-' + (++seq),
          status: 'pending',
          dueDate: '2026-12-18T14:59:00.000Z',
          version: 1,
          recurrenceOccurrence: (target.recurrenceOccurrence ?? 1) + 1,
          recurrenceSourceTaskId: target.id
        }
      }
      rows = rows.map(r => r.id === id ? done : r)
      if (nextTask) rows = [nextTask, ...rows]
      return { ok: true, todo: { ...done, nextTask }, nextTask }
    },
    archive: async (id, options) => {
      window.calls.push(['archive', id, options])
      rows = rows.map(r => r.id === id ? { ...r, status: 'closed' } : r)
      return { ok: true }
    },
    appendProgress: async () => ({ ok: true })
  },
  js: {
    hasToken: async () => true,
    listCases: async () => ({ ok: true, cases: [
      { id: 'case-1', caseNumber: '2026가단100', caseName: '대여금 사건', status: 'active', parties: [], hearings: [] },
      { id: 'case-2', caseNumber: '2026가단200', caseName: '이관 대상 사건', status: 'active', parties: [], hearings: [] }
    ] }),
    caseClosurePreview: async (id) => ({
      ok: true,
      preview: {
        id,
        version: 4,
        status: 'active',
        engagementStatus: 'retained',
        blocked: false,
        tasks: rows.filter(r => r.caseId === id && ['pending', 'in_progress'].includes(r.status))
      }
    }),
    updateCaseStatus: async (id, status, dispositions, version) => {
      window.calls.push(['updateCaseStatus', id, status, dispositions, version])
      const stoppedIds = []
      const transferredIds = []
      rows = rows.map(r => {
        const d = (dispositions ?? []).find(x => x.id === r.id)
        if (!d || !r.recurrence) return r
        if (d.action === 'transfer') {
          transferredIds.push(r.id)
          return { ...r, caseId: d.targetCaseId }
        }
        stoppedIds.push(r.id)
        return { ...r, recurrence: null }
      })
      const notice = {
        action: 'stopped',
        stoppedCount: stoppedIds.length,
        stoppedTaskIds: stoppedIds,
        transferredCount: transferredIds.length,
        transferredTaskIds: transferredIds,
        message: '열린 반복 할일 ' + stoppedIds.length + '건의 반복 설정이 중단되었습니다.'
      }
      return { ok: true, case: { id, status }, recurringTasksNotice: notice }
    },
    updateCaseEngagement: async () => ({ ok: true, recurringTasksNotice: null })
  },
  app: { openExternal: async () => {} }
}

function Harness() {
  const snapshot = useTodoSnapshot(0)
  const today = kstDateKey(new Date())
  const caseUi = {
    state: {
      generation: 'test',
      revision: 1,
      ui: { ...emptyCaseManagementUi(), focus: { date: today, taskIds: ['m14-offset', 'm14-utc', 'm14-date'] } }
    },
    busy: false,
    error: '',
    refresh: async () => {},
    update: async () => true
  }
  return (
    <div style={{ height: '100vh', overflow: 'auto' }}>
      <TodayTodos snapshot={snapshot} caseUi={caseUi} />
      <TodosDashboard snapshot={snapshot} />
    </div>
  )
}
createRoot(document.getElementById('root')).render(<Harness />)

window.uiCheck = async () => {
  const wait = async (fn) => { for (let i = 0; i < 120; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 25)) } throw Error('Timed out: ' + fn) }
  const buttons = (label, within = document) => [...within.querySelectorAll('button')].filter(b => b.textContent.trim() === label)
  const click = async (label, within = document) => { const b = buttons(label, within)[0]; if (!b) throw Error('Missing button ' + label); if (b.disabled) throw Error('Disabled button ' + label); b.click(); await new Promise(r => setTimeout(r, 35)) }
  const input = async (el, value) => { const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); await new Promise(r => setTimeout(r, 35)) }
  let checks = 0
  const check = (cond, msg) => { checks++; if (!cond) throw Error(msg) }

  await wait(() => document.querySelectorAll('.todo-card').length === 5)

  // Check 4 (M14): All three M14 formats display 2026-12-11 and identical D-day text in TodosDashboard & TodayTodos.
  const m14Titles = ['M14 오프셋 할일', 'M14 UTC 할일', 'M14 날짜전용 할일']
  const ddays = m14Titles.map(title => {
    const card = [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === title)
    check(card && card.textContent.includes('2026-12-11'), 'M14 card shows KST 2026-12-11: ' + title)
    return card.querySelector('.todo-dday')?.textContent
  })
  check(ddays[0] && ddays[0] === ddays[1] && ddays[1] === ddays[2], 'M14 D-day matches across all 3 formats: ' + JSON.stringify(ddays))
  for (const title of m14Titles) {
    const card = [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === title)
    await click('기한·재확인 변경', card)
    const dueInput = card.querySelector('input[type=date]')
    check(dueInput?.value === '2026-12-11', 'TodoDetails date input shows 2026-12-11 for ' + title)
    await click('취소', card)
    const agenda = [...document.querySelectorAll('.todo-agenda-row')].find(r => r.textContent.includes(title))
    check(agenda && agenda.textContent.includes('기한 2026-12-11'), 'TodayTodos shows KST 2026-12-11: ' + title)
  }

  // Check 1: Create weekly Friday recurring task linked to case-1, complete it, verify nextTask (2회차, 2026-12-18, case-1) & notice!
  const createForm = document.querySelector('.todo-create')
  await input(createForm.querySelector('.todo-create-input'), '주간 사건 점검')
  const casePicker = createForm.querySelector('input[role="combobox"][aria-label="새 할일 사건"]')
  casePicker.focus()
  await input(casePicker, '2026가단100')
  casePicker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await wait(() => casePicker.getAttribute('aria-expanded') === 'false')
  await input(createForm.querySelector('input[type=date]'), '2026-12-11')
  await input(createForm.querySelector('select[aria-label="반복 주기"]'), 'weekly')
  // Default day of 2026-12-11 is Friday (5)
  check(createForm.textContent.includes('매주 금요일'), 'Recurrence preview shows 매주 금요일')
  await click('추가', createForm)
  await wait(() => [...document.querySelectorAll('.todo-card')].some(c => c.querySelector('.todo-title')?.textContent === '주간 사건 점검'))
  const recCard = () => [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === '주간 사건 점검')
  check(recCard().textContent.includes('↻ 매주 금요일 · 1회차'), 'Created recurring card displays badge')
  await click('완료', recCard())
  await wait(() => recCard()?.textContent.includes('2회차') && document.querySelector('.todo-notice')?.textContent.includes('2026-12-18'))
  check(recCard().textContent.includes('2026-12-18') && recCard().textContent.includes('2026가단100'), 'Next occurrence immediately visible with next Friday due date and preserved caseId')

  // Check series history on 2회차
  await click('반복 이력', recCard())
  await wait(() => recCard().querySelector('.todo-series-history'))
  check(recCard().querySelectorAll('.todo-series-history li').length === 2, 'Series history lists 1회차 and 2회차')

  // Check 2a: Stop recurrence via '반복 중단' (recurrence: null)
  const stopCard = () => [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === '중단 테스트 할일')
  await click('반복 중단', stopCard())
  await wait(() => stopCard().textContent.includes('반복 중단됨'))
  check(window.calls.findLast(c => c[0] === 'update')[2].recurrence === null, 'Stop recurrence sends recurrence: null')
  await click('완료', stopCard())
  await wait(() => !stopCard())
  check(!rows.some(r => r.title === '중단 테스트 할일' && r.status === 'pending'), 'No next occurrence after recurrence: null')

  // Check 2b: Stop recurrence during completion via '이번 회차만 완료·반복 중단' (stopRecurrence: true)
  const stopCompleteCard = () => [...document.querySelectorAll('.todo-card')].find(c => c.querySelector('.todo-title')?.textContent === '완료중단 테스트 할일')
  await click('이번 회차만 완료·반복 중단', stopCompleteCard())
  await wait(() => !stopCompleteCard())
  check(window.calls.findLast(c => c[0] === 'complete')[2].stopRecurrence === true, 'Complete with stopRecurrence: true sent')
  check(!rows.some(r => r.title === '완료중단 테스트 할일' && r.status === 'pending'), 'No next occurrence when stopRecurrence: true')

  // Check 3: CaseTaskReview shows recurrence badge & hint, and shows recurringTasksNotice after case closure
  await click('사건 관리·메모')
  await wait(() => document.querySelector('dialog .todo-case-task'))
  const dialog = document.querySelector('dialog')
  check(dialog.textContent.includes('↻ 매주 금요일 · 2회차'), 'CaseTaskReview displays recurrence badge')
  check(dialog.textContent.includes('이관 외 처리 시 반복 설정은 자동 중단됩니다.'), 'CaseTaskReview displays stop hint')
  const recRow = [...dialog.querySelectorAll('.todo-case-task')].find(el => el.textContent.includes('주간 사건 점검'))
  await input(recRow.querySelector('.todo-disposition select'), 'transfer')
  check(recRow.textContent.includes('이관된 사건에서 반복 설정이 유지됩니다.'), 'CaseTaskReview updates hint when transfer is chosen')
  await input(recRow.querySelector('.todo-disposition select'), 'keep')
  for (const sel of [...dialog.querySelectorAll('.todo-disposition select')]) {
    await input(sel, 'keep')
  }
  await click('검토 내용과 상태 저장', dialog)
  await wait(() => !document.querySelector('dialog'))
  await wait(() => document.querySelector('.todo-notice')?.textContent.includes('반복 설정이 중단되었습니다.'))
  check(document.querySelector('.todo-notice').textContent.includes('열린 반복 할일 1건의 반복 설정이 중단되었습니다.'), 'recurringTasksNotice shown in notice banner')

  // Bounds check
  window.checkCardBounds = () => {
    const issues = []
    for (const card of document.querySelectorAll('.todo-card')) {
      const cr = card.getBoundingClientRect()
      if (cr.width <= 0) continue
      for (const btn of card.querySelectorAll('button')) {
        const br = btn.getBoundingClientRect()
        if (br.width <= 0) continue
        if (br.left < cr.left - 1.5 || br.right > cr.right + 1.5) {
          issues.push(btn.textContent.trim())
        }
      }
    }
    return issues
  }
  check(window.checkCardBounds().length === 0, 'No card button overflow')
  return { checks }
}
`

await build({ stdin: { contents: source, resolveDir: root, loader: 'tsx' }, bundle: true, outfile: path.join(temp, 'ui.js'), platform: 'browser', loader: { '.ttf': 'file' }, jsx: 'automatic' })
await fs.writeFile(path.join(temp, 'index.html'), '<html><head><meta charset="utf-8"><link rel="stylesheet" href="ui.css"></head><body><div id="root"></div><script src="ui.js"></script></body></html>')
await fs.writeFile(path.join(temp, 'main.cjs'), `const {app,BrowserWindow}=require('electron');const fs=require('fs');app.whenReady().then(async()=>{const w=new BrowserWindow({width:1280,height:1000,show:false,webPreferences:{contextIsolation:true,nodeIntegration:false}});try{await w.loadFile(${JSON.stringify(path.join(temp, 'index.html'))});for(let i=0;i<100;i++){if(await w.webContents.executeJavaScript('typeof window.uiCheck === "function"'))break;await new Promise(r=>setTimeout(r,20))}const result=await w.webContents.executeJavaScript('window.uiCheck()');fs.writeFileSync(${JSON.stringify(screenshot)},(await w.webContents.capturePage()).toPNG());w.setSize(500,900);await new Promise(r=>setTimeout(r,150));if(await w.webContents.executeJavaScript('document.documentElement.scrollWidth > window.innerWidth'))throw Error('Narrow viewport horizontal overflow');const narrowIssues=await w.webContents.executeJavaScript('window.checkCardBounds()');if(narrowIssues.length)throw Error('Narrow card button overflow: '+narrowIssues.join('; '));console.log('TODO_RECURRENCE_UI_RESULT '+JSON.stringify(result));app.exit(0)}catch(e){console.error(e);fs.writeFileSync(${JSON.stringify(screenshot)},(await w.webContents.capturePage()).toPNG());app.exit(1)}})`)
const electron = process.platform === 'darwin' ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : path.join(root, 'node_modules/electron/dist/electron')
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(electron, [path.join(temp, 'main.cjs'), `--user-data-dir=${path.join(temp, 'profile')}`], { env })
    let output = ''
    child.stdout.on('data', d => output += d)
    child.stderr.on('data', d => output += d)
    child.on('error', reject)
    child.on('exit', code => resolve({ code, output }))
    setTimeout(() => { child.kill(); reject(new Error('UI test timeout')) }, 30000).unref()
  })
  assert.equal(result.code, 0, result.output)
  console.log(result.output.split('\n').filter(line => line.includes('TODO_RECURRENCE_UI_RESULT')).join('\n'))
  console.log(`Screenshot: ${screenshot}`)
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
