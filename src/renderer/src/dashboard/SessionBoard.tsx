import { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSessionBoardItems,
  filterSessionBoardItems,
  groupSessionBoardByCase,
  summarizeSessionBoard,
  type LiveSessionSnapshot,
  type SessionBoardItem,
  type SessionBoardLane,
  type SessionBoardPeriod,
  type SessionBoardQuickFilter,
  type SessionBoardSourceFilter,
  type SessionBoardView
} from '../../../shared/sessionBoard'
import type { JsCase, SessionTranscript, SshConn, SshProfile, WorkLogDay } from '../env'
import WorkLogView from './WorkLogView'
import './SessionBoard.css'

export interface SessionBoardProps {
  initialView?: SessionBoardView
  liveSessions: LiveSessionSnapshot[]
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

const LANES: { key: SessionBoardLane; title: string; empty: string }[] = [
  { key: 'running', title: '진행 중', empty: '현재 실행 중인 세션이 없습니다.' },
  { key: 'attention', title: '확인 · 답변 필요', empty: '확인이 필요한 세션이 없습니다.' },
  { key: 'open', title: '열린 세션', empty: '대기 중인 열린 세션이 없습니다.' },
  { key: 'done', title: '완료', empty: '완료된 최근 세션이 없습니다.' }
]

const PERIOD_DAYS: Record<SessionBoardPeriod, number> = {
  today: 2,
  week: 7,
  month: 30
}

// 보드를 닫았다 다시 열어도 즉시 표시되도록 마지막 조회 결과를 메모리에 유지한다.
let cachedWorkLogDays: WorkLogDay[] | null = null
let cachedWindowDays = 0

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
  onPrimaryAction
}: {
  item: SessionBoardItem
  onSelect: () => void
  onPrimaryAction: () => void
}): JSX.Element {
  return (
    <article
      className={`sb-card sb-tone-${item.statusTone}${item.isLive ? ' is-live' : ''}${item.attention ? ' needs-attention' : ''}`}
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
          {item.isLive && <i className={`sb-dot${item.statusTone === 'running' ? ' pulse' : ''}`} aria-hidden="true" />}
          {item.statusBadge}
        </span>
        {item.isLive && <span className="sb-pill sb-pill-live">실시간</span>}
        {item.sshLabel && <span className="sb-pill sb-pill-ssh">SSH · {item.sshLabel}</span>}
        {item.originDevice === 'android' && <span className="sb-pill sb-pill-mobile">모바일</span>}
        {item.isGeneralChat && !item.sshLabel && <span className="sb-pill">일반 질문</span>}
      </div>

      <div className="sb-card-case" title={item.cwd || item.caseLabel}>
        {item.caseLabel}
      </div>
      <div className="sb-card-title">{item.title}</div>
      {(item.summary || item.firstText) && (
        <p className="sb-card-summary">{item.summary || item.firstText}</p>
      )}
      {item.statusReason && <div className="sb-card-reason">{item.statusReason}</div>}

      <div className="sb-card-foot">
        <div className="sb-card-meta">
          <span>{formatRelativeTime(item.lastTs)}</span>
          {item.files.length > 0 && <span>파일 {item.files.length}</span>}
          {item.costUsd !== undefined && item.costUsd > 0 && <span>{formatUsd(item.costUsd)}</span>}
        </div>
        <button
          type="button"
          className={`sb-card-jump${item.isLive ? ' primary' : ''}`}
          onClick={(e) => {
            e.stopPropagation()
            onPrimaryAction()
          }}
        >
          {item.isLive ? '세션 열기 ↗' : '이어하기 ↗'}
        </button>
      </div>
    </article>
  )
}

