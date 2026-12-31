import assert from 'node:assert/strict'
import { buildDeckBoardSnapshot } from '../src/shared/deckBridge.ts'
import {
  buildSessionBoardItems,
  filterSessionBoardItems,
  groupSessionBoardByCase,
  legacyBoardSnapshots,
  summarizeSessionBoard
} from '../src/shared/sessionBoard.ts'

const now = Date.parse('2026-12-01T14:00:00+09:00')
const hour = 3_600_000
const day = 86_400_000

const live = [
  {
    tabId: 't-run',
    sessionId: 'sess-1',
    title: '손해배상 준비서면',
    sessionTitle: '준비서면 반박 초안 작성',
    kind: 'agent',
    provider: 'claude',
    cwd: '/cases/2026가단12345',
    caseNumber: '2026가단12345',
    caseName: '손해배상',
    client: '김철수',
    opponent: '박영희',
    status: 'working',
    attention: false,
    createdAt: now - 10 * 60_000
  },
  {
    tabId: 't-q',
    sessionId: 'sess-q',
    title: '임대차 쟁점 확인',
    kind: 'agent',
    provider: 'codex',
    cwd: '/cases/2026가합9999',
    caseNumber: '2026가합9999',
    caseName: '임대차보증금',
    profileId: 'office',
    sshLabel: '사무실 맥미니',
    status: 'question',
    attention: true,
    createdAt: now - 30 * 60_000
  },
  {
    tabId: 't-done',
    sessionId: 'sess-done-live',
    title: '계약서 검토',
    kind: 'agent',
    cwd: '/cases/contract',
    folderName: '계약검토',
    status: 'done',
    attention: true,
    createdAt: now - 2 * hour
  }
]

const workLogDays = [
  {
    date: '2026-12-01',
    epoch: now - 4 * hour,
    items: [
      {
        sessionId: 'sess-1',
        cwd: '/cases/2026가단12345',
        caseNumber: '2026가단12345',
        caseName: '손해배상',
        title: '준비서면 반박 초안 작성',
        workSummary: '원고 주장에 대한 증거 대조 및 반박 목차 작성',
        count: 4,
        lastTs: now - 2 * 60_000,
        status: 'done',
        files: [{ path: '/cases/2026가단12345/준비서면.md', kind: 'write' }],
        costUsd: 0.42
      },
      {
        sessionId: 'sess-unfinished',
        cwd: '/cases/2026가단12345',
        caseNumber: '2026가단12345',
        caseName: '손해배상',
        title: '증거 목록 정리',
        firstText: '갑호증 목록 정리해줘',
        count: 2,
        lastTs: now - 3 * hour,
        status: 'unfinished',
        statusReason: '중지됨',
        files: [],
        costUsd: 0.15
      },
      {
        sessionId: 'sess-android',
        cwd: '/cases/mobile-case',
        folderName: '모바일사건',
        originDevice: 'android',
        title: '기일 메모 정리',
        count: 1,
        lastTs: now - 5 * hour,
        status: 'done',
        files: []
      }
    ]
  },
  {
    date: '2026-11-20',
    epoch: now - 11 * day,
    items: [
      {
        sessionId: 'sess-old',
        cwd: '/cases/old',
        folderName: '오래된사건',
        title: '지난달 작업',
        count: 3,
        lastTs: now - 11 * day,
        status: 'done',
        files: []
      }
    ]
  }
]

const caseDirectory = [
  { caseNumber: '2026가단12345', caseName: '손해배상', partyNames: '김철수 / 박영희' },
  { caseNumber: '2026가합9999', caseName: '임대차보증금', partyNames: '이민수 / 최임대' }
]

const weekItems = buildSessionBoardItems(live, workLogDays, 'week', now, caseDirectory)
assert.equal(weekItems.length, 5, 'Expected 3 live + 2 non-live recent sessions in 7-day window')

const liveRun = weekItems.find((i) => i.tabId === 't-run')
assert.equal(liveRun?.lane, 'running')
assert.equal(liveRun?.caseLabel, '2026가단12345 · 손해배상 · 김철수 / 박영희')
assert.equal(liveRun?.summary, '원고 주장에 대한 증거 대조 및 반박 목차 작성')

