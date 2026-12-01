import assert from 'node:assert/strict'
import {
  CASE_ORDER_KEY,
  CASE_SORT_KEY,
  CLOSED_CASE_ORDER_KEY,
  SESSION_VISITS_KEY,
  SIDEBAR_ACTIVITY_KEY,
  TASK_ORDER_KEY,
  TASK_SORT_KEY,
  mergeSidebarActivity,
  moveCaseTab,
  orderCaseTabs,
  readCaseOrder,
  readClosedCaseOrder,
  readSessionVisits,
  readSidebarActivity,
  readSidebarSortMode,
  readTaskOrders,
  recentSidebarTasks,
  recordSessionVisit,
  removeSessionVisit,
  reorderSidebarTasks,
  sidebarTaskKey,
  sortSidebarCases,
  sortSidebarTasks,
  writeClosedCaseOrder,
  writeSidebarActivity,
  writeSidebarSortMode,
  writeTaskOrders
} from '../src/renderer/src/sidebarNavigation.ts'
import { lastPromptAtFromTranscript } from '../src/main/workLogData.ts'

const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value))
}
const tabs = [{ id: 'a', updatedAt: 1 }, { id: 'b', updatedAt: 2 }, { id: 'c', updatedAt: 3 }]
const order = moveCaseTab(tabs.map((tab) => tab.id), 'c', 'a')
assert.deepEqual(order, ['c', 'a', 'b'])
assert.deepEqual(moveCaseTab(order, 'c', 'b'), ['a', 'b', 'c'])
assert.deepEqual(moveCaseTab(order, 'missing', 'b'), order)
assert.deepEqual(moveCaseTab(order, 'a', 'a'), order)
assert.deepEqual(orderCaseTabs([...tabs].reverse().map((tab) => ({ ...tab, updatedAt: Date.now() })), order).map((tab) => tab.id), order,
  'clicks and background updates cannot change saved order')
assert.deepEqual(orderCaseTabs([...tabs, { id: 'new' }], order).map((tab) => tab.id), [...order, 'new'])
storage.set(CASE_ORDER_KEY, JSON.stringify(order))
assert.deepEqual(readCaseOrder(), order, 'saved order survives a fresh read')
assert.deepEqual(orderCaseTabs([tabs[0], tabs[1]], readCaseOrder()).map((tab) => tab.id), ['a', 'b'], 'closed tabs do not disrupt survivors')

const task = (id, extra = {}) => ({ id, title: id, mtime: 1, sessionId: `session-${id}`, ...extra })
const item = (id, tasks) => ({ id, historyKey: id, title: id, subtitle: '', open: true, noticeCount: 0, active: false, updatedAt: 1, tasks })
const local = item('local', [task('a'), task('b')])
const remote = item('remote', [task('a')])
let visits = recordSessionVisit([], 'local', task('b'), 10)
visits = recordSessionVisit(visits, 'remote', task('a'), 20)
const rowKeys = (cases, history) => recentSidebarTasks(cases, history).map(({ item, task }) => `${item.id}:${task.id}`)
assert.deepEqual(rowKeys([local, remote], visits), ['remote:a', 'local:b', 'local:a'], 'same session ID in different workspaces stays separate')
visits = recordSessionVisit(visits, 'local', task('b'), 30)
assert.deepEqual(rowKeys([local, remote], visits), ['local:b', 'remote:a', 'local:a'], 'only viewing a session promotes it')
assert.equal(visits.length, 2, 'repeated visits are deduplicated')
assert.deepEqual(rowKeys([{ ...local, tasks: [task('a', { mtime: Date.now(), status: '작업 중' }), task('b')] }, remote], visits),
  ['local:b', 'remote:a', 'local:a'], 'background status and transcript timestamps never promote a session')
