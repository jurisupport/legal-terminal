import type { WorkLogDay, WorkLogFile, WorkLogItem, WorkLogStatus } from '../main/workLogData'

export type SessionBoardLane = 'running' | 'review' | 'done'
export type SessionBoardView = 'kanban' | 'cases' | 'timeline'
export type SessionBoardPeriod = 'today' | 'week' | 'month'
export type SessionBoardSourceFilter = 'all' | 'live' | 'local' | 'ssh' | 'android'
export type SessionBoardQuickFilter = 'all' | 'running' | 'review' | 'done'

/**
 * 사용자가 보드에서 수동으로 지정한 상태(로컬 영속화).
 * at은 사용자가 '완료' 또는 '다시 확인'으로 지정한 시각(ms). 이후 새 활동이 생기면 자동으로 복귀.
 */
export interface SessionBoardOverride {
  state: 'done' | 'review'
  at: number
}

export type SessionBoardOverrides = Record<string, SessionBoardOverride>

export interface SessionBoardTarget {
  overrideKey: string
  sessionId?: string
  tabId?: string
  lastTs?: number
}

// 덱에서 보드 창을 닫은 채 완료해도 앱에서 직접 누른 것과 같은 키를 저장한다.
export function setSessionBoardOverride(
  current: SessionBoardOverrides,
  target: SessionBoardTarget,
  state: SessionBoardOverride['state'],
  now = Date.now()
): SessionBoardOverrides {
  const at = Math.max(now, typeof target.lastTs === 'number' && Number.isFinite(target.lastTs) ? target.lastTs : 0)
  const entry = { state, at }
  const patch: SessionBoardOverrides = { [target.overrideKey]: entry }
  if (target.sessionId) patch[`sid:${target.sessionId}`] = entry
  if (target.tabId) patch[`tab:${target.tabId}`] = entry
  return mergeSessionBoardOverrides(current, patch)
}

export interface DeviceLiveSnapshotsBucket {
  updatedAt: number
  snapshots: LiveSessionSnapshot[]
}

export interface SharedBoardState {
  version: 1
  updatedAt: number
  overrides: SessionBoardOverrides
  liveSnapshots?: LiveSessionSnapshot[]
  liveSnapshotsByDevice?: Record<string, DeviceLiveSnapshotsBucket>
  remoteLiveSnapshots?: LiveSessionSnapshot[]
}

function extractSessionIdFromOverrideKey(key: string): string | undefined {
  if (key.startsWith('sid:')) return key.slice(4) || undefined
  if (key.startsWith('session:')) {
    const lastColon = key.lastIndexOf(':')
    if (lastColon > 'session:'.length) return key.slice(lastColon + 1) || undefined
  }
  return undefined
}

// Up to three aliases per completion. 600 keys could evict results within a few days.
export const MAX_BOARD_OVERRIDE_KEYS = 12000

export function mergeSessionBoardOverrides(
  a?: SessionBoardOverrides | null,
  b?: SessionBoardOverrides | null
): SessionBoardOverrides {
  const merged: SessionBoardOverrides = {}
  const record = (k: string, v: SessionBoardOverride): void => {
    const existing = merged[k]
    if (!existing || v.at >= existing.at) merged[k] = { state: v.state, at: v.at }
  }
  for (const source of [a, b]) {
    if (!source || typeof source !== 'object') continue
    for (const [k, v] of Object.entries(source)) {
      if (!k || !v || typeof v !== 'object') continue
      if ((v.state !== 'done' && v.state !== 'review') || typeof v.at !== 'number' || !Number.isFinite(v.at)) continue
      record(k, v)
      const sid = extractSessionIdFromOverrideKey(k)
      if (sid) record(`sid:${sid}`, v)
    }
  }
  return Object.fromEntries(
    Object.entries(merged)
      .sort((x, y) => y[1].at - x[1].at)
      .slice(0, MAX_BOARD_OVERRIDE_KEYS)
  )
}

function resolveOverride(
  overrides: SessionBoardOverrides,
  keys: (string | undefined)[]
): SessionBoardOverride | undefined {
  let best: SessionBoardOverride | undefined
  for (const key of keys) {
    if (!key) continue
    const candidate = overrides[key]
    if (candidate && (!best || candidate.at > best.at)) best = candidate
  }
  return best
}

