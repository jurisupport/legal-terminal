import type { SessionBoardItem, SessionBoardSummary, SessionBoardLane, SessionBoardQuickFilter, SessionBoardTarget, SessionBoardView } from './sessionBoard'
import type { TodoFilter } from './todoSummary'

export const DECK_BRIDGE_DEFAULT_PORT = 17420

export interface DeckTaskItem {
  id: string
  caseId?: string
  caseTitle?: string
  title: string
  sessionId?: string
  provider?: string
  status?: 'idle' | 'working' | 'done' | 'doneWithoutReply' | 'question' | 'error'
  statusLabel?: string
  active?: boolean
  attention?: boolean
  originDevice?: 'android' | 'desktop'
  updatedAt?: number
}

export interface DeckCaseItem {
  id: string
  title: string
  caseNumber?: string
  caseName?: string
  participants?: string
  court?: string
  subtitle: string
  open: boolean
  active: boolean
  status?: string
  noticeCount: number
  updatedAt: number
  tasks: DeckTaskItem[]
}

export interface DeckPendingPermission {
  requestId: string
  sessionId: string
  toolName: string
  title?: string
  displayName?: string
  description?: string
  inputPreview: string
}

export interface DeckPendingDialogOption {
  id: string
  label: string
  description?: string
}

export interface DeckPendingDialogQuestion {
  id: string
  question: string
  header?: string
  options: DeckPendingDialogOption[]
  multiSelect?: boolean
}

export interface DeckPendingDialog {
  dialogId: string
  sessionId: string
  title: string
  questions: DeckPendingDialogQuestion[]
}

export interface DeckBoardCard {
  key: string
  overrideKey: string
  lane: SessionBoardLane
  isLive: boolean
  isRemoteLive?: boolean
  tabId?: string
  sessionId?: string
  title: string
  caseLabel: string
  cwd?: string
  profileId?: string
  provider?: string
  originDevice?: 'android' | 'desktop'
  statusBadge: string
  statusTone: 'running' | 'review' | 'attention' | 'error' | 'done'
  attention: boolean
  manuallyCompleted: boolean
  lastTs: number
}

export interface DeckBoardSnapshot {
  includesWorkLog?: boolean
  unified?: boolean
  open: boolean
  view: SessionBoardView
  quickFilter: SessionBoardQuickFilter
  counts: {
    running: number
    review: number
    done: number
    total: number
  }
  items: DeckBoardCard[]
}

export function buildDeckBoardSnapshot(
  items: SessionBoardItem[],
  summary: SessionBoardSummary,
  open: boolean,
  view: SessionBoardView,
  quickFilter: SessionBoardQuickFilter,
  includesWorkLog: boolean
): DeckBoardSnapshot {
  // 완료 처리 결과와 현재 탭의 완료 여부를 확인할 수 있도록 세 상태를 전달한다.
  const cards = items.map((item) => ({
    key: item.key,
    overrideKey: item.overrideKey,
    lane: item.lane,
    isLive: item.isLive,
    isRemoteLive: item.isRemoteLive,
    tabId: item.tabId,
    sessionId: item.sessionId,
    title: item.title,
    caseLabel: item.caseLabel,
    cwd: item.cwd,
    profileId: item.profileId,
    provider: item.provider,
    originDevice: item.originDevice,
    statusBadge: item.statusBadge,
    statusTone: item.statusTone,
    attention: item.attention,
    manuallyCompleted: item.manuallyCompleted,
    lastTs: item.lastTs
  }))
  return {
    open,
    unified: true,
    includesWorkLog,
    view,
    quickFilter,
    counts: {
      running: summary.runningCount,
      review: summary.reviewCount,
      done: summary.doneCount,
      total: summary.total
    },
    items: cards
  }
}