// AI finished on an open tab -> goes to 'review' (확인 필요) so lawyer sees the result!
const liveDone = weekItems.find((i) => i.tabId === 't-done')
assert.equal(liveDone?.lane, 'review', 'Finished AI reply on open tab waits in review lane until lawyer marks done')
assert.equal(liveDone?.statusBadge, '새 결과 도착')

const liveQ = weekItems.find((i) => i.tabId === 't-q')
assert.equal(liveQ?.lane, 'review')
assert.equal(liveQ?.statusBadge, '답변 대기')
assert.equal(liveQ?.caseLabel, '2026가합9999 · 임대차보증금 · 이민수 / 최임대')

const closedDone = weekItems.find((i) => i.sessionId === 'sess-android')
assert.equal(closedDone?.lane, 'done', 'Closed completed past session starts in done lane')

// Manual completion moves open finished tab into 'done'
const overrides = {
  [liveDone.overrideKey]: { state: 'done', at: now },
  [closedDone.overrideKey]: { state: 'review', at: now }
}
const afterOverride = buildSessionBoardItems(live, workLogDays, 'week', now, caseDirectory, overrides)
assert.equal(afterOverride.find((i) => i.tabId === 't-done')?.lane, 'done', 'Manual done moves card to done lane')
assert.equal(afterOverride.find((i) => i.sessionId === 'sess-android')?.lane, 'review', 'Manual reopen moves card back to review')

// After crash/restart with preserved createdAt/updatedAt, manually completed open session stays in 'done'
const afterRestart = buildSessionBoardItems(
  live.map((s) => (s.tabId === 't-done' ? { ...s, status: 'idle', attention: false, updatedAt: now - 60_000 } : s)),
  [],
  'week',
  now + 10 * 60_000,
  caseDirectory,
  overrides
)
assert.equal(
  afterRestart.find((i) => i.tabId === 't-done')?.lane,
  'done',
  'Restored open session with preserved timestamps must remain in done lane after restart'
)

// New activity after manual done automatically returns to review/running!
const woken = buildSessionBoardItems(
  live.map((s) => (s.tabId === 't-done' ? { ...s, updatedAt: now + 10_000 } : s)),
  workLogDays,
  'week',
  now + 10_000,
  caseDirectory,
  overrides
)
assert.equal(woken.find((i) => i.tabId === 't-done')?.lane, 'review', 'New activity wakes manually completed session back to review')

// Summary & filters
const summary = summarizeSessionBoard(weekItems)
assert.equal(summary.runningCount, 1)
assert.equal(summary.reviewCount, 3)
assert.equal(summary.doneCount, 1)
assert.equal(filterSessionBoardItems(weekItems, { query: '최임대' }).length, 1)
assert.equal(filterSessionBoardItems(weekItems, { quickFilter: 'review' }).length, 3)

const searchable = [
  { ...weekItems[0], provider: 'antigravity', title: '배포 Check'.normalize('NFD') },
  { ...weekItems[0], provider: 'codex', title: '다른 제목', summary: '배포 Check' },
  { ...weekItems[0], provider: undefined, title: '배포 Check' }
]
assert.deepEqual(filterSessionBoardItems(searchable, { provider: 'antigravity', titleOnly: true, query: ' 배포 CHECK ' }), [searchable[0]])
assert.deepEqual(filterSessionBoardItems(searchable, { provider: 'codex', titleOnly: true, query: '배포' }), [])
assert.deepEqual(filterSessionBoardItems(searchable, { provider: 'codex', query: '배포' }), [searchable[1]])
assert.deepEqual(filterSessionBoardItems(searchable, { provider: 'other' }), [searchable[2]])
assert.deepEqual(filterSessionBoardItems(searchable, { provider: '', query: '   ' }), searchable)

const groups = groupSessionBoardByCase(weekItems)
assert.equal(groups[0].caseLabel, '2026가단12345 · 손해배상 · 김철수 / 박영희')
assert.equal(groups[0].runningCount, 1)
assert.equal(groups[0].reviewCount, 1)