export interface SessionBoardCaseRef {
  caseNumber?: string | null
  caseName?: string | null
  partyNames?: string
}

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
  client?: string
  opponent?: string
  partyNames?: string
  folderName?: string
  profileId?: string
  sshLabel?: string
  originDevice?: 'android' | 'desktop'
  contextKind?: string
  status: 'idle' | 'working' | 'done' | 'doneWithoutReply' | 'question' | 'error'
  attention: boolean
  createdAt?: number
  updatedAt?: number
  /** True when this live snapshot was synced from another device via SSH/shared file. */
  remoteLive?: boolean
  deviceId?: string
  syncedAt?: number
}

export interface SessionBoardItem {
  key: string
  overrideKey: string
  lane: SessionBoardLane
  isLive: boolean
  isRemoteLive?: boolean
  tabId?: string
  sessionId?: string
  title: string
  summary?: string
  firstText?: string
  caseKey: string
  caseLabel: string
  partyNames?: string
  cwd?: string
  profileId?: string
  sshLabel?: string
  originDevice?: 'android' | 'desktop'
  provider?: string
  isGeneralChat: boolean
  liveStatus?: LiveSessionSnapshot['status']
  workLogStatus?: WorkLogStatus
  statusBadge: string
  statusTone: 'running' | 'review' | 'attention' | 'error' | 'done'
  statusReason?: string
  attention: boolean
  manuallyCompleted: boolean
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
  reviewCount: number
  doneCount: number
  lastTs: number
}

export interface SessionBoardSummary {
  total: number
  runningCount: number
  reviewCount: number
  doneCount: number
  liveCount: number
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

function normalizeCaseNumber(input?: string | null): string {
  return (input ?? '').replace(/\s+/g, '').toLowerCase()
}

export function formatPartyLabel(input: {
  partyNames?: string
  client?: string
  opponent?: string
}): string {
  const direct = input.partyNames?.trim()
  if (direct) return direct
  return [input.client?.trim(), input.opponent?.trim()].filter(Boolean).join(' / ')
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
  partyNames?: string
  folderName?: string
  cwd?: string
  isGeneralChat?: boolean
}): { caseKey: string; caseLabel: string } {
  const caseBase = [input.caseNumber?.trim(), input.caseName?.trim()].filter(Boolean).join(' · ')
  const parties = input.partyNames?.trim()
  if (caseBase) {
    const label = [caseBase, parties].filter(Boolean).join(' · ')
    return { caseKey: `case:${caseBase}`, caseLabel: label }
  }
  if (input.isGeneralChat) return { caseKey: 'general', caseLabel: '일반 질문' }
  const folder = input.folderName?.trim() || pathLeaf(input.cwd)
  if (folder) {
    const label = [folder, parties].filter(Boolean).join(' · ')
    return { caseKey: `folder:${folder}`, caseLabel: label }
  }
  return { caseKey: 'unassigned', caseLabel: '기타 세션' }
}

/**
 * 3단계 직관 분류 규칙:
 * 1. 진행 중 (running): 지금 AI가 실제로 작업 중인 세션 (수동 완료 여부와 무관하게 최우선)
 * 2. 확인 필요 (review): 새 결과·질문·오류·중단·명시적 재확인. 단순히 열린 탭은 제외
 * 3. 완료 (done): 사용자가 직접 '완료 처리'했거나, 작업을 마치고 닫아 둔 정상 종료 세션
 */
function classifyLiveSession(
  live: LiveSessionSnapshot,
  lastTs: number,
  override: SessionBoardOverride | undefined,
  log?: WorkLogItem
): null | {
  lane: SessionBoardLane
  badge: string
  tone: SessionBoardItem['statusTone']
  attention: boolean
  manuallyCompleted: boolean
} {
  // AI가 현재 일하는 중이면 무조건 '진행 중'
  if (live.status === 'working') {
    return { lane: 'running', badge: 'AI 작업 중', tone: 'running', attention: false, manuallyCompleted: false }
  }

  // 탭을 복원하거나 작업공간을 저장한 시각으로는 새 결과를 판정할 수 없다.
  // 대기 탭도 기록에 중단·미처리·실행 중 상태가 있으면 해당 상태를 유지한다.
  if (live.status === 'idle' && !live.attention) {
    if (log) return classifyWorkLogSession(log, override)
    if (override?.state === 'review') {
      return { lane: 'review', badge: '다시 확인', tone: 'review', attention: true, manuallyCompleted: false }
    }
    if (!override) return null
    return { lane: 'done', badge: '완료', tone: 'done', attention: false, manuallyCompleted: true }
  }

  // 새 메시지·질문은 즉시 표시하되, 작업 기록의 시각 오차만 2초까지 허용한다.
  const doneOverrideActive = override?.state === 'done' &&
    (live.updatedAt ?? 0) <= override.at && lastTs <= override.at + 2000
  if (doneOverrideActive) {
    return { lane: 'done', badge: '완료', tone: 'done', attention: false, manuallyCompleted: true }
  }

  if (live.status === 'question') {
    return { lane: 'review', badge: '답변 대기', tone: 'attention', attention: true, manuallyCompleted: false }
  }
  if (live.status === 'error') {
    return { lane: 'review', badge: '오류 확인', tone: 'error', attention: true, manuallyCompleted: false }
  }
  if (live.status === 'done' || live.status === 'doneWithoutReply') {
    return {
      lane: 'review',
      badge: live.attention ? '새 결과 도착' : '결과 확인',
      tone: 'review',
      attention: true,
      manuallyCompleted: false
    }
  }
  return { lane: 'review', badge: '확인 대기', tone: 'attention', attention: true, manuallyCompleted: false }
}

