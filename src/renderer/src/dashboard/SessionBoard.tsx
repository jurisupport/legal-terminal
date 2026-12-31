import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getSavedScroll, setSavedScroll, useScrollMemory } from '../utils/scrollMemory'
import {
  buildSessionBoardItems,
  filterSessionBoardItems,
  groupSessionBoardByCase,
  mergeLiveSessionSnapshots,
  mergeSessionBoardOverrides,
  sanitizeLiveSnapshotsList,
  sessionProviderOptions,
  setSessionBoardOverride,
  summarizeSessionBoard,
  type LiveSessionSnapshot,
  type SessionBoardCaseRef,
  type SessionBoardItem,
  type SessionBoardLane,
  type SessionBoardOverrides,
  type SessionBoardPeriod,
  type SessionBoardQuickFilter,
  type SessionBoardSourceFilter,
  type SessionBoardTarget,
  type SessionBoardView
} from '../../../shared/sessionBoard'
import type {
  AgentProvider,
  AgentSessionSnapshot,
  JsCase,
  SessionTranscript,
  SessionTranscriptMessage,
  SshConn,
  SshProfile,
  WorkLogDay
} from '../env'
import { partyNames as formatJsParties } from './caseUtils'
import { BoardMarkdown } from './BoardMarkdown'
import WorkLogView from './WorkLogView'
import {
  DECK_BOARD_CONTROL_EVENT,
  DECK_BOARD_STATE_EVENT,
  buildDeckBoardSnapshot,
  type DeckBoardControlDetail,
  type DeckBoardSnapshot
} from '../../../shared/deckBridge'
import './SessionBoard.css'

export interface SessionBoardProps {
  initialView?: SessionBoardView
  liveSessions: LiveSessionSnapshot[]
  remoteLiveSessions?: LiveSessionSnapshot[]
  onRemoteLiveSnapshots?: (snapshots: LiveSessionSnapshot[]) => void
  sshProfiles: SshProfile[]
  onClose: () => void
  onFocusSession: (tabId: string) => void
  onCloseSession?: (tabId: string) => void
  onResumeSession: (item: SessionBoardItem, options?: { newTab?: boolean }) => void
  onOpenFile: (path: string, profileId?: string) => void
  onStartGeneralChat: () => void
  onOpenCase?: (c: JsCase) => void
  onOpenFolder?: () => void
}

const LANES: { key: SessionBoardLane; title: string; subtitle: string; empty: string; droppable?: boolean }[] = [
  {
    key: 'running',
    title: '진행 중',
    subtitle: 'AI가 현재 작업 중',
    empty: '현재 실행 중인 세션이 없습니다.'
  },
  {
    key: 'review',
    title: '확인 필요',
    subtitle: '새 결과 · 답변 및 승인 대기 · 오류 및 중단',
    empty: '확인할 세션이 없습니다. 모두 정리되었습니다.',
    droppable: true
  },
  {
    key: 'done',
    title: '완료',
    subtitle: '완료 처리했거나 마친 세션',
    empty: '완료된 세션이 없습니다.',
    droppable: true
  }
]

const PERIOD_DAYS: Record<SessionBoardPeriod, number> = {
  today: 2,
  week: 7,
  month: 30
}

const OVERRIDES_STORAGE_KEY = 'lt:session-board:overrides:v1'
const BOARD_UI_STORAGE_KEY = 'lt:session-board:ui:v1'

interface PersistedBoardUi {
  view: SessionBoardView
  period: SessionBoardPeriod
  sourceFilter: SessionBoardSourceFilter
  quickFilter: SessionBoardQuickFilter
  caseFilter: string
  collapsedCases: Record<string, boolean>
}

// 보드를 닫았다 다시 열어도 즉시 표시되도록 마지막 조회 결과와 보기 상태를 메모리에 유지한다.
let cachedWorkLogDays: WorkLogDay[] | null = null
let cachedWindowDays = 0
let cachedCaseDirectory: SessionBoardCaseRef[] | null = null
let cachedBoardUi: (PersistedBoardUi & { query: string; provider: string; titleOnly: boolean }) | null = null
let cachedRemoteLiveSnapshots: LiveSessionSnapshot[] | null = null

function sanitizeBoardUi(raw: unknown): PersistedBoardUi | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const view: SessionBoardView =
    rec.view === 'kanban' || rec.view === 'cases' || rec.view === 'timeline' ? rec.view : 'kanban'
  const period: SessionBoardPeriod =
    rec.period === 'today' || rec.period === 'week' || rec.period === 'month' ? rec.period : 'week'
  const sourceFilter: SessionBoardSourceFilter =
    rec.sourceFilter === 'all' ||
    rec.sourceFilter === 'live' ||
    rec.sourceFilter === 'local' ||
    rec.sourceFilter === 'ssh' ||
    rec.sourceFilter === 'android'
      ? rec.sourceFilter
      : 'all'
  const quickFilter: SessionBoardQuickFilter =
    rec.quickFilter === 'all' ||
    rec.quickFilter === 'running' ||
    rec.quickFilter === 'review' ||
    rec.quickFilter === 'done'
      ? rec.quickFilter
      : 'all'
  const caseFilter = typeof rec.caseFilter === 'string' ? rec.caseFilter : ''
  const collapsedCases: Record<string, boolean> = {}
  if (rec.collapsedCases && typeof rec.collapsedCases === 'object' && !Array.isArray(rec.collapsedCases)) {
    for (const [k, v] of Object.entries(rec.collapsedCases as Record<string, unknown>)) {
      if (typeof v === 'boolean') collapsedCases[k] = v
    }
  }
  return { view, period, sourceFilter, quickFilter, caseFilter, collapsedCases }
}

function loadSavedBoardUi(): PersistedBoardUi | null {
  try {
    const raw = window.localStorage.getItem(BOARD_UI_STORAGE_KEY)
    if (!raw) return null
    return sanitizeBoardUi(JSON.parse(raw))
  } catch {
    return null
  }
}

function saveBoardUiLocal(ui: PersistedBoardUi): void {
  try {
    window.localStorage.setItem(BOARD_UI_STORAGE_KEY, JSON.stringify(ui))
  } catch {
    // Ignore storage quota errors in restricted contexts.
  }
}

