import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react'
import type { JsCase, JsParty, JsTodo, SshProfile, TaskRecurrence, TodoCapabilities, TodoFolderInput, TodoFolderLink } from '../env'
import CaseContextMenu, { type CaseContextMenuState } from './CaseContextMenu'
import {
  isTodoFolderGroupKey,
  parseTodoFolderRemote,
  sameTodoFolderPath,
  todoFolderDisplayName,
  todoFolderGroupKey,
  todoFolderLeafName,
  todoFolderPathFromGroupKey
} from '../../../shared/todoFolder'

import {
  addDaysKst,
  compareTodosBy,
  filterTodos,
  formatNextTaskNotice,
  kstDateKey,
  setTodoDate,
  todoDDay,
  todoTags,
  todoTimelineBucket,
  type TodoFilter,
  type TodoGroupMode,
  type TodoSortMode,
  type TodoTimelineBucket
} from '../../../shared/todoSummary'
import RecurrenceEditor, { RecurrenceBadge } from './RecurrenceEditor'
import { buildCaseManagement, emptyCaseManagementUi } from '../../../shared/caseManagement'
import type { TodoSnapshot as SharedTodoSnapshot } from './useTodoSnapshot'
import type { CaseManagementUiController } from './useCaseManagementUi'
import { TodoSnapshotState } from './TodoSummary'
import TodoStatusButtons, {
  EXIT_ANIMATION_MS,
  RESTORE_ANIMATION_MS,
  applyTodoStatusChange,
  hasKnownOpenChildren,
  type TodoButtonStatus
} from './TodoStatusButtons'
import TodoDetails, { ManualNextTodoDialog, QuickDateChips, TodoResolution } from './TodoDetails'
import CaseTaskReview from './CaseTaskReview'
import BulkTodoClosure from './BulkTodoClosure'

const FILTERS: { value: TodoFilter; label: string }[] = [
  { value: 'open', label: '전체 열린 할일' },
  { value: 'today', label: '오늘 마감' },
  { value: 'week', label: '이번 주' },
  { value: 'overdue', label: '기한 도과' },
  { value: 'review', label: '재확인 필요' },
  { value: 'waiting', label: '대기중' },
  { value: 'high', label: '중요도 높음' },
  { value: 'undated', label: '기한 없음' },
  { value: 'overdue30', label: '30일 이상 도과' },
  { value: 'undated60', label: '기한 없음·60일 이상' },
  { value: 'stale30', label: '진행중·30일 이상 미갱신' }
]

const STATUS_OPTIONS = [
  { value: 'open', label: '열린 할일' },
  { value: 'pending', label: '예정' },
  { value: 'in_progress', label: '진행중' },
  { value: 'completed', label: '완료' },
  { value: 'closed', label: '종료' },
  { value: 'all', label: '전체' }
]

const TIMELINE_BUCKETS: { key: TodoTimelineBucket; label: string }[] = [
  { key: 'overdue', label: '기한 도과' },
  { key: 'today', label: '오늘 마감' },
  { key: 'week', label: '이번 주 (7일 이내)' },
  { key: 'later', label: '추후 예정' },
  { key: 'undated', label: '기한 없음' }
]

function isImeComposing(e: KeyboardEvent<HTMLInputElement>): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

function shouldSubmitInput(e: KeyboardEvent<HTMLInputElement>): boolean {
  return e.key === 'Enter' && !isImeComposing(e)
}

function statusKo(status: string): string {
  return (
    {
      open: '예정',
      pending: '예정',
      in_progress: '진행중',
      done: '완료',
      completed: '완료',
      archived: '종료',
      closed: '종료'
    }[status] ?? status
  )
}

function priorityKo(priority?: string | null): string {
  if (!priority) return ''
  return { low: '낮음', normal: '보통', medium: '보통', high: '높음' }[priority] ?? priority
}

function fmtDate(value?: string | null): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  if (!value.includes('T')) return kstDateKey(value) || value
  return `${kstDateKey(value)} ${d.toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit' })}`
}

function namesFrom(value?: string | null): string[] {
  return (value ?? '')
    .split(/[,/]/)
    .map((name) => name.trim())
    .filter(Boolean)
}

function todoParties(todo: JsTodo): JsParty[] {
  const parties: JsParty[] = []
  for (const name of namesFrom(todo.client)) {
    parties.push({ role: 'client', position: null, party: { name, type: 'person' } })
  }
  for (const name of namesFrom(todo.opponent)) {
    parties.push({ role: 'opponent', position: null, party: { name, type: 'person' } })
  }
  if (parties.length === 0) {
    for (const name of namesFrom(todo.partyNames)) {
      parties.push({ role: 'client', position: null, party: { name, type: 'person' } })
    }
  }
  return parties
}

function todoToCase(todo: JsTodo): JsCase | null {
  const hasCase =
    !!todo.caseId ||
    !!todo.court ||
    !!todo.caseNumber ||
    !!todo.caseName ||
    !!todo.client ||
    !!todo.opponent ||
    !!todo.partyNames
  if (!hasCase) return null
  return {
    id: todo.caseId ?? '',
    court: todo.court ?? null,
    caseNumber: todo.caseNumber ?? null,
    caseName: todo.caseName ?? null,
    division: null,
    caseType: null,
    status: 'active',
    parties: todoParties(todo),
    hearings: []
  }
}

function todoCaseTitle(todo: JsTodo): string {
  return [todo.court, todo.caseNumber, todo.caseName, todo.partyNames ?? todo.client]
    .filter(Boolean)
    .join(' · ')
}

export interface PersistedTodoViewState {
  status: string
  history: { status: string; todos: JsTodo[] } | null
  todayCompleted: boolean
  search: string
  sortMode: TodoSortMode
  groupMode: TodoGroupMode
  assigneeFilter: string
  collapsed: Record<string, boolean>
  filterNonce: number
}

const EMPTY_TODO_FOLDER_LINKS: Record<string, TodoFolderLink> = {}
const EMPTY_SUGGESTED_FOLDERS: TodoFolderLink[] = []

