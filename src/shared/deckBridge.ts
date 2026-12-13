import type { SessionBoardLane, SessionBoardQuickFilter, SessionBoardView } from './sessionBoard'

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

export interface DeckStateSnapshot {
  version: 1
  updatedAt: number
  appVersion?: string
  mode: string
  sidebarView: string
  activeCaseId: string | null
  activeCaseTitle: string
  activeSessionId: string | null
  activeSessionTitle: string
  activeSessionStatus: string | null
  totalNoticeCount: number
  board: DeckBoardSnapshot
  cases: DeckCaseItem[]
  sessions: DeckTaskItem[]
  allLiveSessions: DeckTaskItem[]
  pendingPermissions: DeckPendingPermission[]
  pendingDialogs: DeckPendingDialog[]
}

export type DeckActionCommand =
  | { type: 'focus_window' }
  | { type: 'focus_case'; caseId: string }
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
  | {
      type: 'board_toggle_done'
      overrideKey: string
      done: boolean
      sessionId?: string
      tabId?: string
      lastTs?: number
    }

export const DECK_BOARD_CONTROL_EVENT = 'lt:deck-board-control'
export const DECK_BOARD_STATE_EVENT = 'lt:deck-board-state'

export interface DeckBoardControlDetail {
  view?: SessionBoardView
  quickFilter?: SessionBoardQuickFilter
  toggleDone?: { overrideKey: string; done: boolean }
}