assert.deepEqual(rowKeys([{ ...local, tasks: [] }, remote], visits), ['local:b', 'remote:a'], 'viewed saved sessions remain available after closing tabs')
const restored = { ...local, tasks: [task('restored', { sessionId: 'session-b', title: '새 제목' })] }
assert.equal(recentSidebarTasks([restored], visits).length, 1, 'restoring under a new tab ID does not duplicate a saved session')
assert.equal(recentSidebarTasks([restored], visits)[0].task.title, '새 제목')
visits = recordSessionVisit(visits, 'local', restored.tasks[0], 40)
assert.equal(visits.length, 2)
const pending = recordSessionVisit([], 'local', task('pending', { sessionId: undefined }), 10)
assert.equal(recordSessionVisit(pending, 'local', task('pending'), 10).length, 1, 'late session IDs replace pending entries')
assert.equal(recentSidebarTasks([item('local', [])], pending).length, 0, 'closed tabs without resumable sessions are not dead links')
storage.set(SESSION_VISITS_KEY, JSON.stringify(visits))
assert.deepEqual(rowKeys([restored, remote], readSessionVisits()), rowKeys([restored, remote], visits))
assert.deepEqual(recentSidebarTasks([item('changed-host', [])], visits), [], 'SSH host changes cannot expose stale session links')

const dismissed = removeSessionVisit(visits, local, task('a'))
assert.deepEqual(rowKeys([local, remote], dismissed), ['local:b', 'remote:a'], 'dismissal covers unvisited open tabs in just the selected workspace')
storage.set(SESSION_VISITS_KEY, JSON.stringify(dismissed))
const reloaded = readSessionVisits()
assert.deepEqual(rowKeys([local, remote], recordSessionVisit(reloaded, 'local', task('a', { title: 'renamed' }), 50, false)),
  ['local:b', 'remote:a'], 'restoring the active tab or updating its title keeps the dismissal')
assert.deepEqual(rowKeys([local, remote], recordSessionVisit(reloaded, 'local', task('a'), 60)),
  ['local:a', 'local:b', 'remote:a'], 'visiting again returns the session to the top')
const closed = item('local', [])
assert.deepEqual(rowKeys([closed, remote], removeSessionVisit(visits, closed, task('b'))), ['remote:a'],
  'removing a closed session resolves its saved session ID')

for (const malformed of ['{', '{}', 'null', '[null, 12, {}]']) {
  storage.set(CASE_ORDER_KEY, malformed)
  storage.set(CLOSED_CASE_ORDER_KEY, malformed)
  storage.set(SESSION_VISITS_KEY, malformed)
  storage.set(TASK_ORDER_KEY, malformed)
  storage.set(SIDEBAR_ACTIVITY_KEY, malformed)
  storage.set(CASE_SORT_KEY, malformed)
  storage.set(TASK_SORT_KEY, malformed)
  assert.deepEqual(readCaseOrder(), [])
  assert.deepEqual(readClosedCaseOrder(), [])
  assert.deepEqual(readSessionVisits(), [])
  assert.deepEqual(readTaskOrders(), {})
  assert.deepEqual(readSidebarActivity(), { cases: {}, tasks: {} })
  assert.equal(readSidebarSortMode(CASE_SORT_KEY, 'custom'), 'custom')
  assert.equal(readSidebarSortMode(TASK_SORT_KEY, 'updated'), 'updated')
}

// Sort modes: updated, prompt, custom for both cases and conversations
writeSidebarSortMode(CASE_SORT_KEY, 'prompt')
writeSidebarSortMode(TASK_SORT_KEY, 'custom')
assert.equal(readSidebarSortMode(CASE_SORT_KEY, 'custom'), 'prompt')
assert.equal(readSidebarSortMode(TASK_SORT_KEY, 'updated'), 'custom')

const sortCases = [
  { ...item('open-a', []), open: true, openOrder: 0, updatedAt: 300, lastPromptAt: 100 },
  { ...item('open-b', []), open: true, openOrder: 1, updatedAt: 200, lastPromptAt: 250 },
  { ...item('open-c', []), open: true, openOrder: 2, updatedAt: 100, lastPromptAt: 0 },
  { ...item('closed-a', []), open: false, updatedAt: 900, lastPromptAt: 50 },
  { ...item('closed-b', []), open: false, updatedAt: 800, lastPromptAt: 400 }
]
assert.deepEqual(sortSidebarCases(sortCases, 'custom').map((c) => c.id),
  ['open-a', 'open-b', 'open-c', 'closed-a', 'closed-b'], 'custom keeps open order and closed fallback')
assert.deepEqual(sortSidebarCases(sortCases, 'updated').map((c) => c.id),
  ['open-a', 'open-b', 'open-c', 'closed-a', 'closed-b'], 'updated sorts within open and closed by updatedAt')