function TodosDashboardContent({
  nonce = 0,
  onChanged,
  onOpenWorkspace,
  onOpenDefault,
  onOpenRemote,
  sshProfiles = [],
  defaultOpenProfileId,
  onPickRecords,
  onBrief,
  onOpenEvidenceFile,
  onSendToWorkBoard,
  caseUi,
  todoFolderLinks = EMPTY_TODO_FOLDER_LINKS,
  suggestedFolders = EMPTY_SUGGESTED_FOLDERS,
  onPickTodoFolder,
  onSetTodoFolder,
  onOpenFolderWorkspace,
  hideSnapshotState = false,
  snapshot,
  initialCaseId,
  onStartTask,
  onAskNextAction,
  initialFilter = 'open',
  filterNonce = 0,
  deckRequestRef,
  onFilterChange,
  onCaseFilterChange,
  viewStateRef
}: {
  initialCaseId?: string
  onStartTask?: (todo: JsTodo) => void | Promise<void>
  onAskNextAction?: (todo: JsTodo) => void
  onSendToWorkBoard?: (todo: JsTodo) => void
  caseUi?: CaseManagementUiController
  todoFolderLinks?: Record<string, TodoFolderLink>
  suggestedFolders?: TodoFolderLink[]
  onPickTodoFolder?: (opts?: { title?: string; currentPath?: string }) => Promise<TodoFolderLink | null>
  onSetTodoFolder?: (todoId: string, folder: TodoFolderInput | null) => Promise<boolean> | void
  onOpenFolderWorkspace?: (folder: TodoFolderLink, todo?: JsTodo) => void | Promise<void>
  hideSnapshotState?: boolean
  snapshot: SharedTodoSnapshot
  initialFilter?: TodoFilter
  filterNonce?: number
  deckRequestRef?: MutableRefObject<{ create?: boolean; todoId?: string } | null>
  onFilterChange?: (filter: TodoFilter) => void
  onCaseFilterChange?: (caseId: string) => void
  viewStateRef?: MutableRefObject<PersistedTodoViewState | null>
  nonce?: number
  onChanged?: () => void
  onOpenWorkspace?: (c: JsCase) => void
  onOpenDefault?: (c: JsCase) => void
  onOpenRemote?: (c: JsCase, profile: SshProfile) => void
  sshProfiles?: SshProfile[]
  defaultOpenProfileId?: string
  onPickRecords?: (c: JsCase) => void | Promise<void>
  onBrief?: (c: JsCase) => void
  onOpenEvidenceFile?: (path: string, label?: string) => void | Promise<void>
}): JSX.Element {
  const tokenReady = snapshot.hasToken
  const saved = viewStateRef?.current ?? null
  const nonceChangedOnMount = !saved || filterNonce !== saved.filterNonce
  const [history, setHistory] = useState<{ status: string; todos: JsTodo[] } | null>(() =>
    nonceChangedOnMount ? null : saved.history
  )
  const [err, setErr] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState(() => saved?.search ?? '')
  const [deckTarget, setDeckTarget] = useState<string>()
  const deckCard = useRef<HTMLFieldSetElement>(null)
  const [caseFilter, setCaseFilter] = useState(initialCaseId || '')
  useEffect(() => { setCaseFilter(initialCaseId || '') }, [initialCaseId, filterNonce])
  const [status, setStatus] = useState(() => (nonceChangedOnMount ? 'open' : saved.status))
  const [todayCompleted, setTodayCompleted] = useState(() => saved?.todayCompleted ?? false)
  const [filter, setFilter] = useState<TodoFilter>(initialFilter)
  const [sortMode, setSortMode] = useState<TodoSortMode>(() => saved?.sortMode ?? 'due')
  const [groupMode, setGroupMode] = useState<TodoGroupMode>(() => saved?.groupMode ?? 'case')
  const [assigneeFilter, setAssigneeFilter] = useState(() => saved?.assigneeFilter ?? '')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => saved?.collapsed ?? {})
  const lastFilterNonceRef = useRef(filterNonce)
  useEffect(() => {
    if (!viewStateRef) return
    viewStateRef.current = {
      status,
      history,
      todayCompleted,
      search,
      sortMode,
      groupMode,
      assigneeFilter,
      collapsed,
      filterNonce
    }
  }, [viewStateRef, status, history, todayCompleted, search, sortMode, groupMode, assigneeFilter, collapsed, filterNonce])
  const [capabilities, setCapabilities] = useState<TodoCapabilities | null>(null)
  const [availableCases, setAvailableCases] = useState<JsCase[]>([])
  const newTitleRef = useRef<HTMLInputElement>(null)
  const [newTitle, setNewTitle] = useState('')
  const [newCaseId, setNewCaseId] = useState(initialCaseId && !isTodoFolderGroupKey(initialCaseId) ? initialCaseId : '')
  const [newFolder, setNewFolder] = useState<TodoFolderLink | null>(() => {
    const path = initialCaseId ? todoFolderPathFromGroupKey(initialCaseId) : null
    return path ? { path, name: todoFolderLeafName(path) } : null
  })
  const [newDue, setNewDue] = useState(() => addDaysKst(0))
  const [newReview, setNewReview] = useState('')
  const [newPriority, setNewPriority] = useState('medium')
  const [newRecurrence, setNewRecurrence] = useState<TaskRecurrence | null>(null)
  const [newNotes, setNewNotes] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkDate, setBulkDate] = useState('')
  const [resolution, setResolution] = useState<{ todo: JsTodo; action: 'complete' | 'close'; stopRecurrence?: boolean } | null>(null)
  const [manualNext, setManualNext] = useState<JsTodo | null>(null)
  const [bulkTodos, setBulkTodos] = useState<JsTodo[] | null>(null)
  const [caseReview, setCaseReview] = useState<{ id: string; title: string } | null>(null)
  const [busyId, setBusyId] = useState('')
  const busyRef = useRef(false)
  const requestId = useRef(0)
  const [localOptimistic, setLocalOptimistic] = useState<
    Record<string, { status: string; opId: number; settledSource?: JsTodo[] | null }>
  >({})
  const [exitingTodos, setExitingTodos] = useState<Record<string, { fromStatus: string; status: string; opId: number }>>({})
  const [restoringTodos, setRestoringTodos] = useState<Record<string, number>>({})
  const [pendingTodoIds, setPendingTodoIds] = useState<Record<string, true>>({})
  const todoOpSeqRef = useRef(0)
  const pendingTodoOpsRef = useRef<Map<string, number>>(new Map())
  const exitCancelersRef = useRef<Map<string, () => void>>(new Map())
  const restoreTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const cancel of [...exitCancelersRef.current.values()]) cancel()
      for (const timer of restoreTimersRef.current.values()) clearTimeout(timer)
      exitCancelersRef.current.clear()
      restoreTimersRef.current.clear()
    }
  }, [])
  const isOpenView = status === 'open' || status === 'pending' || status === 'in_progress'
  const statusRef = useRef(status)
  statusRef.current = status
  const filterRef = useRef(filter)
  filterRef.current = filter
  const isOpenViewRef = useRef(isOpenView)
  isOpenViewRef.current = isOpenView
  const rawTodos = isOpenView ? snapshot.todos : history?.status === status ? history.todos : null
  const rawTodosRef = useRef(rawTodos)
  rawTodosRef.current = rawTodos
  useEffect(() => {
    setLocalOptimistic((prev) => {
      let modified = false
      const next: typeof prev = {}
      for (const [id, entry] of Object.entries(prev)) {
        if (entry.settledSource !== undefined && entry.settledSource !== rawTodos) {
          modified = true
        } else {
          next[id] = entry
        }
      }
      return modified ? next : prev
    })
  }, [rawTodos])
  const todos = useMemo(() => {
    if (!rawTodos) return null
    if (Object.keys(localOptimistic).length === 0) return rawTodos
    return rawTodos.map((todo) => {
      const override = localOptimistic[todo.id]
      return override ? { ...todo, status: override.status } : todo
    })
  }, [rawTodos, localOptimistic])
  const [progressDrafts, setProgressDrafts] = useState<Record<string, string>>({})
  const [relatedInputs, setRelatedInputs] = useState<Record<string, string>>({})
  const [menu, setMenu] = useState<CaseContextMenuState | null>(null)
  const defaultOpenProfile = defaultOpenProfileId
    ? sshProfiles.find((p) => p.id === defaultOpenProfileId)
    : undefined

  const folderFilterPath = isTodoFolderGroupKey(caseFilter) ? todoFolderPathFromGroupKey(caseFilter) : null
  const activeCaseFilter = folderFilterPath ? '' : caseFilter

  const quickFolders = useMemo<TodoFolderLink[]>(() => {
    const byKey = new Map<string, TodoFolderLink>()
    for (const folder of suggestedFolders) {
      byKey.set(todoFolderGroupKey(folder.path), folder)
    }
    for (const folder of Object.values(todoFolderLinks)) {
      const key = todoFolderGroupKey(folder.path)
      if (!byKey.has(key)) byKey.set(key, folder)
    }
    return [...byKey.values()]
  }, [suggestedFolders, todoFolderLinks])
  const quickFoldersRef = useRef(quickFolders)
  quickFoldersRef.current = quickFolders

  useEffect(() => {
    if (folderFilterPath) {
      setNewCaseId('')
      const known = quickFoldersRef.current.find((f) => sameTodoFolderPath(f.path, folderFilterPath))
      setNewFolder(known ?? { path: folderFilterPath, name: todoFolderLeafName(folderFilterPath) })
    } else {
      setNewCaseId(activeCaseFilter)
      if (activeCaseFilter) setNewFolder(null)
    }
  }, [activeCaseFilter, folderFilterPath])

  useEffect(() => {
    if (!tokenReady) {
      setAvailableCases([])
      return
    }
    let alive = true
    void window.lt.js?.listCases?.().then((r) => {
      if (alive && r?.ok && Array.isArray(r.cases)) setAvailableCases(r.cases)
    }).catch(() => {})
    return () => { alive = false }
  }, [tokenReady])

  const caseOptions = useMemo(() => {
    const map = new Map<string, JsCase>()
    for (const c of availableCases) if (c.id) map.set(c.id, c)
    for (const todo of snapshot.todos ?? []) {
      if (!todo.caseId || map.has(todo.caseId)) continue
      const c = todoToCase(todo)
      if (c && c.id) map.set(c.id, c)
    }
    return [...map.values()].sort((a, b) =>
      ([a.caseNumber, a.caseName].filter(Boolean).join(' ') || a.id).localeCompare(
        [b.caseNumber, b.caseName].filter(Boolean).join(' ') || b.id,
        'ko'
      )
    )
  }, [availableCases, snapshot.todos])

  const assignees = useMemo(() => {
    const names = new Set<string>()
    for (const todo of todos ?? []) {
      if (todo.assigneeName?.trim()) names.add(todo.assigneeName.trim())
    }
    return [...names].sort((a, b) => a.localeCompare(b, 'ko'))
  }, [todos])

  const focusModel = useMemo(
    () => buildCaseManagement([], snapshot.todos ?? [], caseUi?.state?.ui ?? emptyCaseManagementUi()),
    [snapshot.todos, caseUi?.state?.ui]
  )
  const focusIds = focusModel.ui.focus?.taskIds ?? []

  const todayKey = kstDateKey(new Date())
  const filteredTodos = useMemo(() => {
    // 퇴장 애니메이션 중인 항목은 애니메이션이 끝날 때까지 기존 상태 기준으로 목록에 유지한 채 변경된 상태 표시로 렌더한다.
    const filterInput = (todos ?? []).map((todo) => {
      const exiting = exitingTodos[todo.id]
      if (!exiting) return todo
      return { ...todo, status: exiting.fromStatus }
    })
    const source = isOpenView
      ? filterTodos(filterInput, filter).filter((todo) => status === 'open' || todo.status === status)
      : filterInput
    const q = search.trim().toLocaleLowerCase()
    return source
      .filter(
        (todo) => {
          const linkedFolder = todoFolderLinks[todo.id]
          return (
            (!activeCaseFilter || todo.caseId === activeCaseFilter) &&
            (!folderFilterPath || sameTodoFolderPath(linkedFolder?.path, folderFilterPath)) &&
            (!todo.type || todo.type === 'todo') &&
            (!assigneeFilter ||
              (assigneeFilter === '__unassigned__' ? !todo.assigneeName?.trim() : todo.assigneeName?.trim() === assigneeFilter)) &&
            (status !== 'completed' ||
              (['completed', 'done'].includes(todo.status) && (!todayCompleted || kstDateKey(todo.completedAt) === todayKey))) &&
            (status !== 'closed' || ['closed', 'archived'].includes(todo.status)) &&
            (!q ||
              [
                todo.title,
                todo.notes,
                todo.waitingFor,
                todo.assigneeName,
                todo.caseNumber,
                todo.caseName,
                todo.client,
                todo.opponent,
                todo.partyNames,
                linkedFolder?.name,
                linkedFolder?.path,
                ...(todo.progress ?? []).map((p) => p.text)
              ]
                .filter(Boolean)
                .join(' ')
                .toLocaleLowerCase()
                .includes(q))
          )
        }
      )
      .map((todo) => {
        const exiting = exitingTodos[todo.id]
        return exiting ? { ...todo, status: exiting.status } : todo
      })
      .slice()
      .sort((a, b) => compareTodosBy(a, b, sortMode))
  }, [todos, rawTodos, exitingTodos, isOpenView, filter, status, search, activeCaseFilter, folderFilterPath, todoFolderLinks, assigneeFilter, todayCompleted, todayKey, sortMode])

  useEffect(() => {
    const visible = new Set(filteredTodos.map((t) => t.id))
    setSelectedIds((prev) => {
      if (!prev.size) return prev
      const next = new Set([...prev].filter((id) => visible.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [filteredTodos])

  const groups = useMemo(() => {
    if (groupMode === 'timeline' && isOpenView) {
      const byBucket = new Map<TodoTimelineBucket, JsTodo[]>()
      for (const todo of filteredTodos) {
        const bucket = todoTimelineBucket(todo.dueDate)
        byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), todo])
      }
      return TIMELINE_BUCKETS.filter((b) => byBucket.has(b.key)).map((b) => ({
        key: `timeline:${b.key}`,
        caseId: '',
        folder: undefined as TodoFolderLink | undefined,
        label: b.label,
        tone: b.key,
        items: byBucket.get(b.key)!
      }))
    }
    const result = new Map<string, { caseId: string; folder?: TodoFolderLink; items: JsTodo[] }>()
    for (const todo of filteredTodos) {
      const linkedFolder = todoFolderLinks[todo.id]
      if (todo.caseId) {
        const cur = result.get(todo.caseId) ?? { caseId: todo.caseId, items: [] }
        cur.items.push(todo)
        result.set(todo.caseId, cur)
      } else if (linkedFolder) {
        const key = todoFolderGroupKey(linkedFolder.path)
        const cur = result.get(key) ?? { caseId: '', folder: linkedFolder, items: [] }
        cur.items.push(todo)
        result.set(key, cur)
      } else {
        const cur = result.get('') ?? { caseId: '', items: [] }
        cur.items.push(todo)
        result.set('', cur)
      }
    }
    return [...result.entries()].map(([groupKey, entry]) => {
      const remoteProfile = entry.folder ? parseTodoFolderRemote(entry.folder.path) : null
      const sshLabel = remoteProfile ? sshProfiles.find((p) => p.id === remoteProfile.profileId)?.label : undefined
      return {
        key: groupKey || 'unlinked',
        caseId: entry.caseId,
        folder: entry.folder,
        label: entry.caseId
          ? todoCaseTitle(entry.items[0]) || '사건'
          : entry.folder
            ? `📁 ${todoFolderDisplayName(entry.folder)}${sshLabel ? ` (${sshLabel})` : ''}`
            : '사건·폴더 미연결',
        tone: '' as const,
        items: entry.items
      }
    })
  }, [filteredTodos, groupMode, isOpenView, todoFolderLinks, sshProfiles])

  const openDefault = (todo: JsTodo): void => {
    const linkedFolder = todoFolderLinks[todo.id]
    if (onStartTask) {
      void Promise.resolve().then(() => onStartTask(todo)).catch((e) => setErr(String(e)))
      return
    }
    const c = todoToCase(todo)
    if (c) {
      if (onOpenDefault) {
        onOpenDefault(c)
        return
      }
      if (!onOpenWorkspace) return
      if (defaultOpenProfile && onOpenRemote) onOpenRemote(c, defaultOpenProfile)
      else onOpenWorkspace(c)
      return
    }
    if (linkedFolder && onOpenFolderWorkspace) {
      void Promise.resolve().then(() => onOpenFolderWorkspace(linkedFolder, todo)).catch((e) => setErr(String(e)))
    }
  }

  const load = (opts?: { nextSearch?: string; nextStatus?: string }): void => {
    const s = opts?.nextStatus ?? status
    if (['open', 'pending', 'in_progress'].includes(s)) {
      snapshot.refresh()
      return
    }
    const id = ++requestId.current
    setLoading(true)
    setErr('')
    void window.lt.todo
      .list({ status: s === 'all' ? undefined : s, includeArchived: s === 'all' || s === 'closed' })
      .then((r) => {
        if (id !== requestId.current) return
        if (!r.ok) throw new Error(r.error || '불러오기 실패')
        setHistory({ status: s, todos: r.todos ?? [] })
      })
      .catch((e) => {
        if (id === requestId.current) setErr(String(e))
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false)
      })
  }
  useEffect(() => {
    setFilter(initialFilter)
    if (lastFilterNonceRef.current !== filterNonce) {
      lastFilterNonceRef.current = filterNonce
      requestId.current++
      setHistory(null)
      setLoading(false)
      setStatus('open')
    }
  }, [initialFilter, filterNonce])
  // Consume each deck request once, even when this dashboard stays mounted.
  useEffect(() => {
    const request = deckRequestRef?.current
    if (!request || caseFilter || busyId || (request.create && !newTitleRef.current)) return
    deckRequestRef.current = null
    setSearch('')
    setDeckTarget(request.todoId)
    setAssigneeFilter('')
    setCollapsed({})
    if (!request.create) return
    if (!newTitle && !newNotes) {
      setNewCaseId('')
      setNewFolder(null)
    }
    newTitleRef.current?.focus()
  }, [deckRequestRef, filterNonce, caseFilter, busyId, newTitle, newNotes, tokenReady])
  // Focus the requested ID after filters and collapsed groups reset. Bulk selection stays separate.
  useEffect(() => {
    if (!deckTarget) return
    const card = deckCard.current
    if (card) {
      card.focus({ preventScroll: true })
      card.scrollIntoView({ block: 'center', inline: 'nearest' })
    } else {
      setNotice('선택한 할 일이 목록에서 사라졌습니다.')
    }
    setDeckTarget(undefined)
  }, [deckTarget])
  useEffect(() => {
    if (!isOpenView && tokenReady) load()
  }, [status, nonce, tokenReady])
  useEffect(() => {
    if (tokenReady === false) {
      requestId.current++
      setHistory(null)
      setCapabilities(null)
    } else if (tokenReady) {
      void window.lt.todo
        .capabilities()
        .then((r) => setCapabilities(r.ok ? r.capabilities ?? null : null))
        .catch(() => setCapabilities(null))
    }
  }, [tokenReady])

  const runMutation = async (id: string, fn: () => Promise<void>): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusyId(id)
    setErr('')
    setNotice('')
    try {
      await fn()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      busyRef.current = false
      setBusyId('')
    }
  }

  useEffect(() => {
    const close = (): void => setMenu(null)
    document.addEventListener('click', close)
    document.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [])

  const changed = (): void => {
    onChanged?.()
    snapshot.refresh()
    if (!isOpenView) load()
  }

  const addTodo = (): void => {
    const title = newTitle.trim()
    if (!title) return
    setErr('')
    const chosenCaseId = newCaseId || activeCaseFilter || undefined
    const chosenCase = chosenCaseId ? caseOptions.find((c) => c.id === chosenCaseId) : undefined
    const chosenFolder = newFolder
    void runMutation('create', async () => {
      const r = await window.lt.todo.create({
        title,
        ...(chosenCaseId ? { caseId: chosenCaseId } : {}),
        ...(chosenCase
          ? {
              court: chosenCase.court ?? undefined,
              caseNumber: chosenCase.caseNumber ?? undefined,
              caseName: chosenCase.caseName ?? undefined
            }
          : {}),
        dueDate: newDue ? setTodoDate(null, newDue) : undefined,
        ...(capabilities?.createFields.includes('reviewAt') && newReview ? { reviewAt: setTodoDate(null, newReview) } : {}),
        ...(capabilities?.createFields.includes('priority') ? { priority: newPriority } : {}),
        ...(capabilities?.createFields.includes('recurrence') && newRecurrence ? { recurrence: newRecurrence } : {}),
        ...(newNotes.trim() ? { notes: newNotes.trim() } : {})
      })
      if (!r.ok) {
        setErr(r.error ?? '추가 실패')
        return
      }
      if (chosenFolder && r.todo?.id && onSetTodoFolder) {
        await onSetTodoFolder(r.todo.id, chosenFolder)
      }
      setNewTitle('')
      if (!folderFilterPath) setNewFolder(null)
      setNewDue(addDaysKst(0))
      setNewReview('')
      setNewRecurrence(null)
      setNewNotes('')
      changed()
    })
  }

  const pickNewFolder = async (): Promise<void> => {
    if (!onPickTodoFolder) return
    const picked = await onPickTodoFolder({
      title: '새 할일 관련 폴더 선택',
      currentPath: newFolder?.path
    })
    if (picked) setNewFolder(picked)
  }

  const linkFolderToTodo = (todo: JsTodo): void => {
    if (!onPickTodoFolder || !onSetTodoFolder) return
    void runMutation(todo.id, async () => {
      const existing = todoFolderLinks[todo.id]
      const picked = await onPickTodoFolder({
        title: `「${todo.title || '할일'}」 관련 폴더 선택`,
        currentPath: existing?.path
      })
      if (!picked) return
      await onSetTodoFolder(todo.id, picked)
      setNotice(`「${todo.title}」에 폴더(${todoFolderDisplayName(picked)})를 연결했습니다.`)
    })
  }

  const completeTodo = (todo: JsTodo, opts?: { stopRecurrence?: boolean }): void =>
    setResolution({ todo, action: 'complete', stopRecurrence: opts?.stopRecurrence })

  const clearTodoExit = (id: string): void => {
    const cancel = exitCancelersRef.current.get(id)
    if (cancel) cancel()
  }

  const clearAllTodoExits = (): void => {
    for (const cancel of [...exitCancelersRef.current.values()]) cancel()
    exitCancelersRef.current.clear()
    setExitingTodos({})
  }

  const triggerTodoRestore = (id: string): void => {
    const existing = restoreTimersRef.current.get(id)
    if (existing) clearTimeout(existing)
    setRestoringTodos((prev) => ({ ...prev, [id]: Date.now() }))
    const timer = setTimeout(() => {
      restoreTimersRef.current.delete(id)
      if (!mountedRef.current) return
      setRestoringTodos((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, RESTORE_ANIMATION_MS)
    restoreTimersRef.current.set(id, timer)
  }

  const willTodoLeaveCurrentView = (nextStatus: string): boolean => {
    const curStatus = statusRef.current
    if (curStatus === 'all') return false
    if (curStatus === 'completed') return nextStatus !== 'completed' && nextStatus !== 'done'
    if (curStatus === 'closed') return nextStatus !== 'closed' && nextStatus !== 'archived'
    if (curStatus === 'pending') return nextStatus !== 'pending' && nextStatus !== 'open'
    if (curStatus === 'in_progress') return nextStatus !== 'in_progress'
    // curStatus === 'open'
    if (nextStatus === 'completed' || nextStatus === 'closed' || nextStatus === 'archived') return true
    if (filterRef.current === 'stale30' && nextStatus !== 'in_progress') return true
    return false
  }

  const startTodoExitAnimation = (
    id: string,
    fromStatus: string,
    nextStatus: string,
    opId: number,
    onExitComplete?: () => void
  ): { leaving: boolean; exitPromise: Promise<void>; cancelExit: () => void } => {
    if (!willTodoLeaveCurrentView(nextStatus)) {
      return { leaving: false, exitPromise: Promise.resolve(), cancelExit: () => {} }
    }
    clearTodoExit(id)
    setExitingTodos((prev) => ({ ...prev, [id]: { fromStatus, status: nextStatus, opId } }))
    let settled = false
    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const finish = (completed: boolean): void => {
      if (settled) return
      settled = true
      exitCancelersRef.current.delete(id)
      if (mountedRef.current) {
        setExitingTodos((prev) => {
          if (prev[id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
      if (completed) onExitComplete?.()
      resolveExit()
    }
    const timer = setTimeout(() => finish(true), EXIT_ANIMATION_MS)
    const cancelExit = (): void => {
      clearTimeout(timer)
      finish(false)
    }
    exitCancelersRef.current.set(id, cancelExit)
    return { leaving: true, exitPromise, cancelExit }
  }

  const animateSavedResolution = (todo: JsTodo, nextStatus: 'completed' | 'closed', nextTask?: JsTodo | null): void => {
    const opId = ++todoOpSeqRef.current
    const fromOpenView = isOpenViewRef.current
    if (nextTask) setNotice(formatNextTaskNotice(nextTask))
    setLocalOptimistic((prev) => ({ ...prev, [todo.id]: { status: nextStatus, opId } }))
    const { exitPromise } = startTodoExitAnimation(todo.id, todo.status, nextStatus, opId, () => {
      if (fromOpenView) snapshot.setOptimisticStatus?.(todo.id, nextStatus, opId)
    })
    void exitPromise.then(() => {
      if (!mountedRef.current) return
      if (fromOpenView) {
        snapshot.commitOptimisticStatus?.(todo.id, opId, { ...todo, status: nextStatus }, nextTask)
        if (snapshot.commitOptimisticStatus) {
          setLocalOptimistic((prev) => {
            if (prev[todo.id]?.opId !== opId) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
        } else {
          setLocalOptimistic((prev) =>
            prev[todo.id]?.opId === opId ? { ...prev, [todo.id]: { ...prev[todo.id], settledSource: rawTodosRef.current } } : prev
          )
        }
      } else {
        setHistory((prev) => {
          if (!prev) return prev
          const updated = prev.todos.map((item) => (item.id === todo.id ? { ...item, status: nextStatus } : item))
          if (nextTask && statusRef.current === 'all' && !updated.some((item) => item.id === nextTask.id)) {
            return { ...prev, todos: [nextTask, ...updated] }
          }
          return { ...prev, todos: updated }
        })
        setLocalOptimistic((prev) => {
          if (prev[todo.id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
      }
      changed()
    })
  }

  const selectStatus = (todo: JsTodo, nextStatus: TodoButtonStatus): void => {
    if (pendingTodoOpsRef.current.has(todo.id) || busyRef.current) return
    setErr('')
    setNotice('')

    // 로컬 스냅샷에서 이미 열린 자식 할일이 확인되면 불필요한 퇴장/복구 없이 바로 완료 확인 모달을 연다.
    if (nextStatus === 'completed' && hasKnownOpenChildren(todo, snapshot.todos)) {
      completeTodo(todo)
      return
    }

    const opId = ++todoOpSeqRef.current
    const fromOpenView = isOpenViewRef.current
    pendingTodoOpsRef.current.set(todo.id, opId)
    setPendingTodoIds((prev) => ({ ...prev, [todo.id]: true }))
    setRestoringTodos((prev) => {
      if (!(todo.id in prev)) return prev
      const next = { ...prev }
      delete next[todo.id]
      return next
    })
    setLocalOptimistic((prev) => ({ ...prev, [todo.id]: { status: nextStatus, opId } }))

    const { leaving, exitPromise, cancelExit } = startTodoExitAnimation(todo.id, todo.status, nextStatus, opId, () => {
      if (fromOpenView) snapshot.setOptimisticStatus?.(todo.id, nextStatus, opId)
    })
    if (!leaving && fromOpenView) {
      snapshot.setOptimisticStatus?.(todo.id, nextStatus, opId)
    }

    const progressText = progressDrafts[todo.id]?.trim() || undefined
    void (async () => {
      try {
        const result = await applyTodoStatusChange(todo, nextStatus, () => completeTodo(todo), progressText)
        if (!result.changed) {
          cancelExit()
          if (pendingTodoOpsRef.current.get(todo.id) === opId) pendingTodoOpsRef.current.delete(todo.id)
          snapshot.revertOptimisticStatus?.(todo.id, opId)
          if (!mountedRef.current) return
          setPendingTodoIds((prev) => {
            if (!(todo.id in prev)) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
          setLocalOptimistic((prev) => {
            if (prev[todo.id]?.opId !== opId) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
          return
        }

        await exitPromise
        if (pendingTodoOpsRef.current.get(todo.id) === opId) pendingTodoOpsRef.current.delete(todo.id)
        const nextTask = result.nextTask ?? result.todo?.nextTask ?? null
        if (fromOpenView) {
          snapshot.commitOptimisticStatus?.(todo.id, opId, result.todo ?? { ...todo, status: nextStatus }, nextTask)
        }
        if (!mountedRef.current) {
          snapshot.refresh()
          return
        }
        if (nextTask) {
          setNotice(formatNextTaskNotice(nextTask))
        }
        setPendingTodoIds((prev) => {
          if (!(todo.id in prev)) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        if (nextStatus === 'completed') {
          setProgressDrafts((drafts) => ({ ...drafts, [todo.id]: '' }))
        }
        if (fromOpenView) {
          if (snapshot.commitOptimisticStatus) {
            setLocalOptimistic((prev) => {
              if (prev[todo.id]?.opId !== opId) return prev
              const next = { ...prev }
              delete next[todo.id]
              return next
            })
          } else {
            setLocalOptimistic((prev) =>
              prev[todo.id]?.opId === opId
                ? { ...prev, [todo.id]: { ...prev[todo.id], settledSource: rawTodosRef.current } }
                : prev
            )
          }
        } else {
          setHistory((prev) => {
            if (!prev) return prev
            const updated = prev.todos.map((item) =>
              item.id === todo.id ? { ...item, ...(result.todo ?? {}), status: nextStatus } : item
            )
            if (nextTask && statusRef.current === 'all' && !updated.some((item) => item.id === nextTask.id)) {
              return { ...prev, todos: [nextTask, ...updated] }
            }
            return { ...prev, todos: updated }
          })
          setLocalOptimistic((prev) => {
            if (prev[todo.id]?.opId !== opId) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
        }
        onChanged?.()
        snapshot.refresh()
        if (!isOpenViewRef.current && pendingTodoOpsRef.current.size === 0) load()
      } catch (e) {
        cancelExit()
        if (pendingTodoOpsRef.current.get(todo.id) === opId) pendingTodoOpsRef.current.delete(todo.id)
        snapshot.revertOptimisticStatus?.(todo.id, opId)
        if (!mountedRef.current) return
        setPendingTodoIds((prev) => {
          if (!(todo.id in prev)) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        setLocalOptimistic((prev) => {
          if (prev[todo.id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        triggerTodoRestore(todo.id)
        setErr(e instanceof Error ? e.message : String(e))
      }
    })()
  }

  const quickReschedule = (todo: JsTodo, dateKey: string): void => {
    void runMutation(todo.id, async () => {
      const r = await window.lt.todo.update(todo.id, {
        dueDate: setTodoDate(todo.dueDate, dateKey),
        version: todo.version
      })
      if (!r.ok) throw new Error(r.error || '기한 변경 실패')
      setNotice(`「${todo.title}」 기한을 ${dateKey}로 변경했습니다.`)
      changed()
    })
  }

  const toggleFocus = (id: string): void => {
    if (!caseUi?.state) return
    void caseUi.update({
      focus: {
        date: focusModel.today,
        taskIds: focusIds.includes(id) ? focusIds.filter((value) => value !== id) : [...focusIds, id]
      },
      previousFocus: focusModel.ui.previousFocus
    })
  }

  const toggleSelect = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectedTodos = useMemo(
    () => filteredTodos.filter((t) => selectedIds.has(t.id)),
    [filteredTodos, selectedIds]
  )

  const runBulkReschedule = (dateKey: string): void => {
    if (!selectedTodos.length || !dateKey) return
    void runMutation('bulk', async () => {
      let okCount = 0
      const failed: string[] = []
      for (const todo of selectedTodos) {
        const r = await window.lt.todo.update(todo.id, {
          dueDate: setTodoDate(todo.dueDate, dateKey),
          version: todo.version
        })
        if (r.ok) okCount++
        else failed.push(`${todo.title}: ${r.error || '실패'}`)
      }
      setSelectedIds(new Set())
      setBulkDate('')
      if (failed.length) setErr(`${okCount}건 변경 완료, ${failed.length}건 실패 (${failed[0]})`)
      else setNotice(`${okCount}건의 기한을 ${dateKey}로 일괄 변경했습니다.`)
      changed()
    })
  }

  const runBulkStatus = (nextStatus: 'pending' | 'in_progress' | 'completed'): void => {
    if (!selectedTodos.length) return
    void runMutation('bulk', async () => {
      if (nextStatus === 'completed') {
        const accepted = await window.lt.dialog.confirm(`선택한 할일 ${selectedTodos.length}건을 일괄 완료 처리할까요? (열린 자식 할일이 있는 항목은 건너뜁니다.)`)
        if (!accepted) return
      }
      let okCount = 0
      let nextTaskCount = 0
      let skippedChildren = 0
      const failed: string[] = []
      for (const todo of selectedTodos) {
        if (nextStatus === 'completed') {
          const detail = await window.lt.todo.get(todo.id)
          const openChildren = (detail.todo?.children ?? []).filter((c) => ['pending', 'in_progress', 'open'].includes(c.status))
          if (openChildren.length > 0) {
            skippedChildren++
            continue
          }
          const r = await window.lt.todo.complete(todo.id, undefined, undefined, { version: detail.todo?.version ?? todo.version })
          if (r.ok) {
            okCount++
            if (r.nextTask ?? r.todo?.nextTask) nextTaskCount++
          } else failed.push(`${todo.title}: ${r.error || '실패'}`)
        } else {
          const r = await window.lt.todo.update(todo.id, { status: nextStatus, version: todo.version })
          if (r.ok) okCount++
          else failed.push(`${todo.title}: ${r.error || '실패'}`)
        }
      }
      setSelectedIds(new Set())
      const parts = [`${okCount}건 처리 완료`]
      if (nextTaskCount) parts.push(`다음 회차 ${nextTaskCount}건 생성`)
      if (skippedChildren) parts.push(`열린 자식 할일 ${skippedChildren}건 건너뜀`)
      if (failed.length) setErr(`${parts.join(' · ')}, ${failed.length}건 실패 (${failed[0]})`)
      else setNotice(parts.join(' · '))
      changed()
    })
  }

  const runBulkFocus = (): void => {
    if (!caseUi?.state || !selectedTodos.length) return
    const merged = [...new Set([...focusIds, ...selectedTodos.map((t) => t.id)])]
    void caseUi.update({
      focus: { date: focusModel.today, taskIds: merged },
      previousFocus: focusModel.ui.previousFocus
    })
    setNotice(`${selectedTodos.length}건을 오늘 선택에 추가했습니다.`)
    setSelectedIds(new Set())
  }

  const archiveTodo = (todo: JsTodo): void => setResolution({ todo, action: 'close' })

  const appendProgress = (todo: JsTodo): void => {
    const text = progressDrafts[todo.id]?.trim()
    if (!text) return
    void runMutation(todo.id, async () => {
      const r = await window.lt.todo.appendProgress(todo.id, text)
      if (!r.ok) {
        setErr(r.error ?? '진행 기록 실패')
        return
      }
      setProgressDrafts((drafts) => ({ ...drafts, [todo.id]: '' }))
      changed()
    })
  }

  const addRelatedTodo = (todo: JsTodo): void => {
    const text = relatedInputs[todo.id]?.trim()
    if (!text) return
    void runMutation(todo.id, async () => {
      const r = await window.lt.todo.create({
        title: text,
        caseId: todo.caseId || undefined,
        ...(capabilities?.createFields.includes('parentId') ? { parentId: todo.id } : {}),
        court: todo.court ?? undefined,
        caseNumber: todo.caseNumber ?? undefined,
        caseName: todo.caseName ?? undefined,
        client: todo.client ?? undefined,
        opponent: todo.opponent ?? undefined,
        partyNames: todo.partyNames ?? undefined,
        notes: `[관련 할일]\n원 할일: ${todo.title || '(제목 없음)'}`
      })
      if (!r.ok || !r.todo) {
        setErr(r.error ?? '관련 할일 생성 실패')
        return
      }
      const inheritedFolder = todoFolderLinks[todo.id]
      if (inheritedFolder && onSetTodoFolder) {
        await onSetTodoFolder(r.todo.id, inheritedFolder)
      }
      setRelatedInputs((drafts) => ({ ...drafts, [todo.id]: '' }))
      changed()
    })
  }

  return (
    <div className="dash todo-dash">
      <div className="dash-bar todo-bar">
        <input
          className="dash-search"
          placeholder="할일·메모·진행기록·사건·폴더·의뢰인 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (shouldSubmitInput(e)) load()
          }}
        />
        <button className="dash-btn todo-refresh" title="검색·새로고침" onClick={() => load()}>
          검색
        </button>
      </div>

      {caseFilter && (
        <p className="todo-filter-count">
          {folderFilterPath
            ? `선택한 폴더의 업무 (📁 ${todoFolderDisplayName(quickFolders.find((f) => sameTodoFolderPath(f.path, folderFilterPath)) ?? { path: folderFilterPath, name: todoFolderLeafName(folderFilterPath) })})`
            : '선택한 사건의 업무'}{' '}
          <button className="todo-small" onClick={() => { setCaseFilter(''); onCaseFilterChange?.('') }}>
            {folderFilterPath ? '모든 사건·폴더 보기' : '모든 사건 보기'}
          </button>
        </p>
      )}

      <fieldset className="todo-create" disabled={!!busyId}>
        <input
          ref={newTitleRef}
          className="todo-create-input"
          placeholder="새 할일"
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onKeyDown={(e) => {
            if (shouldSubmitInput(e)) addTodo()
          }}
        />
        <button className="todo-primary" onClick={addTodo} disabled={!newTitle.trim() || !!busyId}>
          추가
        </button>
        {caseOptions.length > 0 && (
          <label>
            사건
            <select aria-label="새 할일 사건" value={newCaseId} onChange={(e) => setNewCaseId(e.target.value)}>
              <option value="">사건 미연결</option>
              {caseOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {[c.caseNumber, c.caseName].filter(Boolean).join(' · ') || c.id}
                </option>
              ))}
            </select>
          </label>
        )}
        {(onPickTodoFolder || onSetTodoFolder) && (
          <div className="todo-folder-control">
            <span className="todo-folder-label">관련 폴더</span>
            {newFolder && (
              <span className="todo-folder-chip" title={newFolder.path}>
                📁 {todoFolderDisplayName(newFolder)}
                <button
                  type="button"
                  className="todo-folder-clear"
                  aria-label="새 할일 관련 폴더 해제"
                  onClick={() => setNewFolder(null)}
                >
                  ×
                </button>
              </span>
            )}
            {quickFolders.length > 0 && (
              <select
                aria-label="새 할일 관련 폴더"
                value={newFolder ? todoFolderGroupKey(newFolder.path) : ''}
                onChange={(e) => {
                  if (!e.target.value) {
                    setNewFolder(null)
                    return
                  }
                  const picked = quickFolders.find((f) => todoFolderGroupKey(f.path) === e.target.value)
                  if (picked) setNewFolder(picked)
                }}
              >
                <option value="">{newFolder ? '폴더 미지정' : '폴더 미지정'}</option>
                {newFolder && !quickFolders.some((f) => sameTodoFolderPath(f.path, newFolder.path)) && (
                  <option value={todoFolderGroupKey(newFolder.path)}>📁 {todoFolderDisplayName(newFolder)}</option>
                )}
                {quickFolders.map((f) => (
                  <option key={todoFolderGroupKey(f.path)} value={todoFolderGroupKey(f.path)}>
                    📁 {todoFolderDisplayName(f)}
                  </option>
                ))}
              </select>
            )}
            {onPickTodoFolder && (
              <button type="button" className="todo-small" onClick={() => void pickNewFolder()}>
                {newFolder ? '폴더 변경…' : '폴더 선택…'}
              </button>
            )}
          </div>
        )}
        <label>
          기한 <input type="date" value={newDue} onChange={(e) => setNewDue(e.target.value)} />
        </label>
        <QuickDateChips value={newDue} onChange={setNewDue} disabled={!!busyId} />
        {capabilities?.createFields.includes('reviewAt') && (
          <label>
            재확인 <input type="date" value={newReview} onChange={(e) => setNewReview(e.target.value)} />
          </label>
        )}
        {capabilities?.createFields.includes('priority') && (
          <label>
            중요도
            <select value={newPriority} onChange={(e) => setNewPriority(e.target.value)}>
              <option value="low">낮음</option>
              <option value="medium">보통</option>
              <option value="high">높음</option>
            </select>
          </label>
        )}
        {capabilities?.createFields.includes('recurrence') && (
          <RecurrenceEditor
            compact
            value={newRecurrence}
            onChange={setNewRecurrence}
            dueDate={newDue}
            disabled={!!busyId}
          />
        )}
        <input
          className="todo-create-notes"
          placeholder="메모 (선택)"
          value={newNotes}
          onChange={(e) => setNewNotes(e.target.value)}
          onKeyDown={(e) => {
            if (shouldSubmitInput(e)) addTodo()
          }}
        />
        {!newDue && !newReview && <span className="todo-warning">기한·재확인일 없이 추가됩니다.</span>}
      </fieldset>

      <div className="todo-toolbar-row">
        <div className="todo-tabs" aria-label="할일 상태">
          {STATUS_OPTIONS.map((option) => (
            <button
              key={option.value}
              aria-pressed={status === option.value}
              className={`todo-tab ${status === option.value ? 'on' : ''}`}
              onClick={() => {
                if (option.value === status) return
                clearAllTodoExits()
                requestId.current++
                setHistory(null)
                setLoading(false)
                setSelectedIds(new Set())
                setStatus(option.value)
                setErr('')
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="todo-view-controls">
          {isOpenView && (
            <div className="todo-segmented" role="group" aria-label="묶기 기준">
              <button
                type="button"
                className={`todo-tab ${groupMode === 'case' ? 'on' : ''}`}
                aria-pressed={groupMode === 'case'}
                onClick={() => setGroupMode('case')}
              >
                사건·폴더별
              </button>
              <button
                type="button"
                className={`todo-tab ${groupMode === 'timeline' ? 'on' : ''}`}
                aria-pressed={groupMode === 'timeline'}
                onClick={() => setGroupMode('timeline')}
              >
                마감순 타임라인
              </button>
            </div>
          )}
          <label className="todo-inline-select">
            정렬
            <select aria-label="할일 정렬" value={sortMode} onChange={(e) => setSortMode(e.target.value as TodoSortMode)}>
              <option value="due">마감일순</option>
              <option value="priority">중요도순</option>
              <option value="updated">최근 수정순</option>
              <option value="created">최근 생성순</option>
            </select>
          </label>
          {assignees.length > 0 && (
            <label className="todo-inline-select">
              담당자
              <select aria-label="담당자 필터" value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
                <option value="">전체</option>
                <option value="__unassigned__">미지정</option>
                {assignees.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      {status === 'completed' && (
        <div className="todo-filters">
          <button className="todo-tab" aria-pressed={!todayCompleted} onClick={() => setTodayCompleted(false)}>
            전체 완료 기록
          </button>
          <button className="todo-tab" aria-pressed={todayCompleted} onClick={() => setTodayCompleted(true)}>
            오늘 완료 기록
          </button>
          <button
            className="todo-primary"
            disabled={!tokenReady || !todos || loading || !!err || !!busyId || !filteredTodos.length}
            onClick={() => setBulkTodos(filteredTodos)}
          >
            완료된 할일 일괄 종료
          </button>
          <span className="muted small">현재 표시된 완료 할일 {filteredTodos.length}건</span>
        </div>
      )}

      {isOpenView && (
        <div className="todo-filters" aria-label="열린 할일 필터">
          {FILTERS.map((option) => (
            <button
              key={option.value}
              className={`todo-tab ${filter === option.value ? 'on' : ''}`}
              aria-pressed={filter === option.value}
              onClick={() => {
                clearAllTodoExits()
                setFilter(option.value)
                onFilterChange?.(option.value)
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      <div className="todo-filter-count todo-filter-summary-bar">
        <span>표시 {filteredTodos.length}건</span>
        {isOpenView && filteredTodos.length > 0 && (
          <button
            type="button"
            className="todo-small"
            onClick={() => {
              if (selectedIds.size === filteredTodos.length) setSelectedIds(new Set())
              else setSelectedIds(new Set(filteredTodos.map((t) => t.id)))
            }}
          >
            {selectedIds.size === filteredTodos.length ? '전체 선택 해제' : '현재 목록 전체 선택'}
          </button>
        )}
      </div>

      {isOpenView && selectedIds.size > 0 && (
        <div className="todo-bulk-bar" role="region" aria-label="선택한 할일 일괄 처리">
          <strong>{selectedIds.size}건 선택됨</strong>
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => runBulkReschedule(addDaysKst(0))}>
            오늘로 미루기
          </button>
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => runBulkReschedule(addDaysKst(1))}>
            내일로
          </button>
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => runBulkReschedule(addDaysKst(7))}>
            +7일
          </button>
          <span className="todo-bulk-date">
            <input type="date" aria-label="일괄 기한 날짜" value={bulkDate} disabled={!!busyId} onChange={(e) => setBulkDate(e.target.value)} />
            <button type="button" className="todo-small" disabled={!!busyId || !bulkDate} onClick={() => runBulkReschedule(bulkDate)}>
              기한 적용
            </button>
          </span>
          {caseUi?.state && (
            <button type="button" className="todo-small" disabled={!!busyId || caseUi.busy} onClick={runBulkFocus}>
              오늘 선택 추가
            </button>
          )}
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => runBulkStatus('in_progress')}>
            일괄 진행중
          </button>
          <button type="button" className="todo-small good" disabled={!!busyId} onClick={() => runBulkStatus('completed')}>
            일괄 완료
          </button>
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => setBulkTodos(selectedTodos)}>
            일괄 종료
          </button>
          <button type="button" className="todo-small" disabled={!!busyId} onClick={() => setSelectedIds(new Set())}>
            선택 해제
          </button>
        </div>
      )}

      {!hideSnapshotState && <TodoSnapshotState snapshot={snapshot} />}
      {tokenReady === false && <p className="dash-err pad">오류: {err || 'JuriSupport 연결이 필요합니다.'}</p>}
      {loading && !todos && <p className="muted pad">불러오는 중...</p>}
      {notice && (
        <p className="todo-notice pad" role="status">
          {notice}
        </p>
      )}
      {err && tokenReady !== false && <p className="dash-err pad" role="alert">오류: {err}</p>}
      {todos && filteredTodos.length === 0 && !loading && !snapshot.loading && !snapshot.error && !err && (
        <p className="muted pad">표시할 할일이 없습니다.</p>
      )}

      <div className="dash-list todo-list">
        {groups.map((group) => (
          <section className={`todo-group${group.tone ? ` tone-${group.tone}` : ''}`} key={group.key}>
            <div className="todo-group-heading">
              <button
                className="todo-group-toggle"
                aria-expanded={!collapsed[group.key]}
                onClick={() => setCollapsed({ ...collapsed, [group.key]: !collapsed[group.key] })}
              >
                {collapsed[group.key] ? '▸' : '▾'} {group.label} · {group.items.length}건
              </button>
              {group.caseId && (capabilities?.caseClosure || capabilities?.createFields.includes('type')) && (
                <button className="todo-small" onClick={() => setCaseReview({ id: group.caseId, title: group.label })}>
                  사건 관리·메모
                </button>
              )}
              {!group.caseId && group.folder && onOpenFolderWorkspace && (
                <button
                  className="todo-small"
                  title={group.folder.path}
                  onClick={() => void Promise.resolve().then(() => onOpenFolderWorkspace(group.folder!)).catch((e) => setErr(String(e)))}
                >
                  폴더 열기
                </button>
              )}
            </div>
            {!collapsed[group.key] && (
              <div className="todo-group-cards">
                {group.items.map((todo) => {
                  const recent = todo.progress?.[todo.progress.length - 1]
                  const progressDraft = progressDrafts[todo.id] ?? ''
                  const relatedInput = relatedInputs[todo.id] ?? ''
                  const caseContext = todoToCase(todo)
                  const linkedFolder = todoFolderLinks[todo.id]
                  const remoteProfile = linkedFolder ? parseTodoFolderRemote(linkedFolder.path) : null
                  const folderSshLabel = remoteProfile ? sshProfiles.find((p) => p.id === remoteProfile.profileId)?.label : undefined
                  const hasWorkspace = !!caseContext || !!linkedFolder
                  const caseTitle = todoCaseTitle(todo)
                  const dday = ['pending', 'in_progress', 'open'].includes(todo.status) ? todoDDay(todo.dueDate) : { text: '', tone: 'none' as const }
                  const isFocused = focusIds.includes(todo.id)
                  const isSelected = selectedIds.has(todo.id)
                  const isExiting = !!exitingTodos[todo.id]
                  const isRestoring = !!restoringTodos[todo.id]
                  const isTodoPending = !!pendingTodoIds[todo.id]
                  const isCardDisabled = busyId === 'bulk' || busyId === todo.id || isExiting
                  return (
                    <fieldset
                      key={todo.id}
                      data-todo-id={todo.id}
                      tabIndex={-1}
                      ref={todo.id === deckTarget ? deckCard : undefined}
                      disabled={isCardDisabled}
                      className={`todo-card todo-${todo.status} ${caseContext ? 'has-case' : ''} ${linkedFolder ? 'has-folder' : ''} ${isSelected ? 'selected' : ''}${isExiting ? ' is-exiting' : ''}${isRestoring ? ' is-restoring' : ''}`}
                      onClick={() => { if (!isExiting && hasWorkspace) openDefault(todo) }}
                      onContextMenu={(e) => {
                        if (!caseContext || isExiting) return
                        e.preventDefault()
                        setMenu({ x: e.clientX, y: e.clientY, c: caseContext })
                      }}
                      title={
                        caseContext
                          ? '클릭 → 작업환경 열기 · 우클릭 → 메뉴'
                          : linkedFolder
                            ? `클릭 → 폴더 작업환경 열기 (${linkedFolder.path})`
                            : todo.title
                      }
                    >
                      <div className="todo-top">
                        {isOpenView && (
                          <input
                            type="checkbox"
                            className="todo-select-check"
                            aria-label={`${todo.title} 선택`}
                            checked={isSelected}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => toggleSelect(todo.id)}
                          />
                        )}
                        <span className={`todo-status st-${todo.status}`}>
                          {['completed', 'done'].includes(todo.status) && todo.title.startsWith('[기일기록]')
                            ? '기일기록 저장'
                            : statusKo(todo.status)}
                        </span>
                        {dday.text && <span className={`todo-dday tone-${dday.tone}`}>{dday.text}</span>}
                        {todo.priority === 'high' && <span className="todo-priority-high">중요</span>}
                        <RecurrenceBadge recurrence={todo.recurrence} occurrence={todo.recurrenceOccurrence} />
                        {caseTitle && <span className="todo-case-context">{caseTitle}</span>}
                        {linkedFolder && (
                          <span className="todo-folder-badge" title={linkedFolder.path}>
                            📁 {todoFolderDisplayName(linkedFolder)}
                            {folderSshLabel ? ` · ${folderSshLabel}` : ''}
                          </span>
                        )}
                      </div>
                      <div className="todo-title">{todo.title || '(제목 없음)'}</div>
                      <div className="todo-quick-row" onClick={(e) => e.stopPropagation()}>
                        {!['archived', 'closed'].includes(todo.status) && (
                          <TodoStatusButtons
                            todo={todo}
                            disabled={isCardDisabled || isTodoPending || (loading && !todos)}
                            onChange={(next) => selectStatus(todo, next)}
                          />
                        )}
                        {['pending', 'in_progress', 'open'].includes(todo.status) && (
                          <span className="todo-reschedule-strip" role="group" aria-label="빠른 기한 미루기">
                            <span className="muted small">미루기</span>
                            <button type="button" className="todo-chip" onClick={() => quickReschedule(todo, addDaysKst(0))}>
                              오늘
                            </button>
                            <button type="button" className="todo-chip" onClick={() => quickReschedule(todo, addDaysKst(1))}>
                              내일
                            </button>
                            <button type="button" className="todo-chip" onClick={() => quickReschedule(todo, addDaysKst(7))}>
                              +7일
                            </button>
                          </span>
                        )}
                        {caseUi && ['pending', 'in_progress', 'open'].includes(todo.status) && (
                          <button
                            type="button"
                            className="todo-small"
                            aria-pressed={isFocused}
                            disabled={caseUi.busy || !caseUi.state}
                            onClick={() => toggleFocus(todo.id)}
                          >
                            {isFocused ? '오늘 선택 해제' : '오늘 선택'}
                          </button>
                        )}
                      </div>
                      <div className="todo-tags">
                        {todoTags(todo).map((tag) => (
                          <span key={tag}>{tag}</span>
                        ))}
                      </div>
                      <div className="todo-meta">
                        {todo.dueDate && <span>기한 {fmtDate(todo.dueDate)}</span>}
                        {todo.reviewAt && <span>재확인 {fmtDate(todo.reviewAt)}</span>}
                        {todo.priority && <span>중요도 {priorityKo(todo.priority)}</span>}
                        {todo.court && <span>{todo.court}</span>}
                        {todo.caseNumber && <span>{todo.caseNumber}</span>}
                        {todo.caseName && <span>{todo.caseName}</span>}
                        {todo.client && <span>의뢰인 {todo.client}</span>}
                        {todo.opponent && <span>상대 {todo.opponent}</span>}
                        {!todo.client && !todo.opponent && todo.partyNames && <span>당사자 {todo.partyNames}</span>}
                      </div>
                      {recent && <div className="todo-recent">진행 기록 · {recent.text}</div>}
                      {['completed', 'done'].includes(todo.status) && (
                        <p className="muted small">
                          {todo.title.startsWith('[기일기록]')
                            ? '기일기록 저장 · 후속 업무의 완료는 별도로 확인하세요.'
                            : '할일 완료 기록 · 제출 여부는 원본 근거로 확인하세요.'}{' '}
                          · {kstDateKey(todo.completedAt) ? fmtDate(todo.completedAt) : '완료일 확인 필요'}
                        </p>
                      )}
                      <div className="todo-progress-row" onClick={(e) => e.stopPropagation()}>
                        <input
                          className="todo-progress-input"
                          placeholder="오늘 진행 내용"
                          value={progressDraft}
                          onChange={(e) => setProgressDrafts((drafts) => ({ ...drafts, [todo.id]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (shouldSubmitInput(e)) appendProgress(todo)
                          }}
                        />
                        <button className="todo-small" onClick={() => appendProgress(todo)} disabled={!progressDraft.trim()}>
                          기록
                        </button>
                      </div>
                      <div className="todo-progress-row" onClick={(e) => e.stopPropagation()}>
                        <input
                          className="todo-progress-input"
                          placeholder={capabilities?.createFields.includes('parentId') ? '같은 산출물의 자식 할일' : '관련 추가할일'}
                          value={relatedInput}
                          onChange={(e) => setRelatedInputs((drafts) => ({ ...drafts, [todo.id]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (shouldSubmitInput(e)) addRelatedTodo(todo)
                          }}
                        />
                        <button className="todo-small" onClick={() => addRelatedTodo(todo)} disabled={!relatedInput.trim()}>
                          {capabilities?.createFields.includes('parentId') ? '자식 추가' : '추가'}
                        </button>
                      </div>
                      {relatedInput && (
                        <p className="todo-warning">추가할 할일에는 기한이 없습니다. 다른 기한·산출물은 별도 할일로 추가하세요.</p>
                      )}
                      <TodoDetails
                        todo={todo}
                        cases={caseOptions}
                        linkedFolder={linkedFolder}
                        suggestedFolders={quickFolders}
                        parentTitle={snapshot.todos?.find((parent) => parent.id === todo.parentId)?.title}
                        capabilities={capabilities}
                        onOpenEvidenceFile={onOpenEvidenceFile}
                        onPickFolder={onPickTodoFolder}
                        onSetFolder={onSetTodoFolder ? (folder) => onSetTodoFolder(todo.id, folder) : undefined}
                        onCreatedFollowup={
                          linkedFolder && onSetTodoFolder
                            ? (created) => {
                                if (created.id) return Promise.resolve(onSetTodoFolder(created.id, linkedFolder)).then(() => undefined)
                              }
                            : undefined
                        }
                        onNotice={setNotice}
                        onChanged={changed}
                        onComplete={(opts) => completeTodo(todo, opts)}
                      />
                      <div className="todo-actions" onClick={(e) => e.stopPropagation()}>
                        {caseContext && (
                          <button
                            className="todo-small"
                            onClick={() => openDefault(todo)}
                          >
                            사건 작업환경 열기
                          </button>
                        )}
                        {caseContext && linkedFolder && onOpenFolderWorkspace && (
                          <button
                            className="todo-small"
                            title={linkedFolder.path}
                            onClick={() =>
                              void Promise.resolve()
                                .then(() => onOpenFolderWorkspace(linkedFolder, todo))
                                .catch((e) => setErr(String(e)))
                            }
                          >
                            📁 폴더 열기
                          </button>
                        )}
                        {!caseContext && linkedFolder && (
                          <button
                            className="todo-small"
                            title={linkedFolder.path}
                            onClick={() => openDefault(todo)}
                          >
                            폴더 작업환경 열기
                          </button>
                        )}
                        {!caseContext && !linkedFolder && onPickTodoFolder && onSetTodoFolder && (
                          <button
                            className="todo-small"
                            onClick={() => linkFolderToTodo(todo)}
                          >
                            📁 폴더 연결
                          </button>
                        )}
                        <button className="todo-small" onClick={() => setManualNext(todo)}>
                          ＋ 다음 할일 추가
                        </button>
                        {onAskNextAction && (
                          <button className="todo-small" onClick={() => onAskNextAction(todo)}>
                            AI에게 다음 행동 제안받기
                          </button>
                        )}
                        {onSendToWorkBoard && ['pending', 'in_progress', 'open'].includes(todo.status) && (
                          <button className="todo-small" onClick={() => onSendToWorkBoard(todo)}>
                            AI 세션 시작
                          </button>
                        )}
                        {['archived', 'closed'].includes(todo.status) && (
                          <button className="todo-small good" onClick={() => completeTodo(todo)}>
                            완료
                          </button>
                        )}
                        {todo.status !== 'archived' && todo.status !== 'closed' && (
                          <button className="todo-small" onClick={() => archiveTodo(todo)}>
                            종료
                          </button>
                        )}
                      </div>
                    </fieldset>
                  )
                })}
              </div>
            )}
          </section>
        ))}
      </div>

      {resolution && (
        <TodoResolution
          todo={resolution.todo}
          action={resolution.action}
          progressText={progressDrafts[resolution.todo.id]?.trim() || undefined}
          stopRecurrenceSupported={!!capabilities?.statusFields.includes('stopRecurrence')}
          initialStopRecurrence={!!resolution.stopRecurrence}
          onClose={() => setResolution(null)}
          onSaved={(_saved, nextTask) => {
            const resolvedTodo = resolution.todo
            const nextStatus = resolution.action === 'complete' ? 'completed' : 'closed'
            setProgressDrafts((drafts) => ({ ...drafts, [resolvedTodo.id]: '' }))
            setResolution(null)
            animateSavedResolution(resolvedTodo, nextStatus, nextTask)
          }}
        />
      )}
      {manualNext && (
        <ManualNextTodoDialog
          sourceTodo={manualNext}
          sourceFolder={todoFolderLinks[manualNext.id]}
          capabilities={capabilities}
          canSelectAsNext={!!caseUi?.state}
          onClose={() => setManualNext(null)}
          onSaved={(created, opts) => {
            if (opts.selectAsNext && created.caseId && caseUi?.state) {
              void caseUi.update({ selectedTaskByCase: { ...caseUi.state.ui.selectedTaskByCase, [created.caseId]: created.id } })
            }
            const inheritedFolder = todoFolderLinks[manualNext.id]
            if (inheritedFolder && onSetTodoFolder && created.id) {
              void Promise.resolve(onSetTodoFolder(created.id, inheritedFolder)).catch(() => {})
            }
            setNotice(`다음 할일 「${created.title}」을(를) 추가했습니다.`)
            setManualNext(null)
            changed()
          }}
        />
      )}
      {caseReview && (
        <CaseTaskReview
          closureSupported={capabilities?.caseClosure ?? false}
          caseId={caseReview.id}
          title={caseReview.title}
          onClose={() => setCaseReview(null)}
          onChanged={(_target, recurringNotice) => {
            if (recurringNotice && (recurringNotice.stoppedCount > 0 || recurringNotice.transferredCount > 0)) {
              setNotice(recurringNotice.message)
            }
            changed()
          }}
        />
      )}
      {bulkTodos && <BulkTodoClosure todos={bulkTodos} onClose={() => setBulkTodos(null)} onChanged={() => { setSelectedIds(new Set()); changed() }} />}
      {menu && onOpenWorkspace && (
        <CaseContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onOpenWorkspace={onOpenWorkspace}
          onOpenRemote={onOpenRemote}
          sshProfiles={sshProfiles}
          defaultOpenProfileId={defaultOpenProfileId}
          onPickRecords={onPickRecords}
          onBrief={onBrief ?? (() => {})}
        />
      )}
    </div>
  )
}

// Remount account-owned history, drafts and dialogs together when credentials change.
export default function TodosDashboard(props: Parameters<typeof TodosDashboardContent>[0]): JSX.Element {
  const [account, setAccount] = useState(0)
  useEffect(() => {
    const reset = (): void => {
      if (props.viewStateRef) props.viewStateRef.current = null
      setAccount((value) => value + 1)
    }
    window.addEventListener('lt-js-token-updated', reset)
    return () => window.removeEventListener('lt-js-token-updated', reset)
  }, [props.viewStateRef])
  return <TodosDashboardContent key={account} {...props} />
}