function SessionDetailDialog({
  item,
  sshProfiles,
  onClose,
  onFocusSession,
  onCloseSession,
  onResumeSession,
  onOpenFile
}: {
  item: SessionBoardItem
  sshProfiles: SshProfile[]
  onClose: () => void
  onFocusSession: (tabId: string) => void
  onCloseSession?: (tabId: string) => void
  onResumeSession: (item: SessionBoardItem, options?: { newTab?: boolean }) => void
  onOpenFile: (path: string, profileId?: string) => void
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const [transcript, setTranscript] = useState<SessionTranscript | null>(null)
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
    if (!item.sessionId || !window.lt?.sessions?.transcript) {
      setTranscript(null)
      return
    }
    let alive = true
    setLoadingTranscript(true)
    const ssh = profileToSsh(sshProfiles.find((p) => p.id === item.profileId))
    void window.lt.sessions
      .transcript(item.sessionId, ssh)
      .then((res) => {
        if (alive) setTranscript(res)
      })
      .catch(() => {
        if (alive) setTranscript(null)
      })
      .finally(() => {
        if (alive) setLoadingTranscript(false)
      })
    return () => {
      alive = false
    }
  }, [item.sessionId, item.profileId, sshProfiles])

  const previewMessages = useMemo(() => {
    const msgs = transcript?.messages ?? []
    return msgs.slice(-6)
  }, [transcript])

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
              {item.isLive && <i className={`sb-dot${item.statusTone === 'running' ? ' pulse' : ''}`} />}
              {item.statusBadge}
            </span>
            {item.isLive && <span className="sb-pill sb-pill-live">실시간 열린 세션</span>}
            {item.sshLabel && <span className="sb-pill sb-pill-ssh">SSH · {item.sshLabel}</span>}
            {item.originDevice === 'android' && <span className="sb-pill sb-pill-mobile">모바일</span>}
            {item.provider && <span className="sb-pill">{item.provider}</span>}
          </div>
          <h2>{item.title}</h2>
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
          {item.count > 0 && (
            <div>
              <span>지시 횟수</span>
              <strong>{item.count}회</strong>
            </div>
          )}
          {item.costUsd !== undefined && item.costUsd > 0 && (
            <div>
              <span>비용</span>
              <strong>{formatUsd(item.costUsd)}</strong>
            </div>
          )}
        </div>

        {(item.summary || item.firstText) && (
          <section className="sb-detail-section">
            <h3>작업 요약</h3>
            <p className="sb-detail-summary">{item.summary || item.firstText}</p>
            {item.statusReason && <p className="sb-card-reason">상태 사유: {item.statusReason}</p>}
          </section>
        )}

        {item.files.length > 0 && (
          <section className="sb-detail-section">
            <h3>작성 · 수정한 파일 ({item.files.length})</h3>
            <div className="sb-file-list">
              {item.files.map((f) => (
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
          {loadingTranscript && <p className="sb-muted">대화 기록을 불러오는 중…</p>}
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
                <div key={m.id} className={`sb-msg sb-msg-${m.role}`}>
                  <span className="sb-msg-role">{m.role === 'user' ? '지시' : 'AI'}</span>
                  <div className="sb-msg-text">{m.text.slice(0, 600)}{m.text.length > 600 ? '…' : ''}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <div className="sb-dialog-foot">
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
              {filteredCases.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="sb-case-pick-item"
                  onClick={() => {
                    onClose()
                    onOpenCase(c)
                  }}
                >
                  <strong>{[c.caseNumber, c.caseName].filter(Boolean).join(' · ') || '사건'}</strong>
                  <span>{c.court || ''}</span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </dialog>
  )
}

export default function SessionBoard({
  initialView = 'kanban',
  liveSessions,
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
  const [view, setView] = useState<SessionBoardView>(initialView)
  useEffect(() => {
    setView(initialView)
  }, [initialView])
  const [period, setPeriod] = useState<SessionBoardPeriod>('week')
  const [sourceFilter, setSourceFilter] = useState<SessionBoardSourceFilter>('all')
  const [quickFilter, setQuickFilter] = useState<SessionBoardQuickFilter>('all')
  const [caseFilter, setCaseFilter] = useState('')
  const [query, setQuery] = useState('')
  const [workLogDays, setWorkLogDays] = useState<WorkLogDay[]>(() => cachedWorkLogDays ?? [])
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [collapsedCases, setCollapsedCases] = useState<Record<string, boolean>>({})
  const [newSessionOpen, setNewSessionOpen] = useState(false)

  const requiredDays = PERIOD_DAYS[period]

  useEffect(() => {
    const api = window.lt?.sessions?.workLog
    if (!api) return
    let alive = true
    let settled = false
    const daysToFetch = Math.max(requiredDays, cachedWindowDays || 7)
    setRefreshing(true)
    if (!cachedWorkLogDays || cachedWindowDays < requiredDays) {
      api(daysToFetch, { quick: true })
        .then((res) => {
          if (!alive || settled) return
          cachedWorkLogDays = res
          cachedWindowDays = Math.max(cachedWindowDays, daysToFetch)
          setWorkLogDays(res)
        })
        .catch(() => {})
    }
    api(daysToFetch)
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
        if (alive) setRefreshing(false)
      })
    return () => {
      alive = false
    }
  }, [requiredDays, refreshNonce])

  const allItems = useMemo(
    () => buildSessionBoardItems(liveSessions, workLogDays, period),
    [liveSessions, workLogDays, period]
  )

  const summary = useMemo(() => summarizeSessionBoard(allItems), [allItems])

  const caseOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const item of allItems) {
      if (!map.has(item.caseKey)) map.set(item.caseKey, item.caseLabel)
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1], 'ko'))
  }, [allItems])

  const filteredItems = useMemo(
    () =>
      filterSessionBoardItems(allItems, {
        query,
        source: sourceFilter,
        caseKey: caseFilter || undefined,
        quickFilter
      }),
    [allItems, query, sourceFilter, caseFilter, quickFilter]
  )

  const caseGroups = useMemo(() => groupSessionBoardByCase(filteredItems), [filteredItems])

  const selectedItem = useMemo(
    () => (selectedKey ? allItems.find((i) => i.key === selectedKey) ?? null : null),
    [allItems, selectedKey]
  )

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
        <div className="sb-timeline-wrap">
          <WorkLogView
            full
            sshProfiles={sshProfiles}
            onResume={(entry, options) => {
              if (!entry.cwd) return
              onClose()
              onResumeSession(
                {
                  key: `log:${entry.profileId ?? 'local'}:${entry.sessionId}`,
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
                  isGeneralChat: false,
                  statusBadge: '',
                  statusTone: 'done',
                  attention: false,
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
              className={`sb-stat${quickFilter === 'live' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'live'}
              onClick={() => setQuickFilter((v) => (v === 'live' ? 'all' : 'live'))}
            >
              <strong className="sb-stat-live">{summary.liveCount}</strong>
              <span>실시간 열린 세션</span>
            </button>
            <button
              type="button"
              className={`sb-stat${quickFilter === 'running' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'running'}
              onClick={() => setQuickFilter((v) => (v === 'running' ? 'all' : 'running'))}
            >
              <strong className="sb-stat-running">{summary.runningCount}</strong>
              <span>진행 중</span>
            </button>
            <button
              type="button"
              className={`sb-stat${quickFilter === 'attention' ? ' active' : ''}`}
              aria-pressed={quickFilter === 'attention'}
              onClick={() => setQuickFilter((v) => (v === 'attention' ? 'all' : 'attention'))}
            >
              <strong className="sb-stat-attention">{summary.attentionCount}</strong>
              <span>확인 · 답변 필요</span>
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
            <input
              type="search"
              className="sb-search"
              aria-label="세션 검색"
              placeholder="사건명·세션 제목·요약·파일·서버 검색"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="sb-source-chips" role="group" aria-label="세션 출처 필터">
              {(
                [
                  ['all', '전체'],
                  ['live', '● 실시간'],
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
            {(quickFilter !== 'all' || sourceFilter !== 'all' || caseFilter || query) && (
              <button
                type="button"
                className="sb-btn sb-btn-ghost"
                onClick={() => {
                  setQuickFilter('all')
                  setSourceFilter('all')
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
                return (
                  <section key={lane.key} className={`sb-lane sb-lane-${lane.key}`} aria-label={lane.title}>
                    <header className="sb-lane-head">
                      <h3>{lane.title}</h3>
                      <span className="sb-lane-count">{laneItems.length}</span>
                    </header>
                    <div className="sb-lane-scroll">
                      {laneItems.length === 0 ? (
                        <div className="sb-lane-empty">{lane.empty}</div>
                      ) : (
                        laneItems.map((item) => (
                          <SessionCard
                            key={item.key}
                            item={item}
                            onSelect={() => setSelectedKey(item.key)}
                            onPrimaryAction={() => handlePrimaryAction(item)}
                          />
                        ))
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
          ) : (
            <div className="sb-cases-view">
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
                          {group.attentionCount > 0 && <em className="tone-attention">확인 {group.attentionCount}</em>}
                          {group.liveCount > 0 && <em className="tone-live">실시간 {group.liveCount}</em>}
                          <em>전체 {group.items.length}건</em>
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