export interface DeckTodoItem {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed'
  caseId?: string
  caseLabel: string
  folderPath?: string
  dueDate?: string
  reviewAt?: string
  waitingFor?: string
  reasons: string[]
  overdueDays?: number
  isOverdue: boolean
  isToday: boolean
  isReviewDue: boolean
  isImportant: boolean
  isFocus: boolean
  isAttention: boolean
  isCurrentCase: boolean
  isSelectedWorkspaceTask: boolean
  hasOpenChildren: boolean
}

export interface DeckTodoSnapshot {
  hasToken: boolean
  loading: boolean
  error?: string
  counts: {
    priority: number
    attention: number
    overdue: number
    today: number
    inProgress: number
    currentCase: number
    total: number
  }
  selectedTodoId: string | null
  items: DeckTodoItem[]
}

export interface DeckStateSnapshot {
  version: 1
  updatedAt: number
  appVersion?: string
  windowId?: number
  mode: string
  sidebarView: string
  activeCaseId: string | null
  activeCaseTitle: string
  activeSessionId: string | null
  activeSessionTitle: string
  activeSessionStatus: string | null
  totalNoticeCount: number
  board: DeckBoardSnapshot
  todoControls?: boolean
  todos?: DeckTodoSnapshot
  cases: DeckCaseItem[]
  /** Active cases pinned to this window's deck across workspace changes. */
  allCases?: {
    requestId: string
    items: { id: string; caseName: string; caseNumber: string; status: string }[]
    loading: boolean
    error?: string
  }
  sessions: DeckTaskItem[]
  allLiveSessions: DeckTaskItem[]
  pendingPermissions: DeckPendingPermission[]
  pendingDialogs: DeckPendingDialog[]
}

export type DeckActionCommand =
  | { type: 'focus_window' }
  | { type: 'focus_case'; caseId: string }
  | { type: 'open_cases'; windowId: number; requestId: string }
  | { type: 'open_registered_case'; caseId: string; windowId: number; requestId: string }
  | { type: 'next_attention' }
  | { type: 'acknowledge_all_attention' }
  | {
      type: 'focus_session'
      caseId?: string
      tabId?: string
      sessionId?: string
      cwd?: string
      title?: string
      profileId?: string
      provider?: string
      originDevice?: 'android' | 'desktop'
    }
  | { type: 'new_task'; caseId?: string }
  | { type: 'general_chat' }
  | { type: 'stop_session'; sessionId?: string }
  | {
      type: 'approve_permission'
      sessionId: string
      requestId: string
      decision: 'allow' | 'reject'
      remember?: boolean
    }
  | {
      type: 'answer_dialog'
      sessionId: string
      dialogId: string
      answers?: Record<string, string>
      response?: string
      cancelled?: boolean
    }
  | {
      type: 'open_board'
      view?: SessionBoardView
      quickFilter?: SessionBoardQuickFilter
    }
  | { type: 'close_board' }
  | { type: 'toggle_board'; view?: SessionBoardView }
  | { type: 'board_set_filter'; quickFilter: SessionBoardQuickFilter }
  | (SessionBoardTarget & { type: 'board_toggle_done'; done: boolean; windowId?: number; activeOnly?: boolean })
  | { type: 'todo_start'; windowId?: number; todoId: string; showCard?: boolean }
  | { type: 'todo_set_status'; windowId?: number; todoId: string; status: 'pending' | 'in_progress' | 'completed' }
  | { type: 'todo_manual_next'; windowId?: number; todoId: string }
  | { type: 'todo_create'; windowId: number }
  | { type: 'todo_run_ai'; windowId: number; todoId: string }
  | { type: 'todo_start_ai'; todoId: string }
  | { type: 'open_todos'; windowId?: number; filter?: TodoFilter }

export const DECK_BOARD_CONTROL_EVENT = 'lt:deck-board-control'
export const DECK_BOARD_STATE_EVENT = 'lt:deck-board-state'

export interface DeckBoardControlDetail {
  view?: SessionBoardView
  quickFilter?: SessionBoardQuickFilter
  toggleDone?: SessionBoardTarget & { done: boolean }
}
