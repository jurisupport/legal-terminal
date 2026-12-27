import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import { clearSavedScroll, useScrollMemory } from '../utils/scrollMemory'
import { IconSettings, IconSync, IconWorkLog } from '../icons/Icons'
import type {
  CaseActivity,
  CaseClosurePreview,
  CaseSessionSummary,
  FolderActivity,
  JsCase,
  JsTodo,
  JsUpcomingHearing,
  TodoCapabilities,
  SshProfile,
  WorkLogItem
} from '../env'
import { formatHearingLabel, isActiveHearing } from './hearings'
import CaseContextMenu, { type CaseContextMenuState, type CaseStatusValue } from './CaseContextMenu'
import CaseTaskReview from './CaseTaskReview'
import CaseActivityTimeline from './CaseActivityTimeline'
import WorkLogView from './WorkLogView'
import { agoLabel, fmtDate, nextHearing, partyNames } from './caseUtils'
import { invalidateCaseActivity, loadCaseActivity, loadFolderActivity } from './caseActivityCache'
import {
  clearCaseListCache,
  listCasesCached,
  patchCachedCaseStatus,
  readCachedCaseList,
  type CaseListParams
} from './caseListCache'
import { EXIT_ANIMATION_MS, RESTORE_ANIMATION_MS } from './TodoStatusButtons'

import { buildCaseManagement, emptyCaseManagementUi, filterCasesWithoutOpenTodos } from '../../../shared/caseManagement'
import { kstDateKey } from '../../../shared/todoSummary'
import type { TodoSnapshot } from './useTodoSnapshot'
import type { CaseManagementUiController } from './useCaseManagementUi'
import CaseTaskPanel from './CaseTaskPanel'
import CaseRecovery from './CaseRecovery'
import { TodoDialog } from './TodoDetails'
import { RecurrenceBadge } from './RecurrenceEditor'

const SIGNUP_URL = 'https://jurisupport.com/signup'
const CASES_URL = 'https://jurisupport.com/cases'

// 설정창에서 토큰을 저장/삭제하면 이 이벤트로 대시보드가 즉시 다시 연결한다.
export const JS_TOKEN_UPDATED_EVENT = 'lt-js-token-updated'

const CASE_TYPE_KO: Record<string, string> = {
  civil: '민사',
  civilMain: '민사',
  criminal: '형사',
  family: '가사',
  administrative: '행정',
  other: '기타'
}

function statusKo(s: string): string {
  return { active: '진행중', closed: '종결', archived: '보관' }[s] ?? s
}

// 기본은 진행중만. 종결·보관은 탭을 눌러야 보인다.
const STATUS_TABS = [
  { value: 'active', label: '진행중' },
  { value: 'closed', label: '종결' },
  { value: 'archived', label: '보관' },
  { value: 'all', label: '전체' }
]

const openExt = (url: string): void => void window.lt.app.openExternal(url)

// 시작 직후 워크스페이스 복원 등으로 컴포넌트가 리마운트돼도 보던 뷰(사건/작업일지)를 유지한다.
let lastDashView: 'cases' | 'log' = 'cases'

function caseListParams(q?: string, refresh = false, status = 'active'): CaseListParams {
  const search = q?.trim()
  return {
    ...(status !== 'all' ? { status } : {}),
    ...(search ? { search } : {}),
    ...(refresh ? { refresh } : {})
  }
}

export interface PersistedCasesViewState {
  status: string
  search: string
  noTodoOnly?: boolean
  detail: Record<string, JsCase>
  historyOpen: Record<string, boolean>
}

export interface DashboardCaseList {
  cases: JsCase[]
  loading: boolean
  error?: string
}

