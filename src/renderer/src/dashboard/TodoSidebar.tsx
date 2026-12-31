import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { matchesSearch } from '../search/sessionSearch'
import { caseParties, useTodoCases } from './useTodoCases'
import { filterTodos, summarizeTodos, type TodoFilter } from '../../../shared/todoSummary'
import { buildCaseManagement, emptyCaseManagementUi } from '../../../shared/caseManagement'
import { todoFolderDisplayName, todoFolderGroupKey } from '../../../shared/todoFolder'
import type { TodoFolderLink } from '../env'
import type { TodoSnapshot } from './useTodoSnapshot'
import type { CaseManagementUiController } from './useCaseManagementUi'

let savedSidebarScrollTop = 0

interface Props {
  snapshot: TodoSnapshot
  caseUi?: CaseManagementUiController
  todoFolderLinks?: Record<string, TodoFolderLink>
  activeFilter: TodoFilter
  activeCaseId: string
  onSelectFilter: (filter: TodoFilter) => void
  onSelectCase: (caseId: string) => void
}

export default function TodoSidebar({
  snapshot,
  caseUi,
  todoFolderLinks = {},
  activeFilter,
  activeCaseId,
  onSelectFilter,
  onSelectCase
}: Props): JSX.Element {
  const [search, setSearch] = useState('')
  const casesById = useTodoCases(snapshot)
  const todos = snapshot.todos ?? []
  const counts = useMemo(() => summarizeTodos(todos), [todos])
  const focusCount = useMemo(() => {
    const model = buildCaseManagement([], todos, caseUi?.state?.ui ?? emptyCaseManagementUi())
    return model.focusTasks.length
  }, [todos, caseUi?.state?.ui])

  const groups = useMemo(() => {
    const open = filterTodos(todos, 'open')
    const overdueIds = new Set(filterTodos(todos, 'overdue').map((t) => t.id))
    const map = new Map<string, { id: string; label: string; detail: string; count: number; overdue: number }>()
    for (const todo of open) {
      const linkedFolder = todoFolderLinks[todo.id]
      const id = todo.caseId
        ? todo.caseId
        : linkedFolder
          ? todoFolderGroupKey(linkedFolder.path)
          : '__unlinked__'
      const linked = todo.caseId ? casesById.get(todo.caseId) : undefined
      const label = linked
        ? [linked.caseName, linked.caseNumber].filter(Boolean).join(' · ') || '사건명 미등록'
        : linkedFolder
          ? `📁 ${todoFolderDisplayName(linkedFolder)}`
          : '사건·폴더 미연결'
      const detail = linked ? [caseParties(linked), linked.court].filter(Boolean).join(' · ') : ''
      const cur = map.get(id) ?? { id, label, detail, count: 0, overdue: 0 }
      cur.count += 1
      if (overdueIds.has(todo.id)) cur.overdue += 1
      map.set(id, cur)
    }
    return [...map.values()].sort((a, b) => {
      if (a.id === '__unlinked__') return 1
      if (b.id === '__unlinked__') return -1
      return b.overdue - a.overdue || b.count - a.count || a.label.localeCompare(b.label, 'ko')
    })
  }, [todos, todoFolderLinks, casesById])
  const caseGroups = groups.filter((group) => matchesSearch([group.label, group.detail], search))

  const smartItems: { filter: TodoFilter; label: string; count: number; tone?: 'danger' | 'warn' | 'accent' }[] = [
    { filter: 'open', label: '전체 열린 할일', count: counts.openCount },
    { filter: 'overdue', label: '기한 도과', count: counts.overdueCount, tone: counts.overdueCount > 0 ? 'danger' : undefined },
    { filter: 'today', label: '오늘 마감', count: counts.todayCount, tone: counts.todayCount > 0 ? 'warn' : undefined },
    { filter: 'week', label: '이번 주 마감', count: counts.weekCount, tone: counts.weekCount > 0 ? 'accent' : undefined },
    { filter: 'review', label: '재확인 필요', count: counts.reviewCount, tone: counts.reviewCount > 0 ? 'warn' : undefined },
    { filter: 'waiting', label: '기다리는 중', count: counts.waitingCount },
    { filter: 'high', label: '중요도 높음', count: counts.highPriorityCount, tone: counts.highPriorityCount > 0 ? 'danger' : undefined },
    { filter: 'undated', label: '기한 없음', count: counts.undatedCount }
  ]

  const sidebarRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const reset = (): void => { savedSidebarScrollTop = 0; setSearch('') }
    window.addEventListener('lt-js-token-updated', reset)
    return () => window.removeEventListener('lt-js-token-updated', reset)
  }, [])
  useLayoutEffect(() => {
    const el = sidebarRef.current
    if (el && savedSidebarScrollTop > 0) el.scrollTop = savedSidebarScrollTop
  }, [])

  return (
    <div
      ref={sidebarRef}
      className="todo-sidebar"
      aria-label="할 일 필터 및 사건 목록"
      onScroll={(e) => { savedSidebarScrollTop = e.currentTarget.scrollTop }}
    >
      <div className="todo-sidebar-section">
        <div className="todo-sidebar-title">스마트 필터</div>
        <div className="todo-sidebar-list">
          {smartItems.map((item) => {
            const active = !activeCaseId && activeFilter === item.filter
            return (
              <button
                key={item.filter}
                type="button"
                className={`todo-sidebar-item${active ? ' active' : ''}${item.tone ? ` tone-${item.tone}` : ''}`}
                aria-pressed={active}
                onClick={() => onSelectFilter(item.filter)}
              >
                <span className="todo-sidebar-label">{item.label}</span>
                <span className="todo-sidebar-badge">{item.count}</span>
              </button>
            )
          })}
          {focusCount > 0 && (
            <div className="todo-sidebar-meta">오늘 선택 · {focusCount}건</div>
          )}
        </div>
      </div>

      <div className="todo-sidebar-section">
        <div className="todo-sidebar-title">
          <span>사건·폴더별 할일</span>
          {activeCaseId && (
            <button type="button" className="todo-sidebar-reset" onClick={() => onSelectCase('')}>
              전체
            </button>
          )}
        </div>
        <input
          type="search"
          className="todo-sidebar-search"
          aria-label="할일 사건·폴더 검색"
          placeholder="사건명·당사자명·번호·폴더 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {caseGroups.length === 0 ? (
          <p className="muted small pad">{search.trim() ? '일치하는 사건·폴더가 없습니다.' : '열린 할일이 없습니다.'}</p>
        ) : (
          <div className="todo-sidebar-list">
            {caseGroups.map((group) => {
              const isUnlinked = group.id === '__unlinked__'
              const active = !isUnlinked && activeCaseId === group.id
              return (
                <button
                  key={group.id}
                  type="button"
                  className={`todo-sidebar-item${active ? ' active' : ''}`}
                  title={[group.label, group.detail].filter(Boolean).join(' · ')}
                  disabled={isUnlinked}
                  aria-pressed={active}
                  onClick={() => {
                    if (!isUnlinked) onSelectCase(active ? '' : group.id)
                  }}
                >
                  <span className="todo-sidebar-label">
                    {group.overdue > 0 && <i className="todo-sidebar-dot" aria-label={`기한 도과 ${group.overdue}건`} />}
                    <span className="todo-sidebar-case">
                      <span>{group.label}</span>
                      {group.detail && <small>{group.detail}</small>}
                    </span>
                  </span>
                  <span className="todo-sidebar-badge">{group.count}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
