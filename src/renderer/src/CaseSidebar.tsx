import { useEffect, useId, useRef, useState } from 'react'
import { useScrollMemory } from './utils/scrollMemory'
import type { SessionListEntry } from './env'
import { IconExplorer, IconNewFile, IconSync } from './icons/Icons'
import {
  expandSessionSearchLimit,
  matchesSearch,
  SESSION_SEARCH_MAX_LIMIT,
  SESSION_SEARCH_RECENT_LIMIT
} from './search/sessionSearch'
import './CaseSidebar.css'
import { recentSidebarTasks, type SessionVisit } from './sidebarNavigation'

export interface SidebarTask {
  id: string
  title: string
  mtime: number
  sessionId?: string
  originDevice?: 'android' | 'desktop'
  status?: string
  active?: boolean
}

export interface SidebarCase {
  id: string
  title: string
  participants?: string
  court?: string
  division?: string
  subtitle: string
  open: boolean
  openOrder?: number
  status?: string
  noticeCount: number
  active: boolean
  updatedAt: number
  historyKey?: string
  tasks: SidebarTask[]
  unavailable?: boolean
}

interface CaseSidebarProps {
  cases: SidebarCase[]
  sessionVisits: SessionVisit[]
  onRemoveRecent: (item: SidebarCase, task: SidebarTask) => void
  onReorderCase: (from: string, to: string) => void
  onOpenCase: (id: string) => void
  onOpenTask: (caseId: string, task: SidebarTask) => void
  onNewTask: (caseId: string) => void
  onAddCase: () => void
  attentionOnly: boolean
  onAttentionOnlyChange: (value: boolean) => void
  noticeCount: number
  onNextAttention: () => void
  onAcknowledgeAllAttention: () => void
  onManageCase: (id: string, x: number, y: number) => void
  loadSessions: (caseId: string, limit: number, refresh: boolean) => Promise<SessionListEntry[]>
}

const PERIOD_KEY = 'lt:case-sidebar-days'
const DAY_MS = 24 * 60 * 60 * 1000
let savedSidebarSearch = ''
let savedVisibleCases = 6
let savedVisibleSessions = 8

function readPeriod(): number {
  try {
    const value = Number(localStorage.getItem(PERIOD_KEY))
    return [7, 14, 30].includes(value) ? value : 7
  } catch {
    return 7
  }
}