console.log('3-lane session board model, manual completion, auto-wakeup, party enrichment, and grouping ok')

// A long review queue must remain actionable after closing the board.
{
  const logs = Array.from({ length: 52 }, (_, i) => ({
    sessionId: 'log-' + i, cwd: '/work', lastTs: now - i, title: '작업 ' + i, status: 'unfinished'
  }))
  const finished = logs.map(row => ({ ...row, status: 'done', sessionId: 'done-' + row.sessionId }))
  const items = buildSessionBoardItems(live, [{ items: [...logs, ...finished] }], 'week', now)
  const summary = summarizeSessionBoard(items)
  for (const open of [true, false]) {
    const snapshot = buildDeckBoardSnapshot(items, summary, open, 'kanban', 'all', true)
    const reviews = snapshot.items.filter(item => item.lane === 'review')
    assert.equal(reviews.length, summary.reviewCount)
    assert.deepEqual(reviews.map(c => c.key), items.filter(c => c.lane === 'review').map(c => c.key))
    assert.equal(snapshot.items.filter(item => item.lane === 'running').length, summary.runningCount)
    assert.equal(snapshot.items.filter(item => item.lane === 'done').length, summary.doneCount)
    assert.ok(summary.doneCount >= 52)
    assert.equal(snapshot.includesWorkLog, true)
  }
}

// One result open in two tabs plus four unrelated idle remote tabs.
{
  const result = { ...live[2], updatedAt: now, status: 'done', attention: true }
  const copy = { ...result, tabId: 'copy', attention: false }
  const idle = Array.from({ length: 4 }, (_, n) => ({
    ...result, tabId: 'other-' + n, sessionId: 'old-' + n, status: 'idle',
    remoteLive: true, attention: false, updatedAt: now - 12 * day, syncedAt: now
  }))
  for (const pair of [[result, copy], [copy, result]]) {
    const sessions = [...pair, ...idle]
    assert.equal(legacyBoardSnapshots(sessions, {}).length, 1)
    const cards = buildSessionBoardItems(sessions, [], 'week', now)
    assert.equal(cards.length, 1)
    assert.equal(cards[0].tabId, result.tabId)
    assert.equal(cards[0].statusBadge, '새 결과 도착')
    for (const open of [true, false]) {
      const board = buildDeckBoardSnapshot(cards, summarizeSessionBoard(cards), open, 'kanban', 'all', true)
      assert.deepEqual(board.counts, { running: 0, review: 1, done: 0, total: 1 })
    }
    const overrides = { [cards[0].overrideKey]: { state: 'done', at: now } }
    const restored = { ...copy, status: 'idle', updatedAt: now + day }
    const completed = buildSessionBoardItems([...sessions, restored], [], 'week', now + day, [], overrides)
    assert.deepEqual(completed.map(c => c.lane), ['done'])
    const working = { ...copy, status: 'working', updatedAt: now - 100 }
    assert.deepEqual(buildSessionBoardItems([...sessions, working], []).map(c => c.lane), ['running'])
  }
  const plain = { ...idle[0], remoteLive: false }
  assert.equal(buildSessionBoardItems([plain], []).length, 0)
  assert.equal(buildSessionBoardItems([{ ...plain, attention: true }], [])[0].lane, 'review')
  const reopened = { ['sid:' + plain.sessionId]: { state: 'review', at: now } }
  assert.equal(buildSessionBoardItems([plain], [], 'week', now, [], reopened)[0].statusBadge, '다시 확인')
  for (const status of ['pending', 'unfinished', 'running']) {
    const log = { sessionId: plain.sessionId, status, lastTs: now - 100, cwd: plain.cwd }
    const cards = buildSessionBoardItems([plain], [{ items: [log] }], 'week', now)
    assert.deepEqual(cards.map(c => c.lane), [status === 'running' ? 'running' : 'review'])
  }
  assert.equal(buildSessionBoardItems([result, { ...copy, profileId: 'other-host' }], []).length, 2)
  assert.equal(buildSessionBoardItems([result, copy].map(t => ({ ...t, sessionId: undefined })), []).length, 2)
}
console.log('Board, workspace and deck duplicate/idle regression checks passed')