function loadOverrides(): SessionBoardOverrides {
  try {
    const raw = window.localStorage.getItem(OVERRIDES_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: SessionBoardOverrides = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === 'object') {
        const rec = v as { state?: unknown; at?: unknown }
        if ((rec.state === 'done' || rec.state === 'review') && typeof rec.at === 'number') {
          out[k] = { state: rec.state, at: rec.at }
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

function overridesEqual(a: SessionBoardOverrides, b: SessionBoardOverrides): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    const va = a[k]
    const vb = b[k]
    if (!vb || va.state !== vb.state || va.at !== vb.at) return false
  }
  return true
}

function saveOverrides(next: SessionBoardOverrides): void {
  try {
    window.localStorage.setItem(OVERRIDES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota errors in restricted contexts.
  }
}

// 보드를 닫아도 마지막 조회 기간과 작업 기록을 그대로 사용한다.
// 화면을 전환하면 이전 요청이 보드에서 받은 최신 결과를 덮어쓰지 않도록 한다.
export function useWorkspaceBoard(
  live: LiveSessionSnapshot[],
  enabled: boolean,
  overrideRevision: number
): DeckBoardSnapshot | null {
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const changed = (event: StorageEvent): void => {
      if (event.key === OVERRIDES_STORAGE_KEY) refresh(n => n + 1)
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [enabled])
  useEffect(() => {
    if (!enabled || !window.lt?.sessions?.workLog) return
    let disposed = false
    let pending = false
    const update = async (): Promise<void> => {
      if (pending || document.hidden) return
      pending = true
      try {
        const period = (cachedBoardUi ?? loadSavedBoardUi())?.period ?? 'week'
        const days = Math.max(PERIOD_DAYS[period], cachedWindowDays)
        const result = await window.lt.sessions.workLog(days)
        if (disposed) return
        cachedWindowDays = days
        cachedWorkLogDays = result
        refresh(n => n + 1)
      } catch {
        // Keep the last successful board during a temporary disconnect.
      } finally {
        pending = false
      }
    }
    if (!cachedWorkLogDays) void update()
    const timer = window.setInterval(update, 60_000)
    document.addEventListener('visibilitychange', update)
    return () => {
      disposed = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [enabled])
  return useMemo(() => {
    if (!enabled) return null
    const ui = cachedBoardUi ?? loadSavedBoardUi()
    const items = buildSessionBoardItems(
      live, cachedWorkLogDays ?? [], ui?.period ?? 'week', Date.now(), cachedCaseDirectory ?? [], loadOverrides()
    )
    const scoped = filterSessionBoardItems(items, {
      query: cachedBoardUi?.query, provider: cachedBoardUi?.provider, titleOnly: cachedBoardUi?.titleOnly,
      source: ui?.sourceFilter, caseKey: ui?.caseFilter
    })
    return buildDeckBoardSnapshot(
      scoped, summarizeSessionBoard(scoped), false, ui?.view ?? 'kanban', ui?.quickFilter ?? 'all',
      cachedWorkLogDays !== null
    )
  }, [enabled, live, revision, overrideRevision])
}

function casePartySummary(c: JsCase): string {
  const client = formatJsParties(c.parties, 'client')
  const opponent = formatJsParties(c.parties, 'opponent')
  const combined = [client, opponent].filter(Boolean).join(' / ')
  if (combined) return combined
  return (c.parties ?? []).map((p) => p.party?.name).filter(Boolean).join(', ')
}

function profileToSsh(profile?: SshProfile): SshConn | undefined {
  if (!profile) return undefined
  return {
    host: profile.host,
    port: profile.port,
    user: profile.user,
    identityFile: profile.identityFile
  }
}

function formatRelativeTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '방금'
  const mins = Math.floor(diff / 60_000)
  if (mins < 60) return `${mins}분 전`
  const d = new Date(ts)
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  const hh = d.getHours().toString().padStart(2, '0')
  const mm = d.getMinutes().toString().padStart(2, '0')
  if (sameDay) return `오늘 ${hh}:${mm}`
  return `${d.getMonth() + 1}.${d.getDate()} ${hh}:${mm}`
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

function formatUsd(cost?: number): string {
  if (cost === undefined || !Number.isFinite(cost) || cost <= 0) return ''
  return `$${cost.toFixed(2)}`
}

function SessionCard({
  item,
  onSelect,
  onPrimaryAction,
  onToggleDone,
  onDragStart,
  onDragEnd
}: {
  item: SessionBoardItem
  onSelect: () => void
  onPrimaryAction: () => void
  onToggleDone: (targetState: 'done' | 'review') => void
  onDragStart?: () => void
  onDragEnd?: () => void
}): JSX.Element {
  const draggable = item.lane !== 'running'
  return (
    <article
      className={`sb-card sb-tone-${item.statusTone}${item.isLive ? ' is-live' : ''}${item.attention ? ' needs-attention' : ''}`}
      draggable={draggable}
      onDragStart={(e) => {
        if (!draggable) return
        e.dataTransfer.setData('text/plain', item.key)
        e.dataTransfer.effectAllowed = 'move'
        onDragStart?.()
      }}
      onDragEnd={() => onDragEnd?.()}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect()
        }
      }}
      tabIndex={0}
      role="button"
      aria-label={`${item.caseLabel} · ${item.title}`}
    >
      <div className="sb-card-top">
        <span className={`sb-status sb-status-${item.statusTone}`}>
          {item.lane === 'running' && <i className="sb-dot pulse" aria-hidden="true" />}
          {item.statusBadge}
        </span>
        {item.sshLabel && <span className="sb-pill sb-pill-ssh">SSH · {item.sshLabel}</span>}
        {item.isRemoteLive && <span className="sb-pill">다른 기기</span>}
        {item.originDevice === 'android' && <span className="sb-pill sb-pill-mobile">모바일</span>}
        {item.isGeneralChat && !item.sshLabel && <span className="sb-pill">일반 질문</span>}
      </div>

      <div className="sb-card-case" title={item.caseLabel}>
        {item.caseLabel}
      </div>
      <div className="sb-card-title">
        <BoardMarkdown text={item.title} variant="inline" />
      </div>
      {(item.summary || item.firstText) && (
        <BoardMarkdown
          text={item.summary || item.firstText || ''}
          variant="compact"
          className="sb-card-summary"
        />
      )}
      {item.statusReason && <div className="sb-card-reason">{item.statusReason}</div>}

      <div className="sb-card-foot">
        <div className="sb-card-meta">
          <span>{formatRelativeTime(item.lastTs)}</span>
          {item.files.length > 0 && <span>파일 {item.files.length}</span>}
          {item.costUsd !== undefined && item.costUsd > 0 && <span>{formatUsd(item.costUsd)}</span>}
        </div>
        <div className="sb-card-actions">
          {item.lane === 'review' && (
            <button
              type="button"
              className="sb-card-done-btn"
              title="작업을 마쳤으면 완료로 이동"
              onClick={(e) => {
                e.stopPropagation()
                onToggleDone('done')
              }}
            >
              ✓ 완료
            </button>
          )}
          {item.lane === 'done' && (
            <button
              type="button"
              className="sb-card-reopen-btn"
              title="확인 필요로 다시 이동"
              onClick={(e) => {
                e.stopPropagation()
                onToggleDone('review')
              }}
            >
              ↩ 다시 확인
            </button>
          )}
          <button
            type="button"
            className={`sb-card-jump${item.isLive && !item.isRemoteLive ? ' primary' : ''}`}
            onClick={(e) => {
              e.stopPropagation()
              onPrimaryAction()
            }}
          >
            {item.isLive && !item.isRemoteLive ? '세션 열기 ↗' : '이어하기 ↗'}
          </button>
        </div>
      </div>
    </article>
  )
}

function TranscriptPreviewMessage({
  message,
  cwd,
  onOpenFile
}: {
  message: SessionTranscript['messages'][number]
  cwd?: string
  onOpenFile: (path: string) => void
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const isLong = message.text.length > 600 || message.text.split('\n').length > 10

  return (
    <div className={`sb-msg sb-msg-${message.role}`}>
      <span className="sb-msg-role">{message.role === 'user' ? '지시' : 'AI'}</span>
      <div className={`sb-msg-text${isLong && !expanded ? ' is-clamped' : ''}`}>
        <BoardMarkdown text={message.text} variant="block" cwd={cwd} onOpenFile={onOpenFile} />
      </div>
      {isLong && (
        <button
          type="button"
          className="sb-msg-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '접기' : '전체 보기'}
        </button>
      )}
    </div>
  )
}

function mergePreviewMessages(
  disk: SessionTranscriptMessage[],
  live: SessionTranscriptMessage[]
): SessionTranscriptMessage[] {
  if (disk.length === 0) return live
  if (live.length === 0) return disk
  const merged = [...disk]
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()
  const diskTailStart = Math.max(0, merged.length - 12)
  let overlapLiveEnd = -1
  for (let li = live.length - 1; li >= 0; li -= 1) {
    const lm = live[li]
    const lNorm = norm(lm.text)
    let matchedIdx = -1
    for (let di = merged.length - 1; di >= diskTailStart; di -= 1) {
      const dm = merged[di]
      if (dm.role !== lm.role) continue
      const dNorm = norm(dm.text)
      if (dm.id === lm.id || dNorm === lNorm || (lm.role === 'assistant' && dNorm && lNorm.startsWith(dNorm))) {
        matchedIdx = di
        break
      }
    }
    if (matchedIdx >= 0) {
      if (lm.role === 'assistant' && lm.text.length > merged[matchedIdx].text.length) {
        merged[matchedIdx] = { ...merged[matchedIdx], text: lm.text }
      }
      overlapLiveEnd = li
      break
    }
  }
  if (overlapLiveEnd >= 0) {
    for (let li = overlapLiveEnd + 1; li < live.length; li += 1) {
      merged.push(live[li])
    }
    return merged
  }
  return [...merged, ...live]
}

function SessionDetailDialog({
  item,
  sshProfiles,
  onClose,
  onFocusSession,
  onCloseSession,
  onResumeSession,
  onOpenFile,
  onToggleDone
}: {
  item: SessionBoardItem
  sshProfiles: SshProfile[]
  onClose: () => void
  onFocusSession: (tabId: string) => void
  onCloseSession?: (tabId: string) => void
  onResumeSession: (item: SessionBoardItem, options?: { newTab?: boolean }) => void
  onOpenFile: (path: string, profileId?: string) => void
  onToggleDone: (targetState: 'done' | 'review') => void
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const [transcript, setTranscript] = useState<SessionTranscript | null>(null)
  const [liveSnapshot, setLiveSnapshot] = useState<AgentSessionSnapshot | null>(null)
  const [loadingTranscript, setLoadingTranscript] = useState(false)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  useEffect(() => {
    const transcriptProvider: AgentProvider | null =
      item.provider === 'antigravity'
        ? 'antigravity'
        : item.provider === 'codex'
          ? 'codex'
          : !item.provider || item.provider === 'claude'
            ? 'claude'
            : null
    const canFetchLive = Boolean(item.isLive && item.tabId && window.lt?.agent?.snapshot)
    const canFetchDisk = Boolean(transcriptProvider && window.lt?.sessions?.transcript)
    if (!canFetchLive && (!item.sessionId || !canFetchDisk)) {
      setTranscript(null)
      setLiveSnapshot(null)
      setLoadingTranscript(false)
      return
    }
    let alive = true
    setTranscript(null)
    setLiveSnapshot(null)
    setLoadingTranscript(true)
    const ssh = profileToSsh(sshProfiles.find((p) => p.id === item.profileId))
    void (async () => {
      try {
        let snapshotSession: AgentSessionSnapshot | null = null
        if (canFetchLive && item.tabId) {
          const snapRes = await window.lt.agent
            .snapshot(item.tabId, { includeMessages: true })
            .catch(() => null)
          if (!alive) return
          if (snapRes?.ok && snapRes.session) {
            snapshotSession = snapRes.session
            setLiveSnapshot(snapRes.session)
          }
        }
        const effectiveSessionId = item.sessionId || snapshotSession?.resumeSessionId
        if (effectiveSessionId && canFetchDisk && transcriptProvider) {
          const res = await window.lt.sessions
            .transcript(effectiveSessionId, ssh, transcriptProvider)
            .catch(() => null)
          if (alive) setTranscript(res)
        }
      } finally {
        if (alive) setLoadingTranscript(false)
      }
    })()
    return () => {
      alive = false
    }
  }, [item.isLive, item.tabId, item.sessionId, item.profileId, item.provider, sshProfiles])

  const allMessages = useMemo(
    () => mergePreviewMessages(transcript?.messages ?? [], liveSnapshot?.messages ?? []),
    [transcript, liveSnapshot]
  )

  const previewMessages = useMemo(() => allMessages.slice(-6), [allMessages])

  const effectiveCount = useMemo(() => {
    if (item.count > 0) return item.count
    const userMsgCount = allMessages.filter((m) => m.role === 'user').length
    return Math.max(liveSnapshot?.turnCount ?? 0, userMsgCount)
  }, [item.count, liveSnapshot, allMessages])

  const effectiveSummary = useMemo(() => {
    if (item.summary || item.firstText) return item.summary || item.firstText || ''
    if (liveSnapshot?.firstUserText) return liveSnapshot.firstUserText
    return allMessages.find((m) => m.role === 'user')?.text ?? ''
  }, [item.summary, item.firstText, liveSnapshot, allMessages])

  const effectiveFiles = useMemo(
    () => (item.files.length > 0 ? item.files : (transcript?.files ?? [])),
    [item.files, transcript]
  )

  return (
    <dialog
      ref={ref}
      className="sb-dialog"
      aria-label={`세션 상세 · ${item.title}`}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        onClose()
      }}
    >
      <div className="sb-dialog-head">
        <div className="sb-dialog-title-wrap">
          <div className="sb-card-top">
            <span className={`sb-status sb-status-${item.statusTone}`}>
              {item.lane === 'running' && <i className="sb-dot pulse" />}
              {item.statusBadge}
            </span>
            {item.sshLabel && <span className="sb-pill sb-pill-ssh">SSH · {item.sshLabel}</span>}
            {item.isRemoteLive && <span className="sb-pill">다른 기기</span>}
            {item.originDevice === 'android' && <span className="sb-pill sb-pill-mobile">모바일</span>}
            {item.provider && <span className="sb-pill">{item.provider}</span>}
          </div>
          <h2>
            <BoardMarkdown text={item.title} variant="inline" />
          </h2>
          <div className="sb-dialog-sub">{item.caseLabel}</div>
        </div>
        <button type="button" className="sb-btn" onClick={onClose}>
          닫기
        </button>
      </div>

      <div className="sb-dialog-body">
        <div className="sb-meta-grid">
          <div>
            <span>마지막 활동</span>
            <strong>{new Date(item.lastTs).toLocaleString('ko-KR')}</strong>
          </div>
          <div>
            <span>작업 경로</span>
            <strong title={item.cwd || ''}>{item.cwd || '—'}</strong>
          </div>
          {effectiveCount > 0 && (
            <div>
              <span>지시 횟수</span>
              <strong>{effectiveCount}회</strong>
            </div>
          )}
          {item.costUsd !== undefined && item.costUsd > 0 && (
            <div>
              <span>비용</span>
              <strong>{formatUsd(item.costUsd)}</strong>
            </div>
          )}
        </div>

        {effectiveSummary && (
          <section className="sb-detail-section">
            <h3>작업 요약</h3>
            <div className="sb-detail-summary">
              <BoardMarkdown
                text={effectiveSummary}
                variant="block"
                cwd={item.cwd}
                onOpenFile={(path) => onOpenFile(path, item.profileId)}
              />
            </div>
            {item.statusReason && <p className="sb-card-reason">상태 사유: {item.statusReason}</p>}
          </section>
        )}

        {effectiveFiles.length > 0 && (
          <section className="sb-detail-section">
            <h3>작성 · 수정한 파일 ({effectiveFiles.length})</h3>
            <div className="sb-file-list">
              {effectiveFiles.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="sb-file-chip"
                  title={f.path}
                  onClick={() => onOpenFile(f.path, item.profileId)}
                >
                  <span>{fileName(f.path)}</span>
                  <small>{f.kind === 'write' ? '작성' : '수정'}</small>
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="sb-detail-section">
          <h3>최근 대화 미리보기</h3>
          {loadingTranscript && previewMessages.length === 0 && <p className="sb-muted">대화 기록을 불러오는 중…</p>}
          {!loadingTranscript && previewMessages.length === 0 && (
            <p className="sb-muted">
              {item.isLive
                ? '세션으로 바로 이동해 실시간 대화를 확인할 수 있습니다.'
                : '표시할 대화 미리보기가 없습니다.'}
            </p>
          )}
          {previewMessages.length > 0 && (
            <div className="sb-transcript-preview">
              {previewMessages.map((m) => (
                <TranscriptPreviewMessage
                  key={m.id}
                  message={m}
                  cwd={item.cwd}
                  onOpenFile={(path) => onOpenFile(path, item.profileId)}
                />
              ))}
            </div>
          )}
        </section>
      </div>

      <div className="sb-dialog-foot">
        {item.lane === 'review' && (
          <button
            type="button"
            className="sb-btn sb-btn-done"
            onClick={() => {
              onToggleDone('done')
              onClose()
            }}
          >
            ✓ 완료 처리
          </button>
        )}
        {item.lane === 'done' && (
          <button
            type="button"
            className="sb-btn"
            onClick={() => {
              onToggleDone('review')
              onClose()
            }}
          >
            ↩ 다시 확인으로 이동
          </button>
        )}
        {item.isLive && item.tabId ? (
          <>
            <button
              type="button"
              className="sb-btn sb-btn-primary"
              onClick={() => {
                onClose()
                onFocusSession(item.tabId!)
              }}
            >
              이 세션으로 바로 이동
            </button>
            {onCloseSession && (
              <button
                type="button"
                className="sb-btn sb-btn-danger"
                onClick={() => {
                  onCloseSession(item.tabId!)
                  onClose()
                }}
              >
                세션 탭 닫기
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="sb-btn sb-btn-primary"
              disabled={!item.cwd || !item.sessionId}
              onClick={() => {
                onClose()
                onResumeSession(item, { newTab: false })
              }}
            >
              대화 이어서 열기
            </button>
            <button
              type="button"
              className="sb-btn"
              disabled={!item.cwd || !item.sessionId}
              onClick={() => {
                onClose()
                onResumeSession(item, { newTab: true })
              }}
            >
              새 탭으로 열기
            </button>
          </>
        )}
      </div>
    </dialog>
  )
}

function NewSessionDialog({
  onClose,
  onStartGeneralChat,
  onOpenCase,
  onOpenFolder
}: {
  onClose: () => void
  onStartGeneralChat: () => void
  onOpenCase?: (c: JsCase) => void
  onOpenFolder?: () => void
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const [cases, setCases] = useState<JsCase[]>([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  useEffect(() => {
    if (!onOpenCase || !window.lt?.js?.listCases) return
    let alive = true
    setLoading(true)
    void window.lt.js
      .listCases()
      .then((res) => {
        if (alive && res.ok && res.cases) setCases(res.cases)
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [onOpenCase])

  const filteredCases = useMemo(() => {
    const q = search.trim().toLocaleLowerCase()
    if (!q) return cases.slice(0, 12)
    return cases
      .filter((c) =>
        [c.caseNumber, c.caseName, c.court, ...(c.parties ?? []).map((p) => p.party?.name)]
          .filter(Boolean)
          .join(' ')
          .toLocaleLowerCase()
          .includes(q)
      )
      .slice(0, 12)
  }, [cases, search])

  return (
    <dialog
      ref={ref}
      className="sb-dialog sb-dialog-compact"
      aria-label="새 세션 시작"
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        onClose()
      }}
    >
      <div className="sb-dialog-head">
        <h2>새 세션 시작</h2>
        <button type="button" className="sb-btn" onClick={onClose}>
          닫기
        </button>
      </div>

      <div className="sb-dialog-body">
        <div className="sb-new-quick">
          <button
            type="button"
            className="sb-quick-start-card"
            onClick={() => {
              onClose()
              onStartGeneralChat()
            }}
          >
            <strong>일반 질문 세션</strong>
            <span>특정 사건 없이 바로 AI와 질의·검토 시작</span>
          </button>
          {onOpenFolder && (
            <button
              type="button"
              className="sb-quick-start-card"
              onClick={() => {
                onClose()
                onOpenFolder()
              }}
            >
              <strong>폴더 열어 작업 시작</strong>
              <span>로컬 폴더를 지정해 새 대화 세션 열기</span>
            </button>
          )}
        </div>

        {onOpenCase && (
          <section className="sb-detail-section">
            <h3>사건으로 바로 시작</h3>
            <input
              type="search"
              className="sb-search"
              placeholder="사건번호·사건명·당사자 검색"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {loading && <p className="sb-muted">사건 목록을 불러오는 중…</p>}
            {!loading && filteredCases.length === 0 && (
              <p className="sb-muted">표시할 사건이 없습니다.</p>
            )}
            <div className="sb-case-pick-list">
              {filteredCases.map((c) => {
                const parties = casePartySummary(c)
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="sb-case-pick-item"
                    onClick={() => {
                      onClose()
                      onOpenCase(c)
                    }}
                  >
                    <strong>{[c.caseNumber, c.caseName, parties].filter(Boolean).join(' · ') || '사건'}</strong>
                    <span>{c.court || ''}</span>
                  </button>
                )
              })}
            </div>
          </section>
        )}
      </div>
    </dialog>
  )
}

export default function SessionBoard({
  initialView,
  liveSessions,
  remoteLiveSessions,
  onRemoteLiveSnapshots,
  sshProfiles,
  onClose,
  onFocusSession,
  onCloseSession,
  onResumeSession,
  onOpenFile,
  onStartGeneralChat,
  onOpenCase,
  onOpenFolder
}: SessionBoardProps): JSX.Element {
  const initialBoardUi = useMemo(() => cachedBoardUi ?? loadSavedBoardUi(), [])
  const [view, setView] = useState<SessionBoardView>(() =>
    initialView === 'timeline' ? 'timeline' : (initialBoardUi?.view ?? initialView ?? 'kanban')
  )
  useEffect(() => {
    if (initialView === 'timeline') setView('timeline')
  }, [initialView])
  const [period, setPeriod] = useState<SessionBoardPeriod>(() => initialBoardUi?.period ?? 'week')
  const [sourceFilter, setSourceFilter] = useState<SessionBoardSourceFilter>(() => initialBoardUi?.sourceFilter ?? 'all')
  const [quickFilter, setQuickFilter] = useState<SessionBoardQuickFilter>(() => initialBoardUi?.quickFilter ?? 'all')
  const [caseFilter, setCaseFilter] = useState(() => initialBoardUi?.caseFilter ?? '')
  const [query, setQuery] = useState(() => cachedBoardUi?.query ?? '')
  const [provider, setProvider] = useState(() => cachedBoardUi?.provider ?? '')
  const [titleOnly, setTitleOnly] = useState(() => cachedBoardUi?.titleOnly ?? false)
  const [workLogDays, setWorkLogDays] = useState<WorkLogDay[]>(() => cachedWorkLogDays ?? [])
  const [caseDirectory, setCaseDirectory] = useState<SessionBoardCaseRef[]>(() => cachedCaseDirectory ?? [])
  const [overrides, setOverrides] = useState<SessionBoardOverrides>(() => loadOverrides())
  const overridesRef = useRef<SessionBoardOverrides>(overrides)
  overridesRef.current = overrides
  const [remoteLiveSnapshots, setRemoteLiveSnapshots] = useState<LiveSessionSnapshot[]>(
    () => (remoteLiveSessions?.length ? remoteLiveSessions : cachedRemoteLiveSnapshots) ?? []
  )
  const prevRemotePropRef = useRef<LiveSessionSnapshot[] | undefined>(remoteLiveSessions)
  useEffect(() => {
    if (remoteLiveSessions === prevRemotePropRef.current) return
    prevRemotePropRef.current = remoteLiveSessions
    if (!remoteLiveSessions) return
    cachedRemoteLiveSnapshots = remoteLiveSessions
    setRemoteLiveSnapshots(remoteLiveSessions)
  }, [remoteLiveSessions])
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropLane, setDropLane] = useState<SessionBoardLane | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [autoSyncNonce, setAutoSyncNonce] = useState(0)
  const prevRefreshNonceRef = useRef(0)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [collapsedCases, setCollapsedCases] = useState<Record<string, boolean>>(() => initialBoardUi?.collapsedCases ?? {})
  const [newSessionOpen, setNewSessionOpen] = useState(false)
  const casesViewRef = useRef<HTMLDivElement | null>(null)
  const timelineWrapRef = useRef<HTMLDivElement | null>(null)
  const laneScrollRefs = useRef<Partial<Record<SessionBoardLane, HTMLDivElement | null>>>({})
  const { onScroll: onCasesViewScroll } = useScrollMemory(
    casesViewRef,
    view === 'cases' ? 'session-board:cases' : null
  )
  const { onScroll: onTimelineScroll } = useScrollMemory(
    timelineWrapRef,
    view === 'timeline' ? 'session-board:timeline' : null
  )
  const boardUiHydratedRef = useRef(Boolean(initialBoardUi))
  useEffect(() => {
    if (boardUiHydratedRef.current) return
    const loadActivity = window.lt?.sessions?.loadActivityState
    if (!loadActivity) return
    let alive = true
    void loadActivity()
      .then((persisted) => {
        if (!alive || boardUiHydratedRef.current) return
        boardUiHydratedRef.current = true
        const ui = sanitizeBoardUi(persisted?.boardUi)
        if (!ui) return
        if (initialView !== 'timeline') setView(ui.view)
        setPeriod(ui.period)
        setSourceFilter(ui.sourceFilter)
        setQuickFilter(ui.quickFilter)
        setCaseFilter(ui.caseFilter)
        setCollapsedCases(ui.collapsedCases)
        saveBoardUiLocal(ui)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [initialView])
  useEffect(() => {
    const persisted: PersistedBoardUi = { view, period, sourceFilter, quickFilter, caseFilter, collapsedCases }
    cachedBoardUi = { ...persisted, query, provider, titleOnly }
    saveBoardUiLocal(persisted)
    const saveActivity = window.lt?.sessions?.saveActivityState
    if (!saveActivity) return
    const timer = window.setTimeout(() => {
      void saveActivity({ boardUi: persisted }).catch(() => {})
    }, 250)
    return () => window.clearTimeout(timer)
  }, [view, period, sourceFilter, quickFilter, caseFilter, query, provider, titleOnly, collapsedCases])
  useLayoutEffect(() => {
    if (view !== 'kanban') return
    for (const lane of LANES) {
      const el = laneScrollRefs.current[lane.key]
      const saved = getSavedScroll(`session-board:lane:${lane.key}`)
      if (el && saved && saved.top > 0) el.scrollTop = saved.top
    }
  }, [view])

  const requiredDays = PERIOD_DAYS[period]

  useEffect(() => {
    let lastAutoSyncAt = Date.now()
    const triggerSync = (minGapMs: number): void => {
      if (document.hidden) return
      const now = Date.now()
      if (now - lastAutoSyncAt < minGapMs) return
      lastAutoSyncAt = now
      setAutoSyncNonce((n) => n + 1)
    }
    const onFocus = (): void => triggerSync(5_000)
    const onVisibility = (): void => {
      if (!document.hidden) triggerSync(5_000)
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(() => triggerSync(20_000), 25_000)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    const api = window.lt?.sessions?.workLog
    if (!api) return
    let alive = true
    let settled = false
    const daysToFetch = Math.max(requiredDays, cachedWindowDays || 7)
    const isManualRefresh = refreshNonce !== prevRefreshNonceRef.current
    prevRefreshNonceRef.current = refreshNonce
    const isBackgroundSync = autoSyncNonce > 0 && !isManualRefresh
    if (!isBackgroundSync) setRefreshing(true)
    if (!isBackgroundSync && (!cachedWorkLogDays || cachedWindowDays < requiredDays)) {
      api(daysToFetch, { quick: true })
        .then((res) => {
          if (!alive || settled) return
          cachedWorkLogDays = res
          cachedWindowDays = Math.max(cachedWindowDays, daysToFetch)
          setWorkLogDays(res)
        })
        .catch(() => {})
    }
    api(daysToFetch, { force: true })
      .then((res) => {
        settled = true
        if (!alive) return
        cachedWorkLogDays = res
        cachedWindowDays = Math.max(cachedWindowDays, daysToFetch)
        setWorkLogDays(res)
      })
      .catch(() => {
        settled = true
      })
      .finally(() => {
        if (alive && !isBackgroundSync) setRefreshing(false)
      })
    return () => {
      alive = false
    }
  }, [requiredDays, refreshNonce, autoSyncNonce])

  useEffect(() => {
    const loadBoardState = window.lt?.sessions?.loadBoardState
    const saveBoardState = window.lt?.sessions?.saveBoardState
    if (!loadBoardState) return
    let alive = true
    void loadBoardState()
      .then((remote) => {
        if (!alive || !remote) return
        if (Array.isArray(remote.remoteLiveSnapshots)) {
          const cleanRemote = sanitizeLiveSnapshotsList(remote.remoteLiveSnapshots)
          cachedRemoteLiveSnapshots = cleanRemote
          setRemoteLiveSnapshots(cleanRemote)
          onRemoteLiveSnapshots?.(cleanRemote)
        }
        const remoteOverrides = remote.overrides ?? {}
        const merged = mergeSessionBoardOverrides(overridesRef.current, remoteOverrides)
        saveOverrides(merged)
        setOverrides(merged)
        if (!overridesEqual(merged, remoteOverrides)) {
          void saveBoardState?.({ overrides: merged })
            .then((saved) => {
              if (!alive || !saved?.state) return
              if (Array.isArray(saved.state.remoteLiveSnapshots)) {
                const cleanRemote = sanitizeLiveSnapshotsList(saved.state.remoteLiveSnapshots)
                cachedRemoteLiveSnapshots = cleanRemote
                setRemoteLiveSnapshots(cleanRemote)
                onRemoteLiveSnapshots?.(cleanRemote)
              }
            })
            .catch(() => {})
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [refreshNonce, autoSyncNonce, onRemoteLiveSnapshots])

  useEffect(() => {
    const listCases = window.lt?.js?.listCases
    if (!listCases) return
    let alive = true
    void listCases()
      .then((res) => {
        if (!alive || !res?.ok || !Array.isArray(res.cases)) return
        const refs: SessionBoardCaseRef[] = res.cases.map((c) => ({
          caseNumber: c.caseNumber,
          caseName: c.caseName,
          partyNames: casePartySummary(c)
        }))
        cachedCaseDirectory = refs
        setCaseDirectory(refs)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [refreshNonce])

  const combinedLiveSessions = useMemo(
    () => mergeLiveSessionSnapshots(liveSessions, remoteLiveSnapshots),
    [liveSessions, remoteLiveSnapshots]
  )

  const allItems = useMemo(
    () => buildSessionBoardItems(combinedLiveSessions, workLogDays, period, Date.now(), caseDirectory, overrides),
    [combinedLiveSessions, workLogDays, period, caseDirectory, overrides]
  )

  // Apply the same search, case and source filters to the workspace, counts and deck.
  // Quick filter only switches lanes. The deck has its own completed-items page.
  const scopedItems = useMemo(() => filterSessionBoardItems(allItems, {
    query, provider, titleOnly, source: sourceFilter, caseKey: caseFilter || undefined
  }), [allItems, query, provider, titleOnly, sourceFilter, caseFilter])
  const summary = useMemo(() => summarizeSessionBoard(scopedItems), [scopedItems])

  const caseOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of allItems) {
      if (!map.has(item.caseKey)) map.set(item.caseKey, item.caseLabel)
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1], 'ko'))
  }, [allItems])

  const filteredItems = useMemo(
    () => filterSessionBoardItems(scopedItems, { quickFilter }),
    [scopedItems, quickFilter]
  )

  const caseGroups = useMemo(() => groupSessionBoardByCase(filteredItems), [filteredItems])

  const selectedItem = useMemo(
    () => (selectedKey ? allItems.find((i) => i.key === selectedKey) ?? null : null),
    [allItems, selectedKey]
  )

  useEffect(() => {
    const changed = (event: StorageEvent): void => {
      if (event.key !== OVERRIDES_STORAGE_KEY) return
      const next = mergeSessionBoardOverrides(overridesRef.current, loadOverrides())
      overridesRef.current = next
      setOverrides(next)
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])

  const setItemState = (item: SessionBoardTarget, targetState: 'done' | 'review'): void => {
    const next = setSessionBoardOverride(overridesRef.current, item, targetState)
    overridesRef.current = next
    setOverrides(next)
    saveOverrides(next)
    void window.lt?.sessions
      ?.saveBoardState?.({ overrides: next })
      .then((res) => {
        if (!res?.state) return
        if (Array.isArray(res.state.remoteLiveSnapshots)) {
          const cleanRemote = sanitizeLiveSnapshotsList(res.state.remoteLiveSnapshots)
          cachedRemoteLiveSnapshots = cleanRemote
          setRemoteLiveSnapshots(cleanRemote)
          onRemoteLiveSnapshots?.(cleanRemote)
        }
        if (res.state.overrides) {
          setOverrides((cur) => {
            const merged = mergeSessionBoardOverrides(cur, res.state.overrides)
            saveOverrides(merged)
            return merged
          })
        }
      })
      .catch(() => {})
  }

  const handlePrimaryAction = (item: SessionBoardItem): void => {
    if (item.isLive && item.tabId) {
      onClose()
      onFocusSession(item.tabId)
      return
    }
    if (item.cwd && item.sessionId) {
      onClose()
      onResumeSession(item, { newTab: false })
      return
    }
    setSelectedKey(item.key)
  }

  // Ulanzi D200 Deck Bridge 연동: 보드 현황 브로드캐스트 + 원격 뷰/필터/완료 토글 수신
  const deckSetItemStateRef = useRef(setItemState)
  deckSetItemStateRef.current = setItemState
  const deckAllItemsRef = useRef(allItems)
  deckAllItemsRef.current = allItems

  useEffect(() => {
    const detail = buildDeckBoardSnapshot(scopedItems, summary, true, view, quickFilter, cachedWorkLogDays !== null)
    window.dispatchEvent(new CustomEvent<DeckBoardSnapshot>(DECK_BOARD_STATE_EVENT, { detail }))
  }, [scopedItems, view, quickFilter, summary])

  useEffect(() => {
    const onControl = (event: Event): void => {
      const detail = (event as CustomEvent<DeckBoardControlDetail>).detail
      if (!detail) return
      if (detail.view) setView(detail.view)
      if (detail.quickFilter) setQuickFilter(detail.quickFilter)
      const target = detail.toggleDone
      if (target) {
        // 카드가 작업 기록에서 실시간 탭으로 바뀌거나 아직 로드 중이어도 덱의 식별자를 보존한다.
        const hit = deckAllItemsRef.current.find((item) => item.overrideKey === target.overrideKey)
        if (hit && (hit.lane === 'running' || (target.lastTs != null && hit.lastTs !== target.lastTs))) {
          event.preventDefault()
          return
        }
        deckSetItemStateRef.current(hit ?? target, target.done ? 'done' : 'review')
        event.preventDefault()
      }
    }
    window.addEventListener(DECK_BOARD_CONTROL_EVENT, onControl)
    return () => window.removeEventListener(DECK_BOARD_CONTROL_EVENT, onControl)
  }, [])

  return (
    <section className="session-board" aria-label="세션 보드">
      <header className="sb-header">
        <div className="sb-header-left">
          <b className="sb-brand">legal-terminal</b>
          <button
            type="button"
            className="sb-btn sb-back-btn"
            aria-label="작업 공간으로 돌아가기"
            onClick={onClose}
          >
            ← 작업 공간
          </button>
          <nav className="sb-view-tabs" aria-label="세션 보드 보기">
            {(
              [
                ['kanban', '상태별 보드'],
                ['cases', '사건별 보기'],
                ['timeline', '날짜별 기록']
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={view === key}
                className={view === key ? 'active' : ''}
                onClick={() => setView(key)}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="sb-header-right">
          {view !== 'timeline' && (
            <div className="sb-period-group" role="group" aria-label="조회 기간">
              {(
                [
                  ['today', '오늘'],
                  ['week', '7일'],
                  ['month', '30일']
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={period === key}
                  className={period === key ? 'active' : ''}
                  onClick={() => setPeriod(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="sb-btn"
            disabled={refreshing}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            {refreshing ? '동기화 중…' : '새로고침'}
          </button>
          <button
            type="button"
            className="sb-btn sb-btn-primary"
            onClick={() => setNewSessionOpen(true)}
          >
            ＋ 새 세션
          </button>
        </div>
      </header>

      {view === 'timeline' ? (
        <div className="sb-timeline-wrap" ref={timelineWrapRef} onScroll={onTimelineScroll}>
          <WorkLogView
            full
            refreshNonce={refreshNonce}
            sshProfiles={sshProfiles}
            onResume={(entry, options) => {
              if (!entry.cwd) return
              onClose()
              onResumeSession(
                {
                  key: `log:${entry.profileId ?? 'local'}:${entry.sessionId}`,
                  overrideKey: `session:${entry.profileId ?? 'local'}:${entry.sessionId}`,
                  lane: 'done',
                  isLive: false,
                  sessionId: entry.sessionId,
                  title: entry.title || entry.firstText || '',
                  caseKey: '',
                  caseLabel: [entry.caseNumber, entry.caseName].filter(Boolean).join(' · ') || entry.folderName || '',
                  cwd: entry.cwd,
                  profileId: entry.profileId,
                  sshLabel: entry.sshLabel,
                  originDevice: entry.originDevice,
                  provider: entry.provider,
                  isGeneralChat: false,
                  statusBadge: '',
                  statusTone: 'done',
                  attention: false,
                  manuallyCompleted: false,
                  lastTs: entry.lastTs,
                  count: entry.count,
                  files: entry.files ?? [],
                  workLogItem: entry
                },
                options
              )
            }}
            onOpenFile={(path, entry) => onOpenFile(path, entry.profileId)}
          />
        </div>
      ) : (
        <div className="sb-body">
          <div className="sb-stats" role="group" aria-label="세션 요약">
            <button
              type="button"
              className={`sb-stat${quickFilter === 'running' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'running'}
              onClick={() => setQuickFilter((v) => (v === 'running' ? 'all' : 'running'))}
            >
              <strong className="sb-stat-running">{summary.runningCount}</strong>
              <span>진행 중 (AI 작업 중)</span>
            </button>
            <button
              type="button"
              className={`sb-stat${quickFilter === 'review' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'review'}
              onClick={() => setQuickFilter((v) => (v === 'review' ? 'all' : 'review'))}
            >
              <strong className="sb-stat-attention">{summary.reviewCount}</strong>
              <span>확인 필요</span>
            </button>
            <button
              type="button"
              className={`sb-stat${quickFilter === 'done' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'done'}
              onClick={() => setQuickFilter((v) => (v === 'done' ? 'all' : 'done'))}
            >
              <strong className="sb-stat-done">{summary.doneCount}</strong>
              <span>완료 ({period === 'today' ? '오늘' : period === 'week' ? '7일' : '30일'})</span>
            </button>
          </div>

          <div className="sb-toolbar">
            <select className="sb-case-select" aria-label="AI 제공자" value={provider} onChange={(e) => setProvider(e.target.value)}>
              {sessionProviderOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
            <div className="sb-search-group">
              <select aria-label="검색 범위" value={titleOnly ? 'title' : 'all'} onChange={(e) => setTitleOnly(e.target.value === 'title')}>
                <option value="all">통합 검색</option>
                <option value="title">제목만</option>
              </select>
              <input
                type="search"
                className="sb-search"
                aria-label={titleOnly ? '세션 제목 검색' : '세션 검색'}
                placeholder={titleOnly ? '세션 제목 검색' : '세션 제목·사건·당사자·요약·파일·서버'}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="sb-source-chips" role="group" aria-label="세션 출처 필터">
              {(
                [
                  ['all', '전체'],
                  ['live', '열린 탭'],
                  ['local', '로컬'],
                  ['ssh', '원격 SSH'],
                  ['android', '모바일']
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`sb-chip${sourceFilter === key ? ' active' : ''}`}
                  aria-pressed={sourceFilter === key}
                  onClick={() => setSourceFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <select
              className="sb-case-select"
              aria-label="사건 필터"
              value={caseFilter}
              onChange={(e) => setCaseFilter(e.target.value)}
            >
              <option value="">전체 사건 ({caseOptions.length})</option>
              {caseOptions.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            {(quickFilter !== 'all' || sourceFilter !== 'all' || caseFilter || provider || titleOnly || query) && (
              <button
                type="button"
                className="sb-btn sb-btn-ghost"
                onClick={() => {
                  setQuickFilter('all')
                  setSourceFilter('all')
                  setProvider('')
                  setTitleOnly(false)
                  setCaseFilter('')
                  setQuery('')
                }}
              >
                필터 초기화
              </button>
            )}
            <span className="sb-count-note">
              표시 {filteredItems.length}건
              {summary.totalCostUsd > 0 ? ` · ${formatUsd(summary.totalCostUsd)}` : ''}
            </span>
          </div>

          {view === 'kanban' ? (
            <div className="sb-columns">
              {LANES.map((lane) => {
                const laneItems = filteredItems.filter((item) => item.lane === lane.key)
                const isDropTarget = lane.droppable && dropLane === lane.key && draggingKey !== null
                return (
                  <section
                    key={lane.key}
                    className={`sb-lane sb-lane-${lane.key}${isDropTarget ? ' is-drop-target' : ''}`}
                    aria-label={lane.title}
                    onDragOver={(e) => {
                      if (!lane.droppable || !draggingKey) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = 'move'
                      if (dropLane !== lane.key) setDropLane(lane.key)
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        if (dropLane === lane.key) setDropLane(null)
                      }
                    }}
                    onDrop={(e) => {
                      if (!lane.droppable) return
                      e.preventDefault()
                      const key = e.dataTransfer.getData('text/plain') || draggingKey
                      setDraggingKey(null)
                      setDropLane(null)
                      if (!key) return
                      const dragged = allItems.find((i) => i.key === key)
                      if (!dragged || dragged.lane === 'running' || dragged.lane === lane.key) return
                      if (lane.key === 'done' || lane.key === 'review') {
                        setItemState(dragged, lane.key)
                      }
                    }}
                  >
                    <header className="sb-lane-head">
                      <div className="sb-lane-title-wrap">
                        <h3>{lane.title}</h3>
                        <small>{lane.subtitle}</small>
                      </div>
                      <span className="sb-lane-count">{laneItems.length}</span>
                    </header>
                    <div
                      className="sb-lane-scroll"
                      ref={(el) => {
                        laneScrollRefs.current[lane.key] = el
                      }}
                      onScroll={(e) => {
                        setSavedScroll(`session-board:lane:${lane.key}`, {
                          top: e.currentTarget.scrollTop,
                          left: e.currentTarget.scrollLeft
                        })
                      }}
                    >
                      {laneItems.length === 0 ? (
                        <div className="sb-lane-empty">{lane.empty}</div>
                      ) : (
                        laneItems.map((item) => (
                          <SessionCard
                            key={item.key}
                            item={item}
                            onSelect={() => setSelectedKey(item.key)}
                            onPrimaryAction={() => handlePrimaryAction(item)}
                            onToggleDone={(state) => setItemState(item, state)}
                            onDragStart={() => setDraggingKey(item.key)}
                            onDragEnd={() => {
                              setDraggingKey(null)
                              setDropLane(null)
                            }}
                          />
                        ))
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
          ) : (
            <div className="sb-cases-view" ref={casesViewRef} onScroll={onCasesViewScroll}>
              {caseGroups.length === 0 ? (
                <div className="sb-empty-state">
                  <p>조건에 맞는 세션 작업이 없습니다.</p>
                  <button type="button" className="sb-btn sb-btn-primary" onClick={() => setNewSessionOpen(true)}>
                    ＋ 새 세션 시작
                  </button>
                </div>
              ) : (
                caseGroups.map((group) => {
                  const collapsed = !!collapsedCases[group.caseKey]
                  return (
                    <section key={group.caseKey} className="sb-case-group">
                      <button
                        type="button"
                        className="sb-case-group-head"
                        aria-expanded={!collapsed}
                        onClick={() =>
                          setCollapsedCases((prev) => ({ ...prev, [group.caseKey]: !prev[group.caseKey] }))
                        }
                      >
                        <span className="sb-case-group-title">
                          {collapsed ? '▸' : '▾'} {group.caseLabel}
                        </span>
                        <span className="sb-case-group-badges">
                          {group.runningCount > 0 && <em className="tone-running">진행 {group.runningCount}</em>}
                          {group.reviewCount > 0 && <em className="tone-attention">확인 {group.reviewCount}</em>}
                          {group.doneCount > 0 && <em className="tone-done">완료 {group.doneCount}</em>}
                        </span>
                      </button>
                      {!collapsed && (
                        <div className="sb-case-grid">
                          {group.items.map((item) => (
                            <SessionCard
                              key={item.key}
                              item={item}
                              onSelect={() => setSelectedKey(item.key)}
                              onPrimaryAction={() => handlePrimaryAction(item)}
                              onToggleDone={(state) => setItemState(item, state)}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  )
                })
              )}
            </div>
          )}
        </div>
      )}

      {selectedItem && (
        <SessionDetailDialog
          item={selectedItem}
          sshProfiles={sshProfiles}
          onClose={() => setSelectedKey(null)}
          onFocusSession={onFocusSession}
          onCloseSession={onCloseSession}
          onResumeSession={onResumeSession}
          onOpenFile={onOpenFile}
          onToggleDone={(state) => setItemState(selectedItem, state)}
        />
      )}

      {newSessionOpen && (
        <NewSessionDialog
          onClose={() => setNewSessionOpen(false)}
          onStartGeneralChat={onStartGeneralChat}
          onOpenCase={onOpenCase}
          onOpenFolder={onOpenFolder}
        />
      )}
    </section>
  )
}