function CaseGroup({
  item,
  days,
  onOpenCase,
  onOpenTask,
  onNewTask,
  onManageCase,
  loadSessions,
  onReorderCase,
  previousCaseId,
  nextCaseId
}: Pick<CaseSidebarProps, 'onOpenCase' | 'onOpenTask' | 'onNewTask' | 'onManageCase' | 'loadSessions' | 'onReorderCase'> & {
  item: SidebarCase
  days: number
  previousCaseId?: string
  nextCaseId?: string
}): JSX.Element {
  const listId = useId()
  const [expanded, setExpanded] = useState(false)
  const [sessions, setSessions] = useState<SessionListEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [limit, setLimit] = useState(SESSION_SEARCH_RECENT_LIMIT)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [visibleCount, setVisibleCount] = useState(5)
  const [showOlder, setShowOlder] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [dragOver, setDragOver] = useState(false)
  const wasActive = useRef(item.active)
  const handledRefresh = useRef(0)
  const loader = useRef(loadSessions)
  loader.current = loadSessions

  useEffect(() => {
    if (item.active && !wasActive.current) setExpanded(true)
    wasActive.current = item.active
  }, [item.active])

  useEffect(() => {
    setVisibleCount(5)
    setShowOlder(false)
  }, [days])

  useEffect(() => {
    if (!expanded || item.unavailable) return
    let cancelled = false
    let pending = false
    const load = async (refresh: boolean): Promise<void> => {
      if (pending) return
      pending = true
      setLoading(true)
      setError(false)
      try {
        const result = await loader.current(item.id, limit, refresh)
        if (!cancelled) {
          setSessions(result)
          setHasLoaded(true)
          setNow(Date.now())
        }
      } catch {
        if (!cancelled) setError(true)
      } finally {
        pending = false
        if (!cancelled) setLoading(false)
      }
    }
    const forceRefresh = refreshVersion !== handledRefresh.current
    handledRefresh.current = refreshVersion
    void load(forceRefresh)
    const onFocus = (): void => {
      if (document.visibilityState === 'visible') void load(false)
    }
    window.addEventListener('focus', onFocus)
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void load(false)
    }, 60_000)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      window.clearInterval(timer)
    }
  }, [expanded, item.id, item.unavailable, limit, refreshVersion])

  const openSessionIds = new Set(item.tasks.map((task) => task.sessionId).filter(Boolean))
  const seen = new Set<string>()
  const history: SidebarTask[] = sessions
    .filter((session) => {
      if (openSessionIds.has(session.sessionId) || seen.has(session.sessionId)) return false
      seen.add(session.sessionId)
      return true
    })
    .map((session) => ({
      id: `session:${session.sessionId}`,
      sessionId: session.sessionId,
      originDevice: session.originDevice,
      title: session.transcriptTitle || session.title || '이름 없는 작업',
      mtime: session.mtime
    }))
  const filteredHistory = history
    .filter((task) => showOlder || task.mtime >= now - days * DAY_MS)
    .sort((a, b) => b.mtime - a.mtime)
  const visibleTasks = [
    ...item.tasks.map((task) => ({
      ...task,
      originDevice: task.originDevice ?? sessions.find((session) => session.sessionId === task.sessionId)?.originDevice
    })),
    ...filteredHistory.slice(0, Math.max(0, visibleCount - item.tasks.length))
  ].sort((a, b) => b.mtime - a.mtime)
  const canLoadMore = sessions.length >= limit && limit < SESSION_SEARCH_MAX_LIMIT
  const hasMore = item.tasks.length + filteredHistory.length > visibleTasks.length || (!showOlder && history.some((task) => task.mtime < now - days * DAY_MS)) || canLoadMore

  const showMore = (): void => {
    const nextCount = visibleTasks.length + 5
    setShowOlder(true)
    setVisibleCount(nextCount)
    if (item.tasks.length + history.length < nextCount && canLoadMore) {
      setLimit(expandSessionSearchLimit(limit))
    }
  }

  return (
    <section className={`case-sidebar-group${item.active ? ' active' : ''}${dragOver ? ' drag-over' : ''}`} data-case-id={item.id} data-open={item.open}>
      <div className="case-sidebar-case-row">
        <button
          type="button"
          className="case-sidebar-toggle"
          aria-label={`${item.title} 작업 ${expanded ? '접기' : '펼치기'}`}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((value) => !value)}
        >
          <span aria-hidden="true">{expanded ? '⌄' : '›'}</span>
        </button>
        <button
          type="button"
          className={`case-sidebar-case${item.active ? ' active' : ''}`}
          title={[item.title, item.participants, item.court, item.division, item.status, item.subtitle, item.open ? '드래그 또는 Alt+↑/↓로 순서 변경' : undefined].filter(Boolean).join('\n')}
          aria-current={item.active ? 'page' : undefined}
          draggable={item.open}
          aria-keyshortcuts={item.open ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
          onDragStart={(event) => {
            if (!item.open) return
            event.stopPropagation()
            event.dataTransfer.setData('application/x-lt-case-tab', item.id)
            event.dataTransfer.effectAllowed = 'move'
          }}
          onDragOver={(event) => {
            if (!item.open || !event.dataTransfer.types.includes('application/x-lt-case-tab')) return
            event.preventDefault()
            event.stopPropagation()
            event.dataTransfer.dropEffect = 'move'
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDragEnd={() => setDragOver(false)}
          onDrop={(event) => {
            setDragOver(false)
            if (!item.open || !event.dataTransfer.types.includes('application/x-lt-case-tab')) return
            event.preventDefault()
            event.stopPropagation()
            onReorderCase(event.dataTransfer.getData('application/x-lt-case-tab'), item.id)
          }}
          onKeyDown={(event) => {
            if (!item.open || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
            event.preventDefault()
            event.stopPropagation()
            const target = event.key === 'ArrowUp' ? previousCaseId : nextCaseId
            if (target) onReorderCase(item.id, target)
          }}
          onClick={() => { setExpanded(true); onOpenCase(item.id) }}
          onContextMenu={item.open ? (event) => {
            event.preventDefault()
            onManageCase(item.id, event.clientX, event.clientY)
          } : undefined}
        >
          <IconExplorer size={16} />
          <span className="case-sidebar-case-text">
            <span className="case-sidebar-case-title">{item.title}</span>
            {item.participants && <span className="case-sidebar-case-participants">{item.participants}</span>}
            {item.open && (
              <span className={`case-sidebar-case-status${item.noticeCount ? ' has-notice' : ''}`}>
                열림{item.status ? ` · ${item.status}` : ''}
              </span>
            )}
          </span>
        </button>
        {item.open && (
          <button
            type="button"
            className="case-sidebar-manage"
            title="사건 관리"
            aria-label={`${item.title} 사건 관리`}
            aria-haspopup="menu"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              onManageCase(item.id, rect.left, rect.bottom)
            }}
          >
            ⋯
          </button>
        )}
        <button
          type="button"
          className="case-sidebar-new-task"
          title="새 작업"
          aria-label={`${item.title} 새 작업`}
          disabled={item.unavailable}
          onClick={() => { setExpanded(true); onNewTask(item.id) }}
        >
          <IconNewFile size={15} />
        </button>
      </div>
      {expanded && (
        <div id={listId} className="case-sidebar-tasks" aria-label={`${item.title} 작업`}>
          {visibleTasks.map((task) => (
            <button
              key={task.id}
              type="button"
              className={`case-sidebar-task${task.active ? ' active' : ''}`}
              title={`${task.title}${task.status ? ` · ${task.status}` : ''}`}
              aria-current={task.active ? 'page' : undefined}
              onClick={() => onOpenTask(item.id, task)}
            >
              <span className="case-sidebar-task-title">{task.title}</span>
              {task.originDevice === 'android' && <span className="case-sidebar-task-origin" title="폰에서 시작한 작업">폰</span>}
              {task.status && <span className="case-sidebar-task-status">{task.status}</span>}
            </button>
          ))}
          {item.unavailable ? (
            <p className="case-sidebar-message">SSH에 연결하면 이전 작업을 볼 수 있습니다.</p>
          ) : error ? (
            <div className="case-sidebar-message" role="status">
              작업을 불러오지 못했습니다.
              <button type="button" className="case-sidebar-retry" disabled={loading} onClick={() => setRefreshVersion((value) => value + 1)}>다시 시도</button>
            </div>
          ) : loading && !hasLoaded ? (
            <p className="case-sidebar-message" role="status">작업 불러오는 중…</p>
          ) : visibleTasks.length === 0 ? (
            <p className="case-sidebar-message">{showOlder ? '저장된 작업이 없습니다.' : `최근 ${days}일 동안의 작업이 없습니다.`}</p>
          ) : null}
          {!item.unavailable && (
            <div className="case-sidebar-task-actions">
              {hasMore && (
                <button type="button" className="case-sidebar-more-tasks" disabled={loading} onClick={showMore}>
                  더 보기
                </button>
              )}
              {showOlder && (
                <button type="button" className="case-sidebar-recent-only" onClick={() => { setShowOlder(false); setVisibleCount(5) }}>
                  최근 작업만
                </button>
              )}
              <button
                type="button"
                className="case-sidebar-refresh"
                title="작업 새로고침"
                aria-label="작업 새로고침"
                disabled={loading}
                onClick={() => setRefreshVersion((value) => value + 1)}
              >
                <IconSync size={13} />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export default function CaseSidebar({ cases, sessionVisits, onRemoveRecent, onAddCase, attentionOnly, onAttentionOnlyChange, noticeCount, onNextAttention, onAcknowledgeAllAttention, ...callbacks }: CaseSidebarProps): JSX.Element {
  const [days, setDays] = useState(readPeriod)
  const [visibleCases, setVisibleCasesState] = useState(() => savedVisibleCases)
  const setVisibleCases = (next: number | ((prev: number) => number)): void => {
    setVisibleCasesState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next
      savedVisibleCases = value
      return value
    })
  }
  const [search, setSearchState] = useState(() => savedSidebarSearch)
  const setSearch = (next: string): void => {
    savedSidebarSearch = next
    setSearchState(next)
  }
  const [visibleSessions, setVisibleSessionsState] = useState(() => savedVisibleSessions)
  const setVisibleSessions = (next: number | ((prev: number) => number)): void => {
    setVisibleSessionsState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next
      savedVisibleSessions = value
      return value
    })
  }
  const listRef = useRef<HTMLDivElement | null>(null)
  const recentListRef = useRef<HTMLDivElement | null>(null)
  const { onScroll: onListScroll } = useScrollMemory(listRef, 'case-sidebar:list', {
    contentSignature: cases.length > 0 ? 1 : 0
  })
  const { onScroll: onRecentListScroll } = useScrollMemory(recentListRef, 'case-sidebar:recent', {
    contentSignature: sessionVisits.length > 0 ? 1 : 0
  })
  const orderedCases = cases
    .filter((item) => !attentionOnly || item.noticeCount > 0)
    .filter((item) => matchesSearch([item.title, item.participants, item.court, item.division, item.subtitle], search))
    .sort((a, b) => Number(b.open) - Number(a.open) ||
      (a.open && b.open ? (a.openOrder ?? 0) - (b.openOrder ?? 0) : b.updatedAt - a.updatedAt))
  const count = Math.max(visibleCases, orderedCases.filter((item) => item.open).length)
  const recentTasks = recentSidebarTasks(cases, sessionVisits)
    .filter(({ item, task }) => (!attentionOnly || task.status === '새 답변' || task.status === '확인 대기' || task.status === '확인 필요') &&
      matchesSearch([task.title, item.title, item.participants, item.court, item.division, item.subtitle], search))

  return (
    <nav id="case-sidebar" className="case-sidebar" aria-label="사건별 작업">
      <div className="case-sidebar-heading">
        <span>사건별 작업</span>
        <select
          aria-label="최근 작업 기간"
          value={days}
          onChange={(event) => {
            const value = Number(event.target.value)
            setDays(value)
            try { localStorage.setItem(PERIOD_KEY, String(value)) } catch { /* 기간은 현재 창에서 유지합니다. */ }
          }}
        >
          {[7, 14, 30].map((value) => <option key={value} value={value}>최근 {value}일</option>)}
        </select>
      </div>
      <input
        type="search"
        className="case-sidebar-search"
        aria-label="사건별 작업 검색"
        placeholder="사건·당사자·재판부 검색"
        title="사건번호·사건명·당사자·법원·재판부·폴더명 검색"
        autoComplete="off"
        spellCheck={false}
        value={search}
        onChange={(event) => { setSearch(event.target.value); setVisibleCases(6) }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            setSearch('')
          }
        }}
      />
      <div className="case-sidebar-filter">
        <label>
          <input type="checkbox" checked={attentionOnly} onChange={(event) => onAttentionOnlyChange(event.target.checked)} />
          확인 필요만{noticeCount > 0 ? ` (${noticeCount})` : ''}
        </label>
        <div className="case-sidebar-filter-actions">
          <button type="button" disabled={noticeCount === 0} onClick={onNextAttention}>
            다음 확인 →
          </button>
          <button
            type="button"
            className="case-sidebar-ack-all"
            disabled={noticeCount === 0}
            title="확인이 필요한 작업을 모두 확인 처리합니다"
            onClick={onAcknowledgeAllAttention}
          >
            모두 확인
          </button>
        </div>
      </div>
      <div className="case-sidebar-list" ref={listRef} onScroll={onListScroll}>
        {orderedCases.slice(0, count).map((item, index) => <CaseGroup key={`${item.id}:${item.historyKey ?? ''}`} item={item} days={days}
          previousCaseId={orderedCases[index - 1]?.open ? orderedCases[index - 1].id : undefined}
          nextCaseId={orderedCases[index + 1]?.open ? orderedCases[index + 1].id : undefined} {...callbacks} />)}
        {orderedCases.length === 0 && <p className="case-sidebar-empty" role="status">{search.trim() ? (attentionOnly ? '확인이 필요한 사건 중 검색 결과가 없습니다.' : '검색 결과가 없습니다.') : attentionOnly ? '확인이 필요한 작업 없음' : '사건을 열면 최근 작업이 여기에 표시됩니다.'}</p>}
        {orderedCases.length > count && (
          <button type="button" className="case-sidebar-more-cases" onClick={() => setVisibleCases(count + 6)}>
            사건 더 보기
          </button>
        )}
      </div>
      <section className="case-sidebar-recent" aria-label="최근 세션">
        <div className="case-sidebar-heading" title="마지막으로 열어본 순서">최근 세션</div>
        <div className="case-sidebar-recent-list" ref={recentListRef} onScroll={onRecentListScroll}>
          {recentTasks.slice(0, visibleSessions).map(({ item, task }) => (
            <div className="case-sidebar-recent-row" key={`${item.id}:${task.id}`}>
              <button type="button"
                className={`case-sidebar-task case-sidebar-recent-task${task.active ? ' active' : ''}`}
                title={`${task.title} | ${[item.title, item.participants].filter(Boolean).join(' · ')}`}
                aria-current={task.active ? 'page' : undefined} disabled={item.unavailable}
                onClick={() => callbacks.onOpenTask(item.id, task)}>
                <span className="case-sidebar-task-title">{task.title}</span>
                <span className="case-sidebar-task-divider" aria-hidden="true">|</span>
                <span className="case-sidebar-task-case">{item.title}</span>
                {task.status && <span className="case-sidebar-task-status">{task.status}</span>}
              </button>
              <button type="button" className="case-sidebar-recent-remove"
                title="최근 세션 목록에서 삭제" aria-label={`${task.title} 최근 세션 목록에서 삭제`}
                onClick={() => onRemoveRecent(item, task)}>×</button>
            </div>
          ))}
          {recentTasks.length === 0 && <p className="case-sidebar-message">{search.trim() ? '검색 결과가 없습니다.' : '세션을 열면 여기에 표시됩니다.'}</p>}
          {recentTasks.length > visibleSessions && <button type="button" className="case-sidebar-more-tasks"
            onClick={() => setVisibleSessions((count) => count + 8)}>세션 더 보기</button>}
        </div>
      </section>
      <button type="button" className="case-sidebar-add-case" onClick={onAddCase}>
        <span aria-hidden="true">+</span> 사건 추가
      </button>
    </nav>
  )
}
