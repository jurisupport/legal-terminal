import assert from 'node:assert/strict'
import {
  buildSessionBoardItems,
  filterSessionBoardItems,
  groupSessionBoardByCase,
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
    tabId: 't-idle',
    title: '일반 질문',
    kind: 'agent',
    provider: 'claude',
    cwd: '/tmp/general-chat',
    contextKind: 'general',
    status: 'idle',
    attention: false,
    createdAt: now - 5 * 60_000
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

const weekItems = buildSessionBoardItems(live, workLogDays, 'week', now)
// sess-1 deduplicated with live t-run; sess-old filtered out by 7-day cutoff
assert.equal(weekItems.length, 6, 'Expected 4 live + 2 non-live recent sessions in 7-day window')

const liveRun = weekItems.find((i) => i.tabId === 't-run')
assert.ok(liveRun)
assert.equal(liveRun.lane, 'running', 'Live working status wins over stale workLog done status')
assert.equal(liveRun.isLive, true)
assert.equal(liveRun.summary, '원고 주장에 대한 증거 대조 및 반박 목차 작성', 'Enriched with workLog summary')
assert.equal(liveRun.files.length, 1, 'Enriched with workLog files')
assert.equal(liveRun.costUsd, 0.42)

const liveQ = weekItems.find((i) => i.tabId === 't-q')
assert.equal(liveQ?.lane, 'attention')
assert.equal(liveQ?.statusBadge, '답변 대기')

const liveIdle = weekItems.find((i) => i.tabId === 't-idle')
assert.equal(liveIdle?.lane, 'open')
assert.equal(liveIdle?.caseLabel, '일반 질문')

const liveDone = weekItems.find((i) => i.tabId === 't-done')
assert.equal(liveDone?.lane, 'done')
assert.equal(liveDone?.statusBadge, '새 답변')

const unfinished = weekItems.find((i) => i.sessionId === 'sess-unfinished')
assert.equal(unfinished?.lane, 'attention')
assert.equal(unfinished?.isLive, false)

const monthItems = buildSessionBoardItems(live, workLogDays, 'month', now)
assert.equal(monthItems.length, 7, '30-day window includes 11-day-old session')

// Summary counts
const summary = summarizeSessionBoard(weekItems)
assert.equal(summary.liveCount, 4)
assert.equal(summary.runningCount, 1)
assert.equal(summary.attentionCount, 2)
assert.equal(summary.openCount, 1)
assert.equal(summary.doneCount, 2)

// Filters
assert.equal(filterSessionBoardItems(weekItems, { source: 'live' }).length, 4)
assert.equal(filterSessionBoardItems(weekItems, { source: 'ssh' }).length, 1)
assert.equal(filterSessionBoardItems(weekItems, { source: 'android' }).length, 1)
assert.equal(filterSessionBoardItems(weekItems, { query: '반박 목차' }).length, 1)
assert.equal(filterSessionBoardItems(weekItems, { quickFilter: 'attention' }).length, 2)

// Case grouping sorts active cases first
const groups = groupSessionBoardByCase(weekItems)
assert.equal(groups[0].caseLabel, '2026가단12345 · 손해배상')
assert.equal(groups[0].items.length, 2)
assert.equal(groups[0].runningCount, 1)
assert.equal(groups[0].attentionCount, 1)

console.log('session board model, deduplication, lanes, filters, and case grouping ok')