function classifyWorkLogSession(
  item: WorkLogItem,
  override?: SessionBoardOverride
): {
  lane: SessionBoardLane
  badge: string
  tone: SessionBoardItem['statusTone']
  attention: boolean
  manuallyCompleted: boolean
} {
  if (item.status === 'running') {
    return { lane: 'running', badge: 'AI 작업 중', tone: 'running', attention: false, manuallyCompleted: false }
  }

  const doneOverrideActive = override?.state === 'done' && item.lastTs <= override.at + 2000
  if (doneOverrideActive) {
    return { lane: 'done', badge: '완료', tone: 'done', attention: false, manuallyCompleted: true }
  }

  const reviewOverrideActive = override?.state === 'review' && item.lastTs <= override.at + 2000
  if (reviewOverrideActive) {
    return { lane: 'review', badge: '다시 확인', tone: 'review', attention: true, manuallyCompleted: false }
  }

  if (item.status === 'unfinished') {
    return { lane: 'review', badge: '중단됨', tone: 'attention', attention: true, manuallyCompleted: false }
  }
  if (item.status === 'pending') {
    return { lane: 'review', badge: '확인 대기', tone: 'attention', attention: true, manuallyCompleted: false }
  }
  // 닫혀 있고 정상 종료된 과거 세션은 '완료'로 정리
  return {
    lane: 'done',
    badge: item.status === 'continued' ? '이어서 진행' : '완료',
    tone: 'done',
    attention: false,
    manuallyCompleted: false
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
        originDevice:
          older.originDevice === 'android' || newer.originDevice === 'android'
            ? 'android'
            : (newer.originDevice ?? older.originDevice),
        provider: newer.provider ?? older.provider,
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

const LIVE_SESSION_STATUSES = new Set<LiveSessionSnapshot['status']>([
  'idle',
  'working',
  'done',
  'doneWithoutReply',
  'question',
  'error'
])

/** Remote snapshots older than this are dropped so closed/abandoned devices do not linger forever. */
export const REMOTE_LIVE_BUCKET_TTL_MS = 24 * 60 * 60_000
/** A remote 'working' status without heartbeat for this long is downgraded to 'idle'. */
export const REMOTE_WORKING_STALE_MS = 10 * 60_000

function stripRemoteUriPrefix(cwd: string): string {
  const m = /^ssh:\/\/[^/]+(\/.*)$/.exec(cwd)
  return m ? m[1] : cwd
}

export function sanitizeLiveSessionSnapshot(raw: unknown): LiveSessionSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const tabId = typeof r.tabId === 'string' && r.tabId.trim() ? r.tabId.trim() : ''
  const cwd = typeof r.cwd === 'string' && r.cwd.trim() ? r.cwd.trim() : ''
  const title = typeof r.title === 'string' ? r.title : ''
  const kind = r.kind === 'terminal' ? 'terminal' : r.kind === 'agent' ? 'agent' : null
  const status =
    typeof r.status === 'string' && LIVE_SESSION_STATUSES.has(r.status as LiveSessionSnapshot['status'])
      ? (r.status as LiveSessionSnapshot['status'])
      : null
  if (!tabId || !cwd || !kind || !status) return null
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : undefined
  const originDevice =
    r.originDevice === 'android' || r.originDevice === 'desktop' ? r.originDevice : undefined
  return {
    tabId,
    sessionId: str(r.sessionId),
    title,
    sessionTitle: str(r.sessionTitle),
    kind,
    provider: str(r.provider),
    cwd,
    caseNumber: str(r.caseNumber),
    caseName: str(r.caseName),
    client: str(r.client),
    opponent: str(r.opponent),
    partyNames: str(r.partyNames),
    folderName: str(r.folderName),
    profileId: str(r.profileId),
    sshLabel: str(r.sshLabel),
    originDevice,
    contextKind: str(r.contextKind),
    status,
    attention: r.attention === true,
    createdAt: num(r.createdAt),
    updatedAt: num(r.updatedAt),
    ...(r.remoteLive === true ? { remoteLive: true } : {}),
    ...(str(r.deviceId) ? { deviceId: str(r.deviceId) } : {}),
    ...(num(r.syncedAt) ? { syncedAt: num(r.syncedAt) } : {})
  }
}

export function sanitizeLiveSnapshotsList(raw: unknown, max = 300): LiveSessionSnapshot[] {
  if (!Array.isArray(raw)) return []
  const out: LiveSessionSnapshot[] = []
  for (const item of raw) {
    const clean = sanitizeLiveSessionSnapshot(item)
    if (clean) out.push(clean)
    if (out.length >= max) break
  }
  return out
}

export function extractOtherDeviceLiveSnapshots(
  rawState: unknown,
  localDeviceId: string,
  opts: { profileId?: string; sshLabel?: string; now?: number } = {}
): LiveSessionSnapshot[] {
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) return []
  const now = opts.now ?? Date.now()
  const state = rawState as {
    updatedAt?: unknown
    liveSnapshots?: unknown
    liveSnapshotsByDevice?: unknown
  }
  const collected: LiveSessionSnapshot[] = []
  const pushFromBucket = (deviceId: string, bucketUpdatedAt: number, list: unknown): void => {
    if (deviceId && localDeviceId && deviceId === localDeviceId) return
    if (bucketUpdatedAt > 0 && now - bucketUpdatedAt > REMOTE_LIVE_BUCKET_TTL_MS) return
    for (const snap of sanitizeLiveSnapshotsList(list)) {
      if (snap.deviceId && localDeviceId && snap.deviceId === localDeviceId) continue
      // Snapshots on a remote host that already carry a profileId belong to a third SSH host, not this host.
      if (opts.profileId && snap.profileId) continue
      const workingStale =
        snap.status === 'working' &&
        bucketUpdatedAt > 0 &&
        now - bucketUpdatedAt > REMOTE_WORKING_STALE_MS
      const cwd = opts.profileId ? stripRemoteUriPrefix(snap.cwd) : snap.cwd
      // Only accept POSIX paths when mapping snapshots from a remote SSH host.
      if (opts.profileId && !cwd.startsWith('/')) continue
      collected.push({
        ...snap,
        cwd,
        profileId: opts.profileId ?? snap.profileId,
        sshLabel: opts.sshLabel ?? snap.sshLabel,
        status: workingStale ? 'idle' : snap.status,
        remoteLive: true,
        deviceId: deviceId || snap.deviceId,
        syncedAt: bucketUpdatedAt || now
      })
    }
  }

  const byDevice = state.liveSnapshotsByDevice
  if (byDevice && typeof byDevice === 'object' && !Array.isArray(byDevice)) {
    const entries = Object.entries(byDevice as Record<string, unknown>).sort((a, b) => {
      const atA = typeof (a[1] as { updatedAt?: unknown })?.updatedAt === 'number' ? ((a[1] as { updatedAt: number }).updatedAt) : 0
      const atB = typeof (b[1] as { updatedAt?: unknown })?.updatedAt === 'number' ? ((b[1] as { updatedAt: number }).updatedAt) : 0
      return atB - atA
    })
    for (const [deviceId, bucket] of entries) {
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
      const b = bucket as { updatedAt?: unknown; snapshots?: unknown }
      const bucketAt = typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? Math.trunc(b.updatedAt) : 0
      pushFromBucket(deviceId, bucketAt, b.snapshots)
    }
  } else if (Array.isArray(state.liveSnapshots)) {
    // Legacy single-array board-state file (e.g. from older desktop or mobile app).
    const fileAt = typeof state.updatedAt === 'number' && Number.isFinite(state.updatedAt) ? Math.trunc(state.updatedAt) : 0
    pushFromBucket('', fileAt, state.liveSnapshots)
  }

  return collected.slice(0, 300)
}