assert.deepEqual(sortSidebarCases(sortCases, 'prompt').map((c) => c.id),
  ['open-b', 'open-a', 'open-c', 'closed-b', 'closed-a'], 'prompt sorts within open and closed by lastPromptAt')
writeClosedCaseOrder(['closed-b', 'closed-a'])
assert.deepEqual(sortSidebarCases(sortCases, 'custom', readClosedCaseOrder()).map((c) => c.id),
  ['open-a', 'open-b', 'open-c', 'closed-b', 'closed-a'], 'custom honors saved closed case order')

const tasksToSort = [
  task('t1', { sessionId: 's1', mtime: 500, updatedAt: 500, lastPromptAt: 100 }),
  task('t2', { sessionId: 's2', mtime: 300, updatedAt: 300, lastPromptAt: 400 }),
  task('t3', { sessionId: undefined, mtime: 200, updatedAt: 200, lastPromptAt: 0 })
]
assert.deepEqual(sortSidebarTasks(tasksToSort, 'updated').map((t) => t.id), ['t1', 't2', 't3'])
assert.deepEqual(sortSidebarTasks(tasksToSort, 'prompt').map((t) => t.id), ['t2', 't1', 't3'])
const seededTaskOrder = reorderSidebarTasks([], ['session:s2', 'session:s1', 't3'], 't3', 'session:s2', true)
assert.deepEqual(seededTaskOrder, ['t3', 'session:s2', 'session:s1'])
writeTaskOrders({ local: seededTaskOrder })
assert.deepEqual(readTaskOrders(), { local: seededTaskOrder })
assert.deepEqual(sortSidebarTasks(tasksToSort, 'custom', readTaskOrders().local).map((t) => t.id), ['t3', 't2', 't1'])
assert.equal(sidebarTaskKey(task('reopened', { sessionId: 's2' })), 'session:s2', 'session keys survive open/closed transitions')

let activity = readSidebarActivity()
activity = mergeSidebarActivity(activity, { cases: { c1: { updatedAt: 100, lastPromptAt: 80 } }, tasks: { 'session:s1': { updatedAt: 100 } } })
activity = mergeSidebarActivity(activity, { cases: { c1: { updatedAt: 50, lastPromptAt: 90 } } })
writeSidebarActivity(activity)
assert.deepEqual(readSidebarActivity().cases.c1, { updatedAt: 100, lastPromptAt: 90 }, 'activity timestamps merge monotonically')

const transcript = [
  JSON.stringify({ type: 'user', timestamp: '2026-12-01T01:00:00.000Z', message: { role: 'user', content: '첫 질문입니다' } }),
  JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T01:05:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '답변' }] } }),
  JSON.stringify({ type: 'user', isSidechain: true, timestamp: '2026-12-01T02:00:00.000Z', message: { role: 'user', content: '서브에이전트' } }),
  JSON.stringify({ type: 'user', timestamp: '2026-12-01T02:30:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
  JSON.stringify({ type: 'user', timestamp: '2026-12-01T02:40:00.000Z', message: { role: 'user', content: '/usage' } }),
  JSON.stringify({ type: 'user', timestamp: '2026-12-01T01:30:00.000Z', message: { role: 'user', content: '두 번째 질문' } }),
  JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T03:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '최종 답변' }] } })
].join('\n')
assert.equal(lastPromptAtFromTranscript(transcript), Date.parse('2026-12-01T01:30:00.000Z'),
  'lastPromptAtFromTranscript extracts latest real user prompt and ignores assistant, sidechain, tool_result, and noise')

globalThis.localStorage.getItem = () => { throw Error('Storage unavailable') }
assert.deepEqual(readCaseOrder(), [])
assert.deepEqual(readClosedCaseOrder(), [])
assert.deepEqual(readSessionVisits(), [])
assert.deepEqual(readTaskOrders(), {})
assert.deepEqual(readSidebarActivity(), { cases: {}, tasks: {} })
assert.equal(readSidebarSortMode(CASE_SORT_KEY, 'custom'), 'custom')
console.log('sidebar navigation: fixed/reordered tabs, sort modes (updated/prompt/custom), task ordering, transcript prompt extraction, persisted visits, scope isolation and background stability OK')
