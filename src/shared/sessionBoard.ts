import type { WorkLogDay, WorkLogFile, WorkLogItem, WorkLogStatus } from '../main/workLogData'

export type SessionBoardLane = 'running' | 'attention' | 'open' | 'done'
export type SessionBoardView = 'kanban' | 'cases' | 'timeline'
export type SessionBoardPeriod = 'today' | 'week' | 'month'
export type SessionBoardSourceFilter = 'all' | 'live' | 'local' | 'ssh' | 'android'
export type SessionBoardQuickFilter = 'all' | 'live' | 'running' | 'attention' | 'done'

export interface LiveSessionSnapshot {
  tabId: string
  sessionId?: string
  title: string
  sessionTitle?: string
  kind: 'agent' | 'terminal'
  provider?: string
  cwd: string
  caseNumber?: string
  caseName?: string
  folderName?: string
  profileId?: string
  sshLabel?: string
  originDevice?: 'android' | 'desktop'
  contextKind?: string
  status: 'idle' | 'working' | 'done' | 'doneWithoutReply' | 'question' | 'error'
  attention: boolean
  createdAt?: number
}

export interface SessionBoardItem {
  key: string
  lane: SessionBoardLane
  isLive: boolean
  tabId?: string
  sessionId?: string
  title: string
  summary?: string
  firstText?: string
  caseKey: string
  caseLabel: string
  cwd?: string
  profileId?: string
  sshLabel?: string
  originDevice?: 'android' | 'desktop'
  provider?: string
  isGeneralChat: boolean
  liveStatus?: LiveSessionSnapshot['status']
  workLogStatus?: WorkLogStatus
  statusBadge: string
  statusTone: 'running' | 'attention' | 'error' | 'open' | 'done'
  statusReason?: string
  attention: boolean
  lastTs: number
  firstTs?: number
  count: number
  files: WorkLogFile[]
  costUsd?: number
  workLogItem?: WorkLogItem
}

export interface SessionBoardCaseGroup {
  caseKey: string
  caseLabel: string
  items: SessionBoardItem[]
  runningCount: number
  attentionCount: number
  liveCount: number
  lastTs: number
}

export interface SessionBoardSummary {
  total: number
  liveCount: number
  runningCount: number
  attentionCount: number
  openCount: number
  doneCount: number
  totalCostUsd: number
}

function pathLeaf(input?: string): string {
  if (!input) return ''
  const clean = input.replace(/[\\/]+$/, '')
  return clean.split(/[\\/]/).filter(Boolean).pop() || clean
}

function normalizePath(input?: string): string {
  return (input ?? '').replace(/[\\/]+$/, '').toLowerCase()
}

export function periodCutoffMs(period: SessionBoardPeriod, now = Date.now()): number {
  const d = new Date(now)
  const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  if (period === 'today') return startOfToday
  if (period === 'week') return startOfToday - 6 * 86_400_000
  return startOfToday - 29 * 86_400_000
}

function buildCaseIdentity(input: {
  caseNumber?: string
  caseName?: string
  folderName?: string
  cwd?: string
  isGeneralChat?: boolean
}): { caseKey: string; caseLabel: string } {
  const named = [input.caseNumber, input.caseName].filter(Boolean).join(' · ').trim()
  if (named) return { caseKey: `case:${named}`, caseLabel: named }
  if (input.isGeneralChat) return { caseKey: 'general', caseLabel: '일반 질문' }
  const folder = input.folderName?.trim() || pathLeaf(input.cwd)
  if (folder) return { caseKey: `folder:${folder}`, caseLabel: folder }
  return { caseKey: 'unassigned', caseLabel: '기타 세션' }
}

function liveLaneAndBadge(live: LiveSessionSnapshot): {
  lane: SessionBoardLane
  badge: string
  tone: SessionBoardItem['statusTone']
} {
  if (live.status === 'working') return { lane: 'running', badge: '작업 중', tone: 'running' }
  if (live.status === 'question') return { lane: 'attention', badge: '답변 대기', tone: 'attention' }
  if (live.status === 'error') return { lane: 'attention', badge: '오류 확인', tone: 'error' }
  if (live.status === 'done' || live.status === 'doneWithoutReply') {
    return {
      lane: 'done',
      badge: live.attention ? '새 답변' : '완료',
      tone: 'done'
    }
  }
  return { lane: 'open', badge: '열려 있음', tone: 'open' }
}

function workLogLaneAndBadge(item: WorkLogItem): {
  lane: SessionBoardLane
  badge: string
  tone: SessionBoardItem['statusTone']
} {
  switch (item.status) {
    case 'running':
      return { lane: 'running', badge: '진행 중', tone: 'running' }
    case 'unfinished':
      return { lane: 'attention', badge: '하다 만 일', tone: 'attention' }
    case 'pending':
      return { lane: 'attention', badge: '확인 대기', tone: 'attention' }
    case 'continued':
      return { lane: 'done', badge: '이어서 진행', tone: 'done' }
    default:
      return { lane: 'done', badge: '완료', tone: 'done' }
  }
}