export function extractMobileWorkspaceLiveSnapshots(
  rawWorkspaces: unknown,
  opts: { profileId?: string; sshLabel?: string; now?: number } = {}
): LiveSessionSnapshot[] {
  if (!Array.isArray(rawWorkspaces) || !rawWorkspaces.length) return []
  const now = opts.now ?? Date.now()
  const collected: LiveSessionSnapshot[] = []
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : undefined
  const parseTs = (v: unknown): number => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.trunc(v)
    if (typeof v === 'string' && v.trim()) {
      const parsed = Date.parse(v)
      if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
    }
    return 0
  }

  for (const raw of rawWorkspaces) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const ws = raw as Record<string, unknown>
    if (ws.workspaceOpen === false) continue
    const savedAt = parseTs(ws.savedAt)
    if (savedAt > 0 && now - savedAt > REMOTE_LIVE_BUCKET_TTL_MS) continue
    const wsDevice = str(ws.workspaceDevice)
    const wsIsAndroid = wsDevice?.toLowerCase() === 'android'
    const wsLabel = str(ws.workspaceLabel)
    const currentCase =
      ws.currentCase && typeof ws.currentCase === 'object' && !Array.isArray(ws.currentCase)
        ? (ws.currentCase as Record<string, unknown>)
        : undefined
    const caseMeta =
      currentCase?.meta && typeof currentCase.meta === 'object' && !Array.isArray(currentCase.meta)
        ? (currentCase.meta as Record<string, unknown>)
        : undefined

    const closedTabIds = new Set<string>()
    const closedSessionIds = new Set<string>()
    if (Array.isArray(ws.closedAgentTabs)) {
      for (const closed of ws.closedAgentTabs) {
        if (!closed || typeof closed !== 'object') continue
        const c = closed as Record<string, unknown>
        const cid = str(c.id)
        const rsid = str(c.resumeSessionId) ?? str(c.sessionId)
        if (cid) closedTabIds.add(cid)
        if (rsid) closedSessionIds.add(rsid)
      }
    }

    const tabs = Array.isArray(ws.terminals) ? ws.terminals : Array.isArray(ws.tabs) ? ws.tabs : []
    for (const rawTab of tabs) {
      if (!rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) continue
      const tab = rawTab as Record<string, unknown>
      const tabId = str(tab.id)
      if (!tabId || closedTabIds.has(tabId)) continue
      const tabOrigin = str(tab.originDevice)
      const isMobileTab =
        tabOrigin === 'android' ||
        tabId.startsWith('mobile-') ||
        (wsIsAndroid && tabOrigin !== 'desktop')
      if (!isMobileTab) continue
      const sessionId = str(tab.resumeSessionId) ?? str(tab.sessionId)
      if (sessionId && closedSessionIds.has(sessionId)) continue
      const rawCwd = str(tab.cwd) ?? str(currentCase?.remotePath) ?? str(currentCase?.drafts)
      if (!rawCwd) continue
      const cwd = opts.profileId ? stripRemoteUriPrefix(rawCwd) : rawCwd
      if (opts.profileId && !cwd.startsWith('/')) continue
      const updatedAt = num(tab.updatedAt) ?? num(tab.lastPromptAt)
      const title = str(tab.sessionTitle) ?? str(tab.title) ?? wsLabel ?? pathLeaf(cwd)
      if (!sessionId && (!title || title === '새 대화')) continue
      const provider = str(tab.agentProvider) ?? str(tab.provider)
      collected.push({
        tabId,
        sessionId,
        title,
        sessionTitle: str(tab.sessionTitle),
        kind: tab.kind === 'terminal' ? 'terminal' : 'agent',
        provider,
        cwd,
        caseNumber: str(tab.caseNumber) ?? str(caseMeta?.caseNumber),
        caseName: str(tab.caseName) ?? str(caseMeta?.caseName),
        client: str(tab.client) ?? str(caseMeta?.client),
        opponent: str(tab.opponent) ?? str(caseMeta?.opponent),
        partyNames: str(tab.partyNames) ?? str(caseMeta?.partyNames),
        folderName: str(tab.folderName) ?? str(currentCase?.name) ?? (pathLeaf(cwd) || undefined),
        profileId: opts.profileId,
        sshLabel: opts.sshLabel,
        originDevice: 'android',
        contextKind: str(tab.contextKind) ?? str(caseMeta?.contextKind),
        status: 'idle',
        attention: false,
        createdAt: num(tab.createdAt),
        updatedAt,
        remoteLive: true,
        deviceId: wsDevice ? `workspace:${wsDevice}` : 'android-workspace',
        syncedAt: savedAt || now
      })
    }
  }

  return collected
    .sort((a, b) => (b.updatedAt ?? b.syncedAt ?? 0) - (a.updatedAt ?? a.syncedAt ?? 0))
    .slice(0, 100)
}