/** JuriSupport(본체) 사건 대시보드. 좌클릭=작업환경 열기, 우클릭=컨텍스트 메뉴. */
function CasesDashboardContent({
  onOpenWorkspace,
  onOpenDefault,
  onOpenRemote,
  sshProfiles = [],
  defaultOpenProfileId,
  onPickRecords,
  onBrief,
  onHearingRecord,
  onResumeSession,
  onResumePath,
  onOpenWorkLog,
  onActiveCases,
  onChanged, snapshot, caseUi, onStartTask, onAskNextAction, onOpenTodos, hearings, viewStateRef
}: {
  snapshot?: TodoSnapshot
  caseUi?: CaseManagementUiController
  onOpenWorkLog?: () => void
  onActiveCases?: (list: DashboardCaseList | undefined) => void
  onStartTask?: (todo: JsTodo) => void | Promise<void>
  onAskNextAction?: (todo: JsTodo) => void
  onOpenTodos?: (caseId: string) => void
  hearings?: JsUpcomingHearing[]
  viewStateRef?: MutableRefObject<PersistedCasesViewState | null>
  onOpenWorkspace: (c: JsCase) => void
  onOpenDefault?: (c: JsCase) => void
  onOpenRemote?: (c: JsCase, profile: SshProfile) => void
  sshProfiles?: SshProfile[]
  defaultOpenProfileId?: string
  onPickRecords?: (c: JsCase) => void | Promise<void>
  onBrief: (c: JsCase) => void
  onHearingRecord?: (c: JsCase) => void
  onResumeSession?: (c: JsCase, s: CaseSessionSummary, newTab?: boolean) => void
  onResumePath?: (
    sessionId: string,
    cwd: string,
    title?: string,
    profileId?: string,
    newTab?: boolean,
    originDevice?: CaseSessionSummary['originDevice']
  ) => void
  onChanged?: () => void
}): JSX.Element {
  const [taskCase, setTaskCase] = useState<JsCase | null>(null)
  const [statusReview, setStatusReview] = useState<{ c: JsCase; target: string; preview?: CaseClosurePreview } | null>(null)
  const [statusNotice, setStatusNotice] = useState('')
  const [recoveryCases, setRecoveryCases] = useState<JsCase[] | null>(null)
  const [capabilities, setCapabilities] = useState<TodoCapabilities | null>(null)
  const [optimisticCaseStatus, setOptimisticCaseStatus] = useState<Record<string, CaseStatusValue>>({})
  const [exitingCaseIds, setExitingCaseIds] = useState<Record<string, CaseStatusValue>>({})
  const [restoringCaseIds, setRestoringCaseIds] = useState<Record<string, number>>({})
  const loadGeneration = useRef(0)
  const mountedRef = useRef(true)
  const caseOpSeqRef = useRef(0)
  const pendingCaseOpsRef = useRef<Map<string, number>>(new Map())
  const exitCancelersRef = useRef<Map<string, () => void>>(new Map())
  const restoreTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadGeneration.current++
      for (const cancel of [...exitCancelersRef.current.values()]) cancel()
      for (const timer of restoreTimersRef.current.values()) clearTimeout(timer)
      exitCancelersRef.current.clear()
      restoreTimersRef.current.clear()
    }
  }, [])
  const changedTasks = (): void => { snapshot?.refresh(); onChanged?.() }
  const [tokenReady, setTokenReady] = useState<boolean | null>(null)
  // 토큰이 저장돼 있는데 복호화가 안 되는 상태(앱 업데이트 후 키체인 접근 거부) — 재입력 안내용
  const [tokenLocked, setTokenLocked] = useState(false)
  const savedView = onActiveCases ? null : viewStateRef?.current ?? null
  const initialStatus = savedView?.status ?? 'active'
  const initialSearch = savedView?.search ?? ''
  const [cases, setCases] = useState<JsCase[] | null>(
    () => onActiveCases ? null : readCachedCaseList(caseListParams(initialSearch, false, initialStatus)) ?? null
  )
  const displayedCases = cases
    ? cases.map((c) => {
        const override = optimisticCaseStatus[c.id]
        return override ? { ...c, status: override } : c
      })
    : null
  const management = buildCaseManagement(displayedCases ?? [], snapshot?.todos ?? [], caseUi?.state?.ui ?? emptyCaseManagementUi())
  const rowsByCase = new Map(management.cases.map((row) => [row.case.id, row]))
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState(initialSearch)
  const [status, setStatus] = useState(initialStatus)
  const [noTodoOnly, setNoTodoOnly] = useState(() => savedView?.noTodoOnly ?? false)
  const statusRef = useRef(status)
  statusRef.current = status
  const searchRef = useRef(search)
  searchRef.current = search
  const [view, setViewState] = useState<'cases' | 'log'>(onActiveCases ? 'cases' : lastDashView)
  const setView = (v: 'cases' | 'log'): void => {
    lastDashView = v
    setViewState(v)
  }
  const [tokenInput, setTokenInput] = useState('')
  const [menu, setMenu] = useState<CaseContextMenuState | null>(null)
  const [detail, setDetail] = useState<Record<string, JsCase>>(() => savedView?.detail ?? {}) // 펼친 사건 상세
  const [activity, setActivity] = useState<Record<string, CaseActivity>>({}) // 사건별 최근 작업
  const [folders, setFolders] = useState<FolderActivity[]>([]) // 사건 미연결 폴더 작업
  const [historyOpen, setHistoryOpen] = useState<Record<string, boolean>>(() => savedView?.historyOpen ?? {}) // 펼친 작업 이력
  // 서버가 status 필터를 무시해도 화면은 선택한 상태만 보이게 한다. 퇴장 애니메이션 중인 카드는 애니메이션이 끝날 때까지 유지한다.
  const statusFilteredCases =
    displayedCases && status !== 'all'
      ? displayedCases.filter((c) => c.status === status || !!exitingCaseIds[c.id])
      : displayedCases
  const todosReady = Array.isArray(snapshot?.todos)
  const noTodoCases =
    statusFilteredCases && todosReady
      ? filterCasesWithoutOpenTodos(statusFilteredCases, management.openTasks)
      : null
  const noTodoCount = noTodoCases ? noTodoCases.length : null
  const visibleCases = noTodoOnly ? (noTodoCases ?? []) : statusFilteredCases
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const { onScroll: onDashScroll, reset: resetDashScroll } = useScrollMemory(
    scrollRef,
    view === 'cases' ? 'cases-dashboard-scroll' : null,
    { contentSignature: visibleCases && visibleCases.length > 0 ? 1 : 0 }
  )
  useEffect(() => {
    if (!viewStateRef) return
    viewStateRef.current = { status, search, noTodoOnly, detail, historyOpen }
  }, [viewStateRef, status, search, noTodoOnly, detail, historyOpen])
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!onActiveCases) return
    if (view !== 'cases' || status !== 'active' || search || noTodoOnly) {
      onActiveCases(undefined)
      return
    }
    const error = tokenReady === false ? '계정 연결 필요' : err ? '사건 조회 실패' : undefined
    const pending = !error && (!tokenReady || loading || !cases)
    const active = pending || error ? [] : (cases ?? []).filter(c => (optimisticCaseStatus[c.id] ?? c.status) === 'active')
    onActiveCases({ cases: active, loading: pending, error })
  }, [onActiveCases, view, status, search, noTodoOnly, tokenReady, loading, cases, optimisticCaseStatus, err])
  const defaultOpenProfile = defaultOpenProfileId
    ? sshProfiles.find((p) => p.id === defaultOpenProfileId)
    : undefined
  const openDefault = (c: JsCase): void => {
    if (onOpenDefault) {
      onOpenDefault(c)
      return
    }
    if (defaultOpenProfile && onOpenRemote) onOpenRemote(c, defaultOpenProfile)
    else onOpenWorkspace(c)
  }

  const refreshActivity = (cs: JsCase[]): void => {
    const expected = loadGeneration.current
    void loadCaseActivity(cs).then((a) => { if (expected === loadGeneration.current) setActivity(a) }).catch(() => {})
    void loadFolderActivity(cs).then((f) => { if (expected === loadGeneration.current) setFolders(f) }).catch(() => {})
  }

  const load = (q?: string, refresh = false, nextStatus = status): void => {
    if (searchTimer.current) clearTimeout(searchTimer.current)
    const expected = ++loadGeneration.current
    const params = caseListParams(q, refresh, nextStatus)
    const cached = refresh ? undefined : readCachedCaseList(params)
    if (cached) {
      setCases(cached)
      setErr('')
      setLoading(false)
      refreshActivity(cached)
      return
    }
    setLoading(true)
    setErr('')
    listCasesCached(params)
      .then((r) => {
        if (expected !== loadGeneration.current) return
        if (r.ok) {
          setCases(r.cases ?? [])
          refreshActivity(r.cases ?? [])
        } else setErr(r.error ?? '불러오기 실패')
      })
      .catch((e) => { if (expected === loadGeneration.current) setErr(String(e)) })
      .finally(() => { if (expected === loadGeneration.current) setLoading(false) })
  }

  useEffect(() => {
    let alive = true
    const applyTokenStatus = (st: 'ok' | 'missing' | 'locked', refresh: boolean): void => {
      if (!alive) return
      setTokenLocked(st === 'locked')
      setTokenReady(st === 'ok')
      if (st !== 'ok') return
      void window.lt.todo.capabilities().then((r) => setCapabilities(r.ok ? r.capabilities ?? null : null)).catch(() => setCapabilities(null))
      if (refresh) {
        clearCaseListCache()
        load(initialSearch, true, initialStatus)
      } else load(initialSearch, !!onActiveCases, initialStatus)
    }
    window.lt.js.tokenStatus().then((st) => applyTokenStatus(st, false))
    // 설정창에서 토큰을 바꾸면 즉시 반영
    const onTokenUpdated = (): void => {
      void window.lt.js.tokenStatus().then((st) => applyTokenStatus(st, true))
    }
    window.addEventListener(JS_TOKEN_UPDATED_EVENT, onTokenUpdated)
    return () => { alive = false; if (searchTimer.current) clearTimeout(searchTimer.current); window.removeEventListener(JS_TOKEN_UPDATED_EVENT, onTokenUpdated) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const close = (): void => setMenu(null)
    document.addEventListener('click', close)
    document.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [])

  const saveToken = (): void => {
    const t = tokenInput.trim()
    if (!t) return
    window.lt.js.setToken(t).then(() => {
      clearCaseListCache()
      setTokenInput('')
      setTokenReady(true)
      load(undefined, true)
      onChanged?.() // 좌측 '다가오는 기일' 패널도 새로고침
    })
  }

  const onSearchChange = (v: string): void => {
    setSearch(v)
    if (onActiveCases && !v) setLoading(true)
    loadGeneration.current += 1
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => load(v.trim()), 350)
  }

  const refreshCases = (): void => {
    clearCaseListCache()
    setDetail({})
    load(searchRef.current.trim(), true, statusRef.current)
    onChanged?.()
  }

  const clearCaseExit = (id: string): void => {
    const cancel = exitCancelersRef.current.get(id)
    if (cancel) cancel()
  }

  const clearAllCaseExits = (): void => {
    for (const cancel of [...exitCancelersRef.current.values()]) cancel()
    exitCancelersRef.current.clear()
    setExitingCaseIds({})
  }

  const triggerCaseRestore = (id: string): void => {
    const existing = restoreTimersRef.current.get(id)
    if (existing) clearTimeout(existing)
    setRestoringCaseIds((prev) => ({ ...prev, [id]: Date.now() }))
    const timer = setTimeout(() => {
      restoreTimersRef.current.delete(id)
      if (!mountedRef.current) return
      setRestoringCaseIds((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, RESTORE_ANIMATION_MS)
    restoreTimersRef.current.set(id, timer)
  }

  const ensureCasePresent = (original: JsCase): void => {
    setCases((prev) => {
      if (!prev) return prev
      const idx = prev.findIndex((item) => item.id === original.id)
      if (idx !== -1) {
        if (prev[idx].status === original.status) return prev
        const next = prev.slice()
        next[idx] = { ...next[idx], status: original.status }
        return next
      }
      return [original, ...prev]
    })
  }

  const startCaseExitAnimation = (id: string, nextStatus: CaseStatusValue): { exitPromise: Promise<void>; cancelExit: () => void } => {
    const willLeave = statusRef.current !== 'all' && nextStatus !== statusRef.current
    if (!willLeave) {
      return { exitPromise: Promise.resolve(), cancelExit: () => {} }
    }
    clearCaseExit(id)
    setExitingCaseIds((prev) => ({ ...prev, [id]: nextStatus }))
    let settled = false
    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const finish = (): void => {
      if (settled) return
      settled = true
      exitCancelersRef.current.delete(id)
      if (mountedRef.current) {
        setExitingCaseIds((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
      resolveExit()
    }
    const timer = setTimeout(finish, EXIT_ANIMATION_MS)
    const cancelExit = (): void => {
      clearTimeout(timer)
      finish()
    }
    exitCancelersRef.current.set(id, cancelExit)
    return { exitPromise, cancelExit }
  }

  const commitCaseStatusAfterReview = (targetCase: JsCase, nextStatus: CaseStatusValue): void => {
    setOptimisticCaseStatus((prev) => ({ ...prev, [targetCase.id]: nextStatus }))
    const { exitPromise } = startCaseExitAnimation(targetCase.id, nextStatus)
    patchCachedCaseStatus(targetCase.id, nextStatus)
    void exitPromise.then(() => {
      if (!mountedRef.current) return
      setCases((prev) =>
        prev ? prev.map((item) => (item.id === targetCase.id ? { ...item, status: nextStatus } : item)) : prev
      )
      setOptimisticCaseStatus((prev) => {
        if (!(targetCase.id in prev)) return prev
        const next = { ...prev }
        delete next[targetCase.id]
        return next
      })
      clearCaseListCache()
      load(searchRef.current.trim(), true, statusRef.current)
      onChanged?.()
    })
  }

  const changeCaseStatus = async (c: JsCase, nextStatus: CaseStatusValue): Promise<void> => {
    const currentStatus = optimisticCaseStatus[c.id] ?? c.status
    if (!c.id || currentStatus === nextStatus) return
    if (pendingCaseOpsRef.current.has(c.id)) return
    setErr('')
    setStatusNotice('')
    const label = [c.caseNumber, c.caseName].filter(Boolean).join(' · ') || '사건'

    // 로컬 스냅샷에 이미 열린 할일이 있는 경우 불필요한 퇴장/복구 깜빡임 없이 바로 검토 모달을 연다.
    if (
      nextStatus !== 'active' &&
      snapshot?.todos &&
      !snapshot.error &&
      management.openTasks.some((todo) => todo.caseId === c.id)
    ) {
      setStatusReview({ c, target: nextStatus })
      return
    }

    const opId = ++caseOpSeqRef.current
    pendingCaseOpsRef.current.set(c.id, opId)
    setRestoringCaseIds((prev) => {
      if (!(c.id in prev)) return prev
      const next = { ...prev }
      delete next[c.id]
      return next
    })
    setOptimisticCaseStatus((prev) => ({ ...prev, [c.id]: nextStatus }))
    const { exitPromise, cancelExit } = startCaseExitAnimation(c.id, nextStatus)

    try {
      const previewRes = await window.lt.js.caseClosurePreview(c.id)
      if (!previewRes.ok || !previewRes.preview) {
        throw new Error(previewRes.error || '사건 상태 변경 정보를 불러오지 못했습니다.')
      }
      const { preview } = previewRes
      if (nextStatus !== 'active' && (preview.blocked || preview.tasks.length > 0)) {
        cancelExit()
        if (pendingCaseOpsRef.current.get(c.id) === opId) pendingCaseOpsRef.current.delete(c.id)
        if (!mountedRef.current) return
        setOptimisticCaseStatus((prev) => {
          if (!(c.id in prev)) return prev
          const next = { ...prev }
          delete next[c.id]
          return next
        })
        ensureCasePresent(c)
        setStatusReview({ c, target: nextStatus, preview })
        return
      }
      const res = await window.lt.js.updateCaseStatus(
        c.id,
        nextStatus,
        nextStatus === 'active' ? undefined : [],
        preview.version
      )
      if (!res.ok) throw new Error(res.error || '사건 상태 변경에 실패했습니다.')

      await exitPromise
      patchCachedCaseStatus(c.id, nextStatus)
      if (!mountedRef.current) {
        clearCaseListCache()
        return
      }
      if (pendingCaseOpsRef.current.get(c.id) !== opId) return
      pendingCaseOpsRef.current.delete(c.id)
      setCases((prev) =>
        prev ? prev.map((item) => (item.id === c.id ? { ...item, status: nextStatus } : item)) : prev
      )
      setOptimisticCaseStatus((prev) => {
        if (!(c.id in prev)) return prev
        const next = { ...prev }
        delete next[c.id]
        return next
      })
      const recurringNotice = res.recurringTasksNotice
      const extraNotice =
        recurringNotice && (recurringNotice.stoppedCount > 0 || recurringNotice.transferredCount > 0)
          ? ` ${recurringNotice.message}`
          : ''
      setStatusNotice(`「${label}」 상태를 ${statusKo(nextStatus)}(으)로 변경했습니다.${extraNotice}`)
      snapshot?.refresh()
      onChanged?.()
      if (pendingCaseOpsRef.current.size === 0) {
        clearCaseListCache()
        if (statusRef.current === nextStatus || statusRef.current === 'all') {
          load(searchRef.current.trim(), true, statusRef.current)
        }
      }
    } catch (e) {
      cancelExit()
      if (!mountedRef.current) {
        clearCaseListCache()
        return
      }
      if (pendingCaseOpsRef.current.get(c.id) !== opId) return
      pendingCaseOpsRef.current.delete(c.id)
      setOptimisticCaseStatus((prev) => {
        if (!(c.id in prev)) return prev
        const next = { ...prev }
        delete next[c.id]
        return next
      })
      ensureCasePresent(c)
      triggerCaseRestore(c.id)
      setErr(`「${label}」 ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const toggleHistory = (id: string): void => {
    setHistoryOpen((m) => ({ ...m, [id]: !m[id] }))
  }

  const toggleDetail = (c: JsCase): void => {
    if (detail[c.id]) {
      setDetail((d) => {
        const n = { ...d }
        delete n[c.id]
        return n
      })
      return
    }
    window.lt.js.getCase(c.id).then((r) => {
      if (r.ok && r.case) setDetail((d) => ({ ...d, [c.id]: r.case as JsCase }))
    })
  }

  // 작업일지 행 클릭 → 사건번호(없으면 사건명)로 사건을 찾아 이어하기, 사건이 없으면 폴더째 이어하기
  const norm = (v?: string | null): string => (v ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const resumeFromWorkLog = (e: WorkLogItem, options?: { newTab?: boolean }): void => {
    const target = (cases ?? []).find(
      (c) =>
        (e.caseNumber && norm(c.caseNumber) === norm(e.caseNumber)) ||
        (!e.caseNumber && e.caseName && norm(c.caseName) === norm(e.caseName))
    )
    if (target && onResumeSession) {
      onResumeSession(
        target,
        {
          sessionId: e.sessionId,
          originDevice: e.originDevice,
          title: e.title,
          mtime: e.lastTs,
          cwd: e.cwd,
          profileId: e.profileId,
          sshLabel: e.sshLabel,
          workSummary: e.workSummary
        },
        options?.newTab
      )
    } else if (onResumePath && e.cwd)
      onResumePath(e.sessionId, e.cwd, e.title, e.profileId, options?.newTab, e.originDevice)
  }

  // ── 토큰 미설정: 연결 + 가입 유도 ──
  if (tokenReady === false) {
    return (
      <div className="dash-token">
        <h2>JuriSupport 연결</h2>
        {tokenLocked && (
          <p className="dash-err">
            저장된 토큰을 불러오지 못했습니다. 앱 업데이트 후 키체인(암호 저장소) 접근이
            초기화되면 생기는 현상입니다 — 아래에 토큰을 다시 붙여넣으면 됩니다.
          </p>
        )}
        <p className="muted">
          사건 관리·일정·당사자를 JuriSupport에서 가져와 이 화면에서 바로 다룹니다.
        </p>
        <div className="dash-signup">
          <span className="muted small">아직 계정이 없으세요?</span>
          <button className="dash-link" onClick={() => openExt(SIGNUP_URL)}>
            JuriSupport 무료로 시작하기 →
          </button>
        </div>
        <p className="muted small dash-or">이미 가입했다면, 웹 → 프로필 → MCP 연결에서 토큰 발급</p>
        <textarea
          className="dash-token-input"
          placeholder="MCP 토큰(eyJ…) 붙여넣기"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
        />
        <button className="dash-token-save" onClick={saveToken} disabled={!tokenInput.trim()}>
          연결
        </button>
      </div>
    )
  }

  return (
    <div className="dash">
      <div className="dash-bar">
        <input
          className="dash-search"
          placeholder="사건번호·사건명·당사자·법원·재판부 검색"
          aria-label="사건 검색"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
        />
        <button
          className={`dash-btn${view === 'log' ? ' on' : ''}`}
          title="날짜별 작업일지"
          aria-label="날짜별 작업일지"
          onClick={() => {
            if (onOpenWorkLog) onOpenWorkLog()
            else setView(view === 'log' ? 'cases' : 'log')
          }}
        >
          <IconWorkLog size={15} />
        </button>
        <button className="dash-btn" title="새로고침" aria-label="새로고침" onClick={refreshCases}>
          <IconSync size={15} />
        </button>
        <button
          className="dash-btn"
          title="토큰 재설정"
          aria-label="토큰 재설정"
          onClick={() => {
            clearCaseListCache()
            setTokenReady(false)
            setCases(null)
          }}
        >
          <IconSettings size={15} />
        </button>
      </div>

      {view === 'log' && (
        <WorkLogView onResume={onResumeSession || onResumePath ? resumeFromWorkLog : undefined} />
      )}

      {view === 'cases' && (
        <>
      <div className="dash-filter-bar">
        <div className="todo-tabs" role="tablist">
          {STATUS_TABS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={status === option.value}
              className={`todo-tab ${status === option.value ? 'on' : ''}`}
              onClick={() => {
                if (status === option.value) return
                clearAllCaseExits()
                setStatus(option.value)
                resetDashScroll()
                load(search.trim(), false, option.value)
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
        {snapshot && (
          <>
            <span className="dash-filter-divider" aria-hidden="true" />
            <button
              type="button"
              className={`todo-tab dash-filter-toggle${noTodoOnly ? ' on' : ''}`}
              aria-pressed={noTodoOnly}
              title="열린 할 일이 없는 사건만 보기"
              onClick={() => {
                setNoTodoOnly((prev) => !prev)
                resetDashScroll()
              }}
            >
              할 일 없음{noTodoCount !== null ? ` (${noTodoCount})` : ''}
            </button>
          </>
        )}
      </div>

      <div className="dash-scroll" ref={scrollRef} onScroll={onDashScroll}>
      {snapshot && <div className="case-management-tools"><button className="todo-small" disabled={loading || snapshot.loading || !!snapshot.error || !caseUi?.state} onClick={() => { const expected = loadGeneration.current; setErr(''); void listCasesCached({ refresh: true }).then((result) => { if (expected !== loadGeneration.current) return; if (!result.ok || !result.cases) throw new Error(result.error || '정리할 사건 조회 실패'); snapshot.refresh(); setRecoveryCases(result.cases) }).catch((e) => setErr(String(e))) }}>한 사건씩 정리{caseUi?.state?.ui.recovery.caseId ? ' 이어가기' : ''}</button>{snapshot.error && <p className="dash-err" role="alert">할일 조회 실패: {snapshot.error} · 이전 자료가 표시될 수 있습니다.</p>}{caseUi?.error && <p className="dash-err" role="alert">{caseUi.error} <button className="todo-small" onClick={() => void caseUi.refresh()}>선택 다시 불러오기</button></p>}</div>}
      {loading && !cases && <p className="muted pad">불러오는 중…</p>}
      {noTodoOnly && !todosReady && (
        snapshot?.error ? (
          <div className="dash-empty">
            <p>할 일 목록을 불러오지 못해 필터를 적용할 수 없습니다.</p>
            <button type="button" className="todo-small" onClick={() => { setNoTodoOnly(false); resetDashScroll() }}>
              필터 해제
            </button>
          </div>
        ) : (
          <p className="muted pad">할 일 목록을 불러오는 중…</p>
        )
      )}
      {statusNotice && (
        <p className="todo-notice pad" role="status">
          {statusNotice}
        </p>
      )}
      {err && (
        <p className="dash-err pad" role="alert">
          오류: {err}
          {/session|초기화|토큰/i.test(err) && ' — ⚙에서 토큰을 다시 설정해 보세요.'}
        </p>
      )}

      {/* 사건 없음 → 가입/추가 유도 */}
      {noTodoOnly && todosReady && visibleCases && visibleCases.length === 0 && !loading && !search && (statusFilteredCases?.length ?? 0) > 0 && (
        <div className="dash-empty">
          <p>{status === 'all' ? '할 일이 없는 사건이 없습니다.' : `${statusKo(status)} 사건 중 할 일이 없는 사건이 없습니다.`}</p>
          <button type="button" className="todo-small" onClick={() => { setNoTodoOnly(false); resetDashScroll() }}>
            전체 사건 보기
          </button>
        </div>
      )}
      {(!noTodoOnly || (todosReady && (statusFilteredCases?.length ?? 0) === 0)) && visibleCases && visibleCases.length === 0 && !loading && !search && (
        <div className="dash-empty">
          <p>{status === 'all' ? '등록된 사건이 없습니다.' : `${statusKo(status)} 사건이 없습니다.`}</p>
          {status === 'all' && (
            <>
              <button className="dash-link" onClick={() => openExt(CASES_URL)}>
                JuriSupport에서 사건 추가하기 →
              </button>
              <button className="dash-link sub" onClick={() => openExt(SIGNUP_URL)}>
                JuriSupport 둘러보기 / 가입
              </button>
            </>
          )}
        </div>
      )}
      {(!noTodoOnly || todosReady) && visibleCases && visibleCases.length === 0 && !loading && search && (
        <p className="muted pad">{noTodoOnly ? '할 일이 없는 사건 중 검색 결과가 없습니다.' : '검색 결과가 없습니다.'}</p>
      )}

      <div className="dash-list">
        {visibleCases?.map((c) => {
          const row = rowsByCase.get(c.id)
          const next = row?.nextTask
          const h = nextHearing(c)
          const client = partyNames(c.parties, 'client')
          const opponent = partyNames(c.parties, 'opponent')
          const det = detail[c.id]
          const activeDetailHearings = det?.hearings.filter(isActiveHearing) ?? []
          const act = activity[c.id]
          const memo = (det?.memo ?? c.memo)?.trim()
          const isExiting = !!exitingCaseIds[c.id]
          const isRestoring = !!restoringCaseIds[c.id]
          return (
            <div
              key={c.id}
              className={`case-card${isExiting ? ' is-exiting' : ''}${isRestoring ? ' is-restoring' : ''}`}
              onClick={() => { if (!isExiting) openDefault(c) }}
              onContextMenu={(e) => {
                if (isExiting) return
                e.preventDefault()
                setMenu({ x: e.clientX, y: e.clientY, c })
              }}
              title="클릭 → 작업환경 열기 · 우클릭 → 메뉴"
            >
              <div className="case-top">
                <span className="case-no">{c.caseNumber || '(사건번호 미정)'}</span>
                <span className={`case-status st-${c.status}`}>{statusKo(c.status)}</span>
              </div>
              <div className="case-name">{c.caseName || '(사건명 없음)'}</div>
              <div className="case-meta">
                {c.court && <span className="case-court">{c.court}</span>}
                {c.division && <span className="case-div">{c.division}</span>}
                {c.caseType && (
                  <span className="case-type">{CASE_TYPE_KO[c.caseType] ?? c.caseType}</span>
                )}
              </div>
              {h && (
                <div className="case-hearing">
                  <span className="case-hdate">{h.when}</span> {h.note}
                </div>
              )}
              {snapshot && <div className="case-next-task" onClick={(e) => e.stopPropagation()}>
                <strong>{next ? `${row?.selectionKind === 'selected' ? '선택한 다음 할일' : row?.selectionKind === 'waiting' ? '기다리는 중' : '추천 다음 할일'} · ${next.title}` : snapshot.loading || !snapshot.todos ? '다음 할일 조회 중…' : '조회 가능한 다음 할일 없음'}</strong>{next && <> <RecurrenceBadge recurrence={next.recurrence} occurrence={next.recurrenceOccurrence} /></>}
                {next && <p className="muted small">{next.assigneeName ? `담당 ${next.assigneeName} · ` : ''}{next.dueDate ? `기한 ${kstDateKey(next.dueDate) || '날짜 확인 필요'}` : '계획 미정'}{next.waitingFor ? ` · 대기 ${next.waitingFor} · ${next.reviewAt ? `재확인 ${kstDateKey(next.reviewAt) || '날짜 확인 필요'}` : '재확인일 확인 필요'}` : ''}</p>}
                {!!row?.reasons.length && <p className="todo-warning">{row.reasons.join(' · ')}</p>}
                <div className="todo-actions">{next && onStartTask && <button className="todo-primary" onClick={() => { void Promise.resolve().then(() => onStartTask(next)).catch((e) => setErr(String(e))) }}>이어서 작업</button>}{!next && <button className="todo-small" onClick={() => openDefault(c)}>사건 작업환경 열기</button>}<button className="todo-small" onClick={() => setTaskCase(c)}>다음 할일 선택·새 할일</button>{onOpenTodos && <button className="todo-small" onClick={() => onOpenTodos(c.id)}>전체 업무 보기</button>}</div>
              </div>}
              {(client || opponent || memo || (act && act.sessions.length > 0)) && (
                <details className="case-card-more" onClick={(e) => e.stopPropagation()}>
                  <summary>
                    {[
                      (client || opponent) ? `당사자 ${[client, opponent].filter(Boolean).join(' / ')}` : undefined,
                      memo ? '메모' : undefined,
                      act && act.sessions.length > 0 ? `AI 이력 ${act.total}건` : undefined
                    ].filter(Boolean).join(' · ')}
                  </summary>
                  {(client || opponent) && (
                    <div className="case-parties">
                      {client && <span className="pty pty-client">의뢰인 {client}</span>}
                      {opponent && <span className="pty pty-opp">상대 {opponent}</span>}
                    </div>
                  )}
                  {memo && (
                    <div className="case-memo" title={memo}>
                      {memo}
                    </div>
                  )}
                  {act && act.sessions.length > 0 && (
                    <div className="case-activity">
                      {act.sessions.slice(0, 2).map((s) => (
                        <div key={s.sessionId} className="ca-line" title={s.workSummary || s.title}>
                          <span className="ca-time">{agoLabel(s.mtime)}</span> ·{' '}
                          {s.title || '(제목 없음)'}
                        </div>
                      ))}
                      {act.sessions[0]?.workSummary && (
                        <div className="ca-summary">{act.sessions[0].workSummary}</div>
                      )}
                      <button
                        className="ca-more"
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleHistory(c.id)
                        }}
                      >
                        AI 작업 이력 {act.total}건 {historyOpen[c.id] ? '▴' : '▾'}
                      </button>
                    </div>
                  )}
                  {historyOpen[c.id] && <CaseActivityTimeline c={c} onResume={onResumeSession} />}
                </details>
              )}
              {det && (
                <div className="case-detail" onClick={(e) => e.stopPropagation()}>
                  {activeDetailHearings.length > 0 && (
                    <div className="cd-section">
                      <div className="cd-h">기일</div>
                      {activeDetailHearings
                        .slice()
                        .sort(
                          (a, b) =>
                            new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime()
                        )
                        .map((hh, i) => (
                          <div key={i} className="cd-row">
                            <span className="case-hdate">{fmtDate(hh.dateTime)}</span>{' '}
                            {formatHearingLabel(det, hh, { locationFirst: true })}
                          </div>
                        ))}
                    </div>
                  )}
                  {det._count && (
                    <div className="cd-counts muted small">
                      당사자 {det._count.parties} · 기일 {det._count.hearings} · 진행{' '}
                      {det._count.progresses} · 문서 {det._count.documents}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {!noTodoOnly && folders.length > 0 && (
        <div className="dash-folders">
          <div className="df-head">
            폴더 작업 <span className="df-sub">사건 미연결</span>
          </div>
          <div className="dash-list">
            {folders.map((f) => (
              <div key={f.key} className="case-card folder-card">
                <div className="case-top">
                  <span className="case-no">📁 {f.folderName}</span>
                  {f.sshLabel && <span className="cat-ssh">{f.sshLabel}</span>}
                </div>
                {f.sessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className={`ca-line${onResumePath && !f.profileId ? ' clickable' : ''}`}
                    title={onResumePath && !f.profileId ? '클릭 → 이 세션 이어서 열기' : s.title}
                    onClick={() => {
                      if (onResumePath && !f.profileId) onResumePath(s.sessionId, s.cwd ?? f.cwd, s.title, undefined, undefined, s.originDevice)
                    }}
                  >
                    <span className="ca-time">{agoLabel(s.mtime)}</span> ·{' '}
                    {s.title || '(제목 없음)'}
                  </div>
                ))}
                {f.sessions[0]?.workSummary && (
                  <div className="ca-summary">{f.sessions[0].workSummary}</div>
                )}
                {f.total > f.sessions.length && (
                  <div className="muted small">…외 {f.total - f.sessions.length}건</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      </div>
        </>
      )}

      {taskCase && snapshot && <TodoDialog title={`${taskCase.caseName || taskCase.caseNumber || '사건'} · 할일`} onClose={() => setTaskCase(null)}>{caseUi?.error && <p className="dash-err" role="alert">{caseUi.error} <button className="todo-small" onClick={() => void caseUi.refresh()}>선택 다시 불러오기</button></p>}<CaseTaskPanel c={taskCase} todos={management.openTasks.filter((todo) => todo.caseId === taskCase.id)} caseUi={caseUi} capabilities={capabilities} onChanged={changedTasks} onStartTask={onStartTask} onAskNextAction={onAskNextAction} /></TodoDialog>}
      {statusReview && (
        <CaseTaskReview
          closureSupported={capabilities?.caseClosure !== false}
          caseId={statusReview.c.id}
          title={[statusReview.c.caseNumber, statusReview.c.caseName].filter(Boolean).join(' · ') || '사건'}
          initialTarget={statusReview.target}
          initialPreview={statusReview.preview}
          onClose={() => setStatusReview(null)}
          onChanged={(changedTarget, recurringNotice) => {
            const targetCase = statusReview.c
            const extraNotice =
              recurringNotice && (recurringNotice.stoppedCount > 0 || recurringNotice.transferredCount > 0)
                ? ` ${recurringNotice.message}`
                : ''
            setStatusNotice(`「${[targetCase.caseNumber, targetCase.caseName].filter(Boolean).join(' · ') || '사건'}」 상태를 변경했습니다.${extraNotice}`)
            setStatusReview(null)
            if (changedTarget && ['active', 'closed', 'archived'].includes(changedTarget)) {
              commitCaseStatusAfterReview(targetCase, changedTarget as CaseStatusValue)
            } else {
              refreshCases()
            }
            snapshot?.refresh()
          }}
        />
      )}
      {recoveryCases && snapshot && caseUi && <CaseRecovery cases={recoveryCases} snapshot={snapshot} caseUi={caseUi} capabilities={capabilities} hearings={hearings} onClose={() => setRecoveryCases(null)} onChanged={changedTasks} onStartTask={onStartTask} onAskNextAction={onAskNextAction} />}
      {menu && (
        <CaseContextMenu
          menu={menu}
          onClose={() => setMenu(null)}
          onOpenWorkspace={onOpenWorkspace}
          onOpenRemote={onOpenRemote}
          sshProfiles={sshProfiles}
          defaultOpenProfileId={defaultOpenProfileId}
          onPickRecords={onPickRecords}
          onBrief={onBrief}
          onHearingRecord={onHearingRecord}
          onActivity={(target) => toggleHistory(target.id)}
          onDetail={toggleDetail}
          onChangeStatus={capabilities?.caseClosure !== false ? changeCaseStatus : undefined}
          onManageCase={capabilities?.caseClosure !== false ? (target) => setStatusReview({ c: target, target: target.status === 'active' ? 'closed' : 'active' }) : undefined}
        />
      )}
    </div>
  )
}

export default function CasesDashboard(props: Parameters<typeof CasesDashboardContent>[0]): JSX.Element {
  const [account, setAccount] = useState(0)
  useEffect(() => {
    const reset = (): void => {
      clearCaseListCache()
      invalidateCaseActivity()
      clearSavedScroll('cases-dashboard-scroll')
      if (props.viewStateRef) props.viewStateRef.current = null
      setAccount((value) => value + 1)
    }
    window.addEventListener(JS_TOKEN_UPDATED_EVENT, reset)
    return () => window.removeEventListener(JS_TOKEN_UPDATED_EVENT, reset)
  }, [props.viewStateRef])
  return <CasesDashboardContent key={account} {...props} />
}