function mergeWorkLogDays(days: WorkLogDay[], cutoffMs: number): WorkLogItem[] {
  const bySession = new Map<string, WorkLogItem>()
  for (const day of days) {
    for (const item of day.items) {
      if (item.lastTs < cutoffMs && item.status !== 'running') continue
      const key = `${item.profileId ?? 'local'}:${item.sessionId}`
      const existing = bySession.get(key)
      if (!existing) {
        bySession.set(key, {
          ...item,
          files: item.files ? [...item.files] : []
        })
        continue
      }
      const newer = item.lastTs >= existing.lastTs ? item : existing
      const older = item.lastTs >= existing.lastTs ? existing : item
      const fileMap = new Map<string, WorkLogFile>()
      for (const f of [...(older.files ?? []), ...(newer.files ?? [])]) {
        fileMap.set(f.path, f)
      }
      bySession.set(key, {
        ...older,
        ...newer,
        firstTs:
          older.firstTs && newer.firstTs
            ? Math.min(older.firstTs, newer.firstTs)
            : older.firstTs ?? newer.firstTs,
        firstText: older.firstText || newer.firstText,
        workSummary: newer.workSummary || older.workSummary,
        count: (older.count || 0) + (newer.count || 0),
        costUsd:
          older.costUsd !== undefined || newer.costUsd !== undefined
            ? (older.costUsd ?? 0) + (newer.costUsd ?? 0)
            : undefined,
        files: [...fileMap.values()]
      })
    }
  }
  return [...bySession.values()]
}

export function buildSessionBoardItems(
  liveSessions: LiveSessionSnapshot[],
  workLogDays: WorkLogDay[],
  period: SessionBoardPeriod = 'week',
  now = Date.now()
): SessionBoardItem[] {
  const cutoff = periodCutoffMs(period, now)
  const mergedLogs = mergeWorkLogDays(workLogDays, cutoff)
  const logsByKey = new Map<string, WorkLogItem>()
  const logsById = new Map<string, WorkLogItem>()
  for (const log of mergedLogs) {
    logsByKey.set(`${log.profileId ?? 'local'}:${log.sessionId}`, log)
    if (!logsById.has(log.sessionId)) logsById.set(log.sessionId, log)
  }

  const matchedLogKeys = new Set<string>()
  const items: SessionBoardItem[] = []

  for (const live of liveSessions) {
    let matchedLog: WorkLogItem | undefined
    if (live.sessionId) {
      const exactKey = `${live.profileId ?? 'local'}:${live.sessionId}`
      matchedLog = logsByKey.get(exactKey) ?? logsById.get(live.sessionId)
      if (matchedLog) {
        matchedLogKeys.add(`${matchedLog.profileId ?? 'local'}:${matchedLog.sessionId}`)
      }
    }

    const isGeneralChat = live.contextKind === 'global' || live.contextKind === 'general'
    const caseId = buildCaseIdentity({
      caseNumber: live.caseNumber || matchedLog?.caseNumber,
      caseName: live.caseName || matchedLog?.caseName,
      folderName: live.folderName || matchedLog?.folderName,
      cwd: live.cwd || matchedLog?.cwd,
      isGeneralChat
    })
    const { lane, badge, tone } = liveLaneAndBadge(live)
    const displayTitle =
      live.sessionTitle?.trim() ||
      matchedLog?.title?.trim() ||
      live.title?.trim() ||
      caseId.caseLabel

    items.push({
      key: `live:${live.tabId}`,
      lane,
      isLive: true,
      tabId: live.tabId,
      sessionId: live.sessionId || matchedLog?.sessionId,
      title: displayTitle,
      summary: matchedLog?.workSummary,
      firstText: matchedLog?.firstText,
      caseKey: caseId.caseKey,
      caseLabel: caseId.caseLabel,
      cwd: live.cwd || matchedLog?.cwd,
      profileId: live.profileId || matchedLog?.profileId,
      sshLabel: live.sshLabel || matchedLog?.sshLabel,
      originDevice: live.originDevice || matchedLog?.originDevice,
      provider: live.provider,
      isGeneralChat,
      liveStatus: live.status,
      workLogStatus: matchedLog?.status,
      statusBadge: badge,
      statusTone: tone,
      statusReason: matchedLog?.statusReason,
      attention: live.attention || live.status === 'question' || live.status === 'error',
      lastTs: Math.max(live.createdAt ?? 0, matchedLog?.lastTs ?? 0) || now,
      firstTs: matchedLog?.firstTs ?? live.createdAt,
      count: matchedLog?.count ?? 0,
      files: matchedLog?.files ?? [],
      costUsd: matchedLog?.costUsd,
      workLogItem: matchedLog
    })
  }

  for (const log of mergedLogs) {
    const logKey = `${log.profileId ?? 'local'}:${log.sessionId}`
    if (matchedLogKeys.has(logKey)) continue
    const isGeneralChat =
      !log.caseNumber &&
      !log.caseName &&
      normalizePath(log.cwd).endsWith('/general-chat')
    const caseId = buildCaseIdentity({
      caseNumber: log.caseNumber,
      caseName: log.caseName,
      folderName: log.folderName,
      cwd: log.cwd,
      isGeneralChat
    })
    const { lane, badge, tone } = workLogLaneAndBadge(log)
    items.push({
      key: `log:${logKey}`,
      lane,
      isLive: false,
      sessionId: log.sessionId,
      title: log.title?.trim() || log.firstText?.trim() || caseId.caseLabel,
      summary: log.workSummary,
      firstText: log.firstText,
      caseKey: caseId.caseKey,
      caseLabel: caseId.caseLabel,
      cwd: log.cwd,
      profileId: log.profileId,
      sshLabel: log.sshLabel,
      originDevice: log.originDevice,
      isGeneralChat,
      workLogStatus: log.status,
      statusBadge: badge,
      statusTone: tone,
      statusReason: log.statusReason,
      attention: lane === 'attention',
      lastTs: log.lastTs,
      firstTs: log.firstTs,
      count: log.count,
      files: log.files ?? [],
      costUsd: log.costUsd,
      workLogItem: log
    })
  }

  return items.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1
    if (a.attention !== b.attention) return a.attention ? -1 : 1
    return b.lastTs - a.lastTs || a.title.localeCompare(b.title, 'ko')
  })
}