function statusUrgencyRank(status: LiveSessionSnapshot['status']): number {
  if (status === 'working') return 4
  if (status === 'question' || status === 'error') return 3
  if (status === 'done' || status === 'doneWithoutReply') return 2
  return 1
}

// 같은 프로필의 동일 대화는 탭·기기 수와 무관하게 한 장이다.
// 세션 ID가 아직 없는 새 탭은 다른 기기의 동명 탭과 합치지 않는다.
export function mergeLiveSessionSnapshots(
  local: readonly LiveSessionSnapshot[],
  remote: readonly LiveSessionSnapshot[]
): LiveSessionSnapshot[] {
  const byKey = new Map<string, LiveSessionSnapshot>()
  const add = (next: LiveSessionSnapshot): void => {
    const scope = next.profileId || 'local'
    const key = next.sessionId
      ? `session:${scope}:${next.sessionId}`
      : `tab:${scope}:${next.deviceId ?? ''}:${next.tabId}`
    const cur = byKey.get(key)
    if (!cur) {
      byKey.set(key, next)
      return
    }
    // 실행 중인 탭을 우선하고, 단순 대기 탭은 최근 결과를 덮어쓰지 않는다.
    const priority = (s: LiveSessionSnapshot): number =>
      s.status === 'working' ? 2 : s.status === 'idle' && !s.attention ? 0 : 1
    const preferNext = (priority(next) - priority(cur) ||
      (next.updatedAt ?? 0) - (cur.updatedAt ?? 0) ||
      statusUrgencyRank(next.status) - statusUrgencyRank(cur.status) ||
      Number(next.attention) - Number(cur.attention)) > 0
    const [active, other] = preferNext ? [next, cur] : [cur, next]
    // 원격 상태를 채택해도 열기 동작은 로컬 탭으로 연결한다.
    const target = active.remoteLive && !other.remoteLive ? other : active
    byKey.set(key, {
      ...target,
      status: active.status,
      attention: active.attention,
      updatedAt: active.updatedAt,
      originDevice: cur.originDevice === 'android' || next.originDevice === 'android'
        ? 'android' : cur.originDevice || next.originDevice,
      provider: active.provider || other.provider,
      sessionTitle: active.sessionTitle || other.sessionTitle,
      caseNumber: active.caseNumber || other.caseNumber,
      caseName: active.caseName || other.caseName,
      partyNames: active.partyNames || other.partyNames
    })
  }
  for (const snap of local) add(snap)
  for (const snap of remote) add({ ...snap, remoteLive: true })
  return [...byKey.values()]
}

// 구형 덱이 브리지 연결을 잃으면 최상위 liveSnapshots를 읽는다.
// 기기별 원본은 유지하고 이 호환 목록에서만 단순 대기 탭을 제외한다.
export function legacyBoardSnapshots(
  snapshots: LiveSessionSnapshot[],
  overrides: SessionBoardOverrides
): LiveSessionSnapshot[] {
  return mergeLiveSessionSnapshots(snapshots, []).filter(s => {
    if (s.status !== 'idle' || s.attention) return true
    return !!resolveOverride(overrides, [
      s.sessionId ? `session:${s.profileId || 'local'}:${s.sessionId}` : undefined,
      s.sessionId ? `sid:${s.sessionId}` : undefined,
      `tab:${s.tabId}`
    ])
  }).slice(0, 300)
}

export function buildSessionBoardItems(
  liveSessions: LiveSessionSnapshot[],
  workLogDays: WorkLogDay[],
  period: SessionBoardPeriod = 'week',
  now = Date.now(),
  caseDirectory: SessionBoardCaseRef[] = [],
  overrides: SessionBoardOverrides = {}
): SessionBoardItem[] {
  const partyByCaseNumber = new Map<string, string>()
  for (const ref of caseDirectory) {
    const num = normalizeCaseNumber(ref.caseNumber)
    const parties = ref.partyNames?.trim()
    if (num && parties && !partyByCaseNumber.has(num)) partyByCaseNumber.set(num, parties)
  }
  const resolvePartyNames = (input: {
    caseNumber?: string
    partyNames?: string
    client?: string
    opponent?: string
  }): string | undefined => {
    const direct = formatPartyLabel(input)
    if (direct) return direct
    const num = normalizeCaseNumber(input.caseNumber)
    return num ? partyByCaseNumber.get(num) : undefined
  }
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

  for (const live of mergeLiveSessionSnapshots(liveSessions, [])) {
    let matchedLog: WorkLogItem | undefined
    if (live.sessionId) {
      const exactKey = `${live.profileId ?? 'local'}:${live.sessionId}`
      matchedLog = logsByKey.get(exactKey) ?? logsById.get(live.sessionId)
      if (matchedLog) {
        matchedLogKeys.add(`${matchedLog.profileId ?? 'local'}:${matchedLog.sessionId}`)
      }
    }

    const isGeneralChat = live.contextKind === 'global' || live.contextKind === 'general'
    const caseNumber = live.caseNumber || matchedLog?.caseNumber
    const caseName = live.caseName || matchedLog?.caseName
    const partyNames = resolvePartyNames({
      caseNumber,
      partyNames: live.partyNames || matchedLog?.partyNames,
      client: live.client || matchedLog?.client,
      opponent: live.opponent || matchedLog?.opponent
    })
    const caseId = buildCaseIdentity({
      caseNumber,
      caseName,
      partyNames,
      folderName: live.folderName || matchedLog?.folderName,
      cwd: live.cwd || matchedLog?.cwd,
      isGeneralChat
    })
    const resolvedSessionId = live.sessionId || matchedLog?.sessionId
    const overrideKey = resolvedSessionId
      ? `session:${live.profileId || matchedLog?.profileId || 'local'}:${resolvedSessionId}`
      : `tab:${live.tabId}`
    // 기존 대화를 새 탭에서 열어도 완료 상태를 유지한다.
    const restoredIdle = resolvedSessionId && live.status === 'idle'
    const activityTs = Math.max(live.updatedAt ?? 0, matchedLog?.lastTs ?? 0) ||
      (restoredIdle ? 0 : live.createdAt ?? 0)
    const override = resolveOverride(overrides, [
      overrideKey,
      resolvedSessionId ? `sid:${resolvedSessionId}` : undefined,
      resolvedSessionId ? `session:local:${resolvedSessionId}` : undefined,
      `tab:${live.tabId}`
    ])
    const lastTs = activityTs || live.createdAt || override?.at || live.syncedAt || now
    const classified = classifyLiveSession(live, activityTs, override, matchedLog)
    if (!classified) continue
    const displayTitle =
      live.sessionTitle?.trim() ||
      matchedLog?.title?.trim() ||
      live.title?.trim() ||
      caseId.caseLabel

    items.push({
      key: live.remoteLive
        ? `remote-live:${live.profileId ?? 'local'}:${live.deviceId ?? ''}:${live.sessionId || live.tabId}`
        : `live:${live.tabId}`,
      overrideKey,
      lane: classified.lane,
      isLive: true,
      isRemoteLive: Boolean(live.remoteLive),
      tabId: live.remoteLive ? undefined : live.tabId,
      sessionId: resolvedSessionId,
      title: displayTitle,
      summary: matchedLog?.workSummary,
      firstText: matchedLog?.firstText,
      caseKey: caseId.caseKey,
      caseLabel: caseId.caseLabel,
      partyNames,
      cwd: live.cwd || matchedLog?.cwd,
      profileId: live.profileId || matchedLog?.profileId,
      sshLabel: live.sshLabel || matchedLog?.sshLabel,
      originDevice:
        live.originDevice === 'android' || matchedLog?.originDevice === 'android'
          ? 'android'
          : (live.originDevice || matchedLog?.originDevice),
      provider:
        matchedLog?.provider === 'antigravity' || matchedLog?.provider === 'codex'
          ? matchedLog.provider
          : (live.provider || matchedLog?.provider),
      isGeneralChat,
      liveStatus: live.status,
      workLogStatus: matchedLog?.status,
      statusBadge: classified.badge,
      statusTone: classified.tone,
      statusReason: matchedLog?.statusReason,
      attention: classified.attention,
      manuallyCompleted: classified.manuallyCompleted,
      lastTs,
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
    const partyNames = resolvePartyNames({
      caseNumber: log.caseNumber,
      partyNames: log.partyNames,
      client: log.client,
      opponent: log.opponent
    })
    const caseId = buildCaseIdentity({
      caseNumber: log.caseNumber,
      caseName: log.caseName,
      partyNames,
      folderName: log.folderName,
      cwd: log.cwd,
      isGeneralChat
    })
    const overrideKey = `session:${logKey}`
    const override = resolveOverride(overrides, [
      overrideKey,
      `sid:${log.sessionId}`,
      `session:local:${log.sessionId}`
    ])
    const classified = classifyWorkLogSession(log, override)
    items.push({
      key: `log:${logKey}`,
      overrideKey,
      lane: classified.lane,
      isLive: false,
      sessionId: log.sessionId,
      title: log.title?.trim() || log.firstText?.trim() || caseId.caseLabel,
      summary: log.workSummary,
      firstText: log.firstText,
      caseKey: caseId.caseKey,
      caseLabel: caseId.caseLabel,
      partyNames,
      cwd: log.cwd,
      profileId: log.profileId,
      sshLabel: log.sshLabel,
      originDevice: log.originDevice,
      provider: log.provider,
      isGeneralChat,
      workLogStatus: log.status,
      statusBadge: classified.badge,
      statusTone: classified.tone,
      statusReason: log.statusReason,
      attention: classified.attention,
      manuallyCompleted: classified.manuallyCompleted,
      lastTs: log.lastTs,
      firstTs: log.firstTs,
      count: log.count,
      files: log.files ?? [],
      costUsd: log.costUsd,
      workLogItem: log
    })
  }

  return items.sort((a, b) => {
    if (a.attention !== b.attention) return a.attention ? -1 : 1
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1
    return b.lastTs - a.lastTs || a.title.localeCompare(b.title, 'ko')
  })
}

export const sessionProviderOptions = [
  { value: '', label: '모든 AI' },
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'other', label: '기타·미확인' }
]

function searchKey(text: string): string {
  return text.normalize('NFC').trim().toLowerCase()
}

export function matchesSessionSearch(provider: string | undefined, title: string, filter: string, query: string): boolean {
  if (filter) {
    const key = provider?.toLowerCase()
    const known = key && sessionProviderOptions.some(o => o.value === key)
    if (filter !== (known ? key : 'other')) return false
  }
  return !query || searchKey(title).includes(searchKey(query))
}

export function filterSessionBoardItems(
  items: SessionBoardItem[],
  opts: {
    query?: string
    titleOnly?: boolean
    provider?: string
    source?: SessionBoardSourceFilter
    caseKey?: string
    quickFilter?: SessionBoardQuickFilter
  }
): SessionBoardItem[] {
  const q = searchKey(opts.query ?? '')
  return items.filter((item) => {
    if (opts.source === 'live' && !item.isLive) return false
    if (opts.source === 'local' && (item.profileId || item.originDevice === 'android')) return false
    if (opts.source === 'ssh' && !item.profileId) return false
    if (opts.source === 'android' && item.originDevice !== 'android') return false
    if (opts.caseKey && item.caseKey !== opts.caseKey) return false
    if (opts.quickFilter === 'running' && item.lane !== 'running') return false
    if (opts.quickFilter === 'review' && item.lane !== 'review') return false
    if (opts.quickFilter === 'done' && item.lane !== 'done') return false
    if (!matchesSessionSearch(item.provider, item.title, opts.provider ?? '', opts.titleOnly ? q : '')) return false
    if (q && !opts.titleOnly) {
      const hay = [
        item.title,
        item.caseLabel,
        item.partyNames,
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
      if (!searchKey(hay).includes(q)) return false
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
        reviewCount: 0,
        doneCount: 0,
        lastTs: 0
      }
      map.set(item.caseKey, group)
    }
    group.items.push(item)
    if (item.lane === 'running') group.runningCount += 1
    else if (item.lane === 'review') group.reviewCount += 1
    else group.doneCount += 1
    if (item.lastTs > group.lastTs) group.lastTs = item.lastTs
  }
  return [...map.values()].sort((a, b) => {
    const aActive = a.runningCount + a.reviewCount
    const bActive = b.runningCount + b.reviewCount
    if ((aActive > 0) !== (bActive > 0)) return aActive > 0 ? -1 : 1
    return b.lastTs - a.lastTs || a.caseLabel.localeCompare(b.caseLabel, 'ko')
  })
}

export function summarizeSessionBoard(items: SessionBoardItem[]): SessionBoardSummary {
  let runningCount = 0
  let reviewCount = 0
  let doneCount = 0
  let liveCount = 0
  let totalCostUsd = 0
  for (const item of items) {
    if (item.isLive) liveCount += 1
    if (item.lane === 'running') runningCount += 1
    else if (item.lane === 'review') reviewCount += 1
    else doneCount += 1
    if (item.costUsd) totalCostUsd += item.costUsd
  }
  return {
    total: items.length,
    runningCount,
    reviewCount,
    doneCount,
    liveCount,
    totalCostUsd
  }
}