export function filterSessionBoardItems(
  items: SessionBoardItem[],
  opts: {
    query?: string
    source?: SessionBoardSourceFilter
    caseKey?: string
    quickFilter?: SessionBoardQuickFilter
  }
): SessionBoardItem[] {
  const q = (opts.query ?? '').trim().toLocaleLowerCase()
  return items.filter((item) => {
    if (opts.source === 'live' && !item.isLive) return false
    if (opts.source === 'local' && (item.profileId || item.originDevice === 'android')) return false
    if (opts.source === 'ssh' && !item.profileId) return false
    if (opts.source === 'android' && item.originDevice !== 'android') return false
    if (opts.caseKey && item.caseKey !== opts.caseKey) return false
    if (opts.quickFilter === 'live' && !item.isLive) return false
    if (opts.quickFilter === 'running' && item.lane !== 'running') return false
    if (opts.quickFilter === 'attention' && item.lane !== 'attention') return false
    if (opts.quickFilter === 'done' && item.lane !== 'done') return false
    if (q) {
      const hay = [
        item.title,
        item.caseLabel,
        item.summary,
        item.firstText,
        item.cwd,
        item.sshLabel,
        item.statusBadge,
        item.statusReason,
        ...item.files.map((f) => f.path)
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export function groupSessionBoardByCase(items: SessionBoardItem[]): SessionBoardCaseGroup[] {
  const map = new Map<string, SessionBoardCaseGroup>()
  for (const item of items) {
    let group = map.get(item.caseKey)
    if (!group) {
      group = {
        caseKey: item.caseKey,
        caseLabel: item.caseLabel,
        items: [],
        runningCount: 0,
        attentionCount: 0,
        liveCount: 0,
        lastTs: 0
      }
      map.set(item.caseKey, group)
    }
    group.items.push(item)
    if (item.lane === 'running') group.runningCount += 1
    if (item.lane === 'attention') group.attentionCount += 1
    if (item.isLive) group.liveCount += 1
    if (item.lastTs > group.lastTs) group.lastTs = item.lastTs
  }
  return [...map.values()].sort((a, b) => {
    const aActive = a.runningCount + a.attentionCount
    const bActive = b.runningCount + b.attentionCount
    if ((aActive > 0) !== (bActive > 0)) return aActive > 0 ? -1 : 1
    if ((a.liveCount > 0) !== (b.liveCount > 0)) return a.liveCount > 0 ? -1 : 1
    return b.lastTs - a.lastTs || a.caseLabel.localeCompare(b.caseLabel, 'ko')
  })
}

export function summarizeSessionBoard(items: SessionBoardItem[]): SessionBoardSummary {
  let liveCount = 0
  let runningCount = 0
  let attentionCount = 0
  let openCount = 0
  let doneCount = 0
  let totalCostUsd = 0
  for (const item of items) {
    if (item.isLive) liveCount += 1
    if (item.lane === 'running') runningCount += 1
    else if (item.lane === 'attention') attentionCount += 1
    else if (item.lane === 'open') openCount += 1
    else if (item.lane === 'done') doneCount += 1
    if (item.costUsd) totalCostUsd += item.costUsd
  }
  return {
    total: items.length,
    liveCount,
    runningCount,
    attentionCount,
    openCount,
    doneCount,
    totalCostUsd
  }
}
