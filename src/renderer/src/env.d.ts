/// <reference types="vite/client" />
import type { SharedUiOperation, SharedUiResult } from '../../shared/sharedUiState'
import type { SpeakerReviewInput, SpeakerReviewResult, DictationKeyStatus, DictationProvider, DictationTranscribeInput, DictationTranscribeResult } from '../../shared/dictation'
export type { DictationContext, DictationSegment, DictationTranscribeInput, DictationTranscribeResult } from '../../shared/dictation'
import type { DictationBackup, DictationBackupQuery, DictationCheckpoint } from '../../shared/dictationRecovery'
import type { ClaudeRemoteControlApi, RemoteControlConnection } from '../../shared/claudeRemoteControl'
import type { CaseManagementState, CaseManagementPatch } from '../../shared/caseManagement'
import type { BoardApi } from '../../shared/workBoard'
import type { RemotionPreviewOptions, RemotionPreviewSelection, RemotionPreviewResult } from '../../shared/remotionPreview'
import type { MediaApi, MediaSelection, MediaViewState } from '../../shared/media'
import type { AgentWorkspaceContext } from '../../shared/agentWorkspaceContext'
import type { AgentCompareConfig } from '../../shared/compareMode'
export type { AgentCompareConfig }
import type { SendClaudeOptions } from '../../shared/claudeAsk'
import type { Project, ProjectFolderLink, ProjectInput } from '../../shared/project'
import type { RecurringTasksNotice, TaskRecurrence, TaskRecurrenceFrequency } from '../../shared/todoSummary'
import type { TodoFolderInput, TodoFolderLink } from '../../shared/todoFolder'
export type { RecurringTasksNotice, TaskRecurrence, TaskRecurrenceFrequency, TodoFolderInput, TodoFolderLink }

export type SetupItemState = 'ok' | 'warn' | 'missing' | 'off'

export interface SetupAction {
  label: string
  kind: 'install' | 'connect' | 'link'
  command?: string
  url?: string
}

export interface SetupItem {
  id: 'claude' | 'plugin' | 'connection' | 'codex' | 'polish' | 'ecourt'
  label: string
  state: SetupItemState
  detail: string
  optional?: boolean
  actions: SetupAction[]
}

export interface SetupStatus {
  items: SetupItem[]
  ready: boolean
}

export interface SshConn {
  host: string
  user: string
  port?: number
  identityFile?: string
  remoteControl?: boolean
}

export interface SshProfile extends SshConn {
  id: string
  label: string
  draftsRoot?: string
  recordsRoot?: string
  quickStartPaths?: string[]
}

export interface RemoteEntry {
  name: string
  path: string
  isDir: boolean
  mtimeMs?: number
}

export interface FsListOptions {
  refresh?: boolean
}

export interface FileSignature {
  size: number
  mtimeMs?: number
}

export interface FsWriteTextOptions {
  expected?: FileSignature
}

export type FsWriteTextResult =
  | { ok: true; stat?: FileSignature }
  | { ok: false; error?: string; conflict?: boolean; stat?: FileSignature }

export interface FsDownloadProgress {
  id: string
  source: string
  name: string
  isDir: boolean
  phase: 'preparing' | 'downloading' | 'done' | 'error'
  totalFiles: number
  completedFiles: number
  totalBytes?: number
  downloadedBytes?: number
  currentFile?: string
  destPath?: string
  error?: string
}

export interface FsWatchEvent {
  dir: string
  path?: string
  eventType?: string
}

export interface FolderMatchSuggestion {
  path: string
  name: string
  reason: string
  score: number
}

export interface PtyCreateOpts {
  id: string
  cwd?: string
  cols: number
  rows: number
  autoLaunchAgent?: AgentProvider
  autoLaunchClaude?: boolean
  resumeSessionId?: string
  ssh?: SshConn
}

export interface TerminalTabPayload {
  selectedTaskId?: string
  contextKind?: 'case' | 'global' | 'folder' | 'project'
  projectId?: string
  todoManagement?: boolean
  id: string
  title: string
  kind?: 'terminal' | 'agent'
  caseTabId?: string
  cwd: string
  recordsFolder?: string
  suggestedRecords?: string
  suggestedRecordOptions?: FolderMatchSuggestion[]
  autoClaude?: boolean
  autoAgent?: AgentProvider
  agentProvider?: AgentProvider
  jsId?: string
  court?: string
  division?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  memo?: string
  originDevice?: 'android' | 'desktop'
  sessionTitle?: string
  renamed?: boolean
  createdAt?: number
  updatedAt?: number
  lastPromptAt?: number
  resumeSessionId?: string
  ssh?: SshConn
  sshLabel?: string
  profileId?: string
  side?: 'left' | 'right'
}

export interface DocumentTabPayload {
  id?: string
  title: string
  kind?: 'markdown' | 'mdview' | 'file' | 'pdf' | 'image' | 'hwp' | 'docx' | 'csv' | 'settings' | 'hearing' | 'media'
  caseTabId?: string
  path?: string
  side?: 'left' | 'right'
  mediaState?: MediaViewState
}

export type TabPayload =
  | {
      kind: 'doc'
      tab?: DocumentTabPayload
      path?: string
      title?: string
      side?: 'left' | 'right'
    }
  | { kind: 'terminal'; tab: TerminalTabPayload }

export interface NewWindowOptions {
  docOnly?: boolean
  tabs?: TabPayload[]
  termOnly?: boolean
}

export interface TabMoveResult {
  action: 'moved' | 'none'
  removeSource?: boolean
}

export interface WorkspaceDocTabPayload {
  id: string
  title: string
  kind: 'markdown' | 'mdview' | 'file' | 'pdf' | 'image' | 'hwp' | 'docx' | 'csv' | 'settings' | 'hearing' | 'media'
  caseTabId?: string
  path?: string
  side?: 'left' | 'right'
  mediaState?: MediaViewState
}

export interface WorkspaceCaseTabPayload {
  selectedTaskId?: string
  contextKind?: 'case' | 'global' | 'folder' | 'project'
  id: string
  name: string
  drafts: string
  records?: string
  suggestedRecords?: string
  suggestedRecordOptions?: FolderMatchSuggestion[]
  meta?: {
    contextKind?: 'case' | 'global' | 'folder' | 'project'
    projectId?: string
    jsId?: string
    court?: string
    division?: string
    caseNumber?: string
    caseName?: string
    client?: string
    opponent?: string
    partyNames?: string
    memo?: string
  }
  ssh?: SshConn
  sshLabel?: string
  profileId?: string
  remotePath?: string
  activeDocId?: string
  activeTermId?: string
  activeWork?: { left?: string; right?: string }
  updatedAt?: number
  lastPromptAt?: number
  workspaceOpenedAt?: string
}

export interface DocumentDraftIdentity {
  path?: string
  draftId?: string
}

export interface DocumentDraftEntry {
  key: string
  path?: string
  draftId?: string
  title: string
  content: string
  savedAt: string
}

export interface DocumentDraftHistoryEntry {
  id: string
  key: string
  path?: string
  draftId?: string
  title: string
  content: string
  savedAt: string
}

export interface WorkspaceSnapshot {
  version: number
  savedAt: string
  workspaceId?: string
  workspaceLabel?: string
  workspaceDevice?: string
  workspaceOpen?: boolean
  workspaceOpenedAt?: string
  workspaceStateOnly?: boolean
  workspaceReopen?: boolean
  workspaceIntentId?: string
  reopenAgentTabs?: TerminalTabPayload[]
  closedAgentTabs?: import('../../shared/workspaceAgentTabs').SharedAgentTabIdentity[]
  mode: 'explorer' | 'cases' | 'viewer' | 'todos'
  docs: WorkspaceDocTabPayload[]
  terminals: TerminalTabPayload[]
  caseTabs?: WorkspaceCaseTabPayload[]
  activeDoc?: string
  activeTerm?: string
  activeCaseTabId?: string
  activeWork?: { left?: string; right?: string }
  currentCase?: unknown
  pdfStatus?: Record<string, unknown>
  crop?: { on: boolean; ratio: number }
}

export interface WorkspaceEntry {
  id: string
  label: string
  savedAt: string
  path: string
  docs: number
  terminals: number
  cwd?: string
  folderName?: string
  caseNumber?: string
  caseName?: string
  court?: string
  division?: string
  client?: string
  recordsFolder?: string
  profileId?: string
  sshLabel?: string
  searchText?: string
}

export interface WorkspaceSaveResult {
  ok: boolean
  path?: string
  savedAt?: string
  entry?: WorkspaceEntry
  error?: string
  canceled?: boolean
}

export interface WorkspaceLoadResult {
  ok: boolean
  path?: string
  snapshot?: WorkspaceSnapshot | null
  entry?: WorkspaceEntry
  error?: string
  canceled?: boolean
}

export interface WorkspaceListResult {
  ok: boolean
  entries?: WorkspaceEntry[]
  error?: string
}

export interface AutomaticWorkspaceLocation {
  caseId?: string
  projectId?: string
  cwd: string
  profileId?: string
  ssh?: SshConn
}

export interface AutomaticWorkspaceLoadResult {
  ok: boolean
  local?: WorkspaceLoadResult
  remote?: WorkspaceLoadResult
  error?: string
}

export interface SessionSearchContext {
  projectId?: string
  query?: string
  displayTitle?: string
  caseNumber?: string
  caseName?: string
  court?: string
  client?: string
  opponent?: string
  partyNames?: string
  folderName?: string
  recordsFolder?: string
  profileId?: string
  sshLabel?: string
}

export interface SessionListEntry {
  originDevice?: 'android' | 'desktop'
  sessionId: string
  title?: string
  transcriptTitle?: string
  mtime: number
  lastPromptAt?: number
  cwd?: string
  displayTitle?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  folderName?: string
  indexed?: boolean
}

export interface SessionRememberInput extends SessionSearchContext {
  originDevice?: 'android' | 'desktop'
  sessionId: string
  cwd: string
  title?: string
  transcriptTitle?: string
  workSummary?: string
  workSummaryAt?: number
  workSummaryAtTurn?: number
  mtime?: number
  lastPromptAt?: number
  ssh?: SshConn
}

export interface CaseActivityQuery {
  cases: { id: string; caseNumber?: string | null; caseName?: string | null }[]
  limitPerCase?: number
}

export interface CaseSessionSummary {
  originDevice?: 'android' | 'desktop'
  sessionId: string
  title?: string
  mtime: number
  cwd?: string
  profileId?: string
  sshLabel?: string
  workSummary?: string
  workSummaryAt?: number
}

export interface CaseActivity {
  sessions: CaseSessionSummary[]
  lastActivity: number
  total: number
}

export interface WorkLogItem {
  originDevice?: 'android' | 'desktop'
  provider?: AgentProvider
  sessionId: string
  cwd?: string
  profileId?: string
  sshLabel?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  folderName?: string
  title?: string
  workSummary?: string
  count: number // 그날 사용자 지시 수 (인덱스 폴백 행은 0). 업무 보드 묶음은 카드 수
  firstText?: string // 그날 첫 지시
  firstTs?: number
  lastTs: number
  who?: string
  departments?: string[]
  departmentSource?: DepartmentSource
  departmentReason?: string
  files?: WorkLogFile[]
  status?: WorkLogStatus
  statusReason?: string
  costUsd?: number
  board?: WorkLogBoard
}

export type DepartmentSource = 'direct' | 'confirmed' | 'none' | 'suggested' | 'card'

export interface WorkLogDepartment {
  name: string
  color: string
  description?: string
}

export interface SessionDepartmentInput {
  sessionId: string
  cwd: string
  profileId?: string
  department?: string
  source: 'direct' | 'confirmed' | 'none'
}

export interface AgentDepartmentItem extends WorkLogDepartment {
  mode?: 'single' | 'team'
  hasRules?: boolean
  allowedTools?: string[]
  defaultModel?: string
}

export interface AgentDepartmentsResult {
  ok: boolean
  teams?: AgentDepartmentItem[]
  current?: { department?: string; departmentSource?: DepartmentSource; departmentReason?: string }
  error?: string
}

export interface WorkLogFile {
  path: string
  kind: 'write' | 'edit'
}

export type WorkLogStatus = 'done' | 'unfinished' | 'pending' | 'running' | 'continued'

export interface WorkLogBoardChild {
  cardId: string
  who: string
  title: string
  status: WorkLogStatus
  costUsd?: number
}

export interface WorkLogBoard {
  workspace: string
  cardId: string
  children: WorkLogBoardChild[]
}

export interface WorkLogDay {
  date: string
  epoch: number
  items: WorkLogItem[]
}

export interface FolderActivity {
  key: string
  folderName: string
  cwd: string
  profileId?: string
  sshLabel?: string
  sessions: CaseSessionSummary[]
  lastActivity: number
  total: number
}

export interface SessionTranscriptMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
}

export interface SessionTranscript {
  sessionId: string
  messages: SessionTranscriptMessage[]
  files?: { path: string; kind: 'write' | 'edit' }[]
  model?: string
  mtime: number
  truncated?: boolean
}

export type AgentPermissionMode = 'ask' | 'plan' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk'
export type AgentProvider = 'claude' | 'codex' | 'antigravity'

export interface OfficeProfileSettings {
  officeName?: string
  hideOfficeName?: boolean
  phone?: string
  fax?: string
  email?: string
  address?: string
  footerText?: string
  logoPath?: string
}

export type AppTheme = 'dark' | 'light' | 'sepia' | 'system'

export interface AppSettings {
  dictationProvider?: DictationProvider
  theme?: AppTheme
  claudeRemoteConnections?: RemoteControlConnection[]
  officeProfile?: OfficeProfileSettings
  draftsRoot?: string
  recordsRoot?: string
  downloadDir?: string
  caseOpenTarget?: string
  pdfZoom?: string
  termFont?: string
  termFontSize?: number
  notificationSound?: string
  notificationVolume?: number
  notifyDone?: boolean
  mdFont?: string
  mdFontSize?: number
  agentFontSize?: number
  agentDefaultPermissionMode?: AgentPermissionMode
  antigravityPermissionMode?: AgentPermissionMode
  agentDefaultProvider?: AgentProvider
  agentDefaultModels?: Partial<Record<AgentProvider, string>>
  explorerSortMode?: string
  remotePickerSortMode?: string
  remoteDirectoryCache?: boolean
  remoteFileCache?: boolean
  sshProfiles?: SshProfile[]
}

export interface AgentAttachment {
  kind: 'file' | 'folder' | 'selection' | 'pdf-page-range' | 'terminal-snippet' | 'media-range'
  media?: MediaSelection
  label: string
  path?: string
  origin?: 'local' | 'remote'
  access?: 'workspace-path' | 'context-only'
  range?: { startLine?: number; endLine?: number; startPage?: number; endPage?: number }
  source?: {
    docId?: string
    path?: string
    title?: string
    text?: string
    range?: {
      startLine?: number
      startColumn?: number
      endLine?: number
      endColumn?: number
      startPage?: number
      endPage?: number
    }
  }
  text?: string
  content?: string
  contentTruncated?: boolean
}

export interface AgentCreateOptions {
  workspaceContext?: AgentWorkspaceContext
  id: string
  cwd: string
  title?: string
  provider?: AgentProvider
  model?: string
  permissionMode?: AgentPermissionMode
  resumeSessionId?: string
  tools?: string[]
  allowedTools?: string[]
  disallowedTools?: string[]
  source?: 'local' | 'ssh'
  ssh?: SshConn
  context?: string
  compareMode?: AgentCompareConfig
}

export interface AgentWorktreeForkInput {
  cwd: string
  branchName?: string
}

export interface AgentWorktreeForkResult extends AgentCommandResult {
  path?: string
  root?: string
  branchName?: string
}

export interface AgentSessionSnapshotOptions {
  includeMessages?: boolean
}

export interface AgentSessionSnapshot {
  workspaceContext?: AgentWorkspaceContext
  id: string
  cwd: string
  title?: string
  sessionTitle?: string
  provider: AgentProvider
  source: 'local' | 'ssh'
  resumeSessionId?: string
  firstUserText?: string
  turnCount?: number
  model?: string
  messages?: SessionTranscriptMessage[]
}

export interface AgentSessionSnapshotResult extends AgentCommandResult {
  session?: AgentSessionSnapshot
}

export interface AgentTranscriptMoveInput {
  sessionId: string
  cwd: string
  ssh?: { host: string; user: string; port?: number; identityFile?: string }
  // true: 옮기지 않고 기록이 cwd의 기록 폴더에 있는지(needsMove)와 처음 cwd만 확인
  check?: boolean
}

// 홈 폴더에서 시작한 사건 세션 일괄 이동(설정 > AI · 에이전트)
export interface HomeSessionMoveItem {
  key: string
  sessionId: string
  caseId: string
  caseNumber?: string
  caseName?: string
  title?: string
  cwd: string
  mtime: number
  profileId?: string
  location: string
  target?: string
  reason?: 'noFolder' | 'noConnection'
}

export interface HomeSessionMoveResult {
  key: string
  sessionId: string
  profileId?: string
  target?: string
  status: 'moved' | 'already' | 'missing' | 'busy' | 'skipped' | 'failed'
  error?: string
}

export type AgentTranscriptMoveResult =
  | { ok: true; moved: boolean; needsMove?: boolean; recordedCwd?: string }
  | { ok: false; error: string }

export interface AgentModelOption {
  id: string
  model: string
  displayName: string
  resolvedModel?: string
  description?: string
  isDefault?: boolean
  supportedReasoningEfforts?: AgentReasoningEffortOption[]
  defaultReasoningEffort?: string
}

export interface AgentModelListResult extends AgentCommandResult {
  models?: AgentModelOption[]
  selectedModel?: string
  selectedReasoningEffort?: string
}

export interface AgentMessageQuote {
  messageId: string
  preview: string
  selectionStart?: number
  selectionEnd?: number
}

export interface AgentReasoningEffortOption {
  reasoningEffort: string
  description?: string
}

export interface AgentSendInput {
  workspaceContext?: AgentWorkspaceContext
  text: string
  displayText?: string
  quote?: AgentMessageQuote
  attachments?: AgentAttachment[]
  permissionMode?: AgentPermissionMode
  delivery?: 'normal' | 'queue' | 'steer'
  compareMode?: AgentCompareConfig
}

export interface AgentPermissionDecision {
  sessionId?: string
  requestId: string
  decision: 'allow' | 'reject'
  message?: string
  remember?: boolean
}

export interface AgentDialogAnswer {
  sessionId: string
  dialogId: string
  answers?: Record<string, string>
  response?: string
  cancelled?: boolean
}

export interface AgentCommandResult {
  ok: boolean
  error?: string
}

export type AgentEvent = { type: string; sessionId?: string; [key: string]: unknown }

export interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  updateAvailable?: boolean
  releaseUrl?: string
  error?: string
}

export interface JsParty {
  role: string
  position: string | null
  party: { name: string; type: string; phone?: string | null }
}
export interface JsHearing {
  type: string
  dateTime: string
  location?: string | null
  note?: string | null
  status?: string
}
export interface JsCase {
  id: string
  caseNumber: string | null
  caseName: string | null
  court: string | null
  division: string | null
  caseType: string | null
  status: string
  memo?: string | null
  parties: JsParty[]
  hearings: JsHearing[]
  updatedAt?: string
  _count?: { parties: number; hearings: number; progresses: number; documents: number }
}

export interface JsUpcomingHearing extends JsHearing { id: string; case: JsCase }
export interface TodoAssigneesParams { taskId?: string; caseId?: string; visibility?: 'private' | 'team' | 'company'; teamId?: number }

export interface JsTodoProgress {
  id?: string
  text: string
  createdAt?: string
  source?: string
  terminalId?: string
  cwd?: string
}

export interface TodoEvidence {
  kind: 'document' | 'progress' | 'event' | 'file'
  id?: string
  uri?: string
  label: string
  occurredAt?: string
  reason?: string
  status: 'candidate' | 'confirmed' | 'dismissed'
}
export interface TodoStatusOptions {
  childDispositions?: { id: string; action: 'complete' | 'close' | 'keep'; reason?: string }[]
  version?: number
  stopRecurrence?: boolean
}
export interface CaseTaskDisposition {
  id: string
  action: 'complete' | 'close' | 'keep' | 'transfer'
  targetCaseId?: string
  reason?: string
  version?: number
}
export interface CaseClosurePreview {
  id: string
  version: number
  status: string
  engagementStatus: string
  tasks: JsTodo[]
  blocked: boolean
}
export interface TodoCapabilities {
  queryFields: string[]
  createFields: string[]
  updateFields: string[]
  statusFields: string[]
  evidenceSuggestions: boolean
  caseClosure: boolean
  caseEngagement?: boolean
  taskAssignees?: boolean
}
export interface JsTodo {
  assigneeName?: string | null
  type?: 'todo' | 'memo'
  reviewAt?: string | null
  waitingFor?: string | null
  assigneeId?: string | null
  visibility?: 'private' | 'team' | 'company'
  teamId?: number | null
  parentId?: string | null
  children?: { id: string; title: string; status: string }[]
  evidence?: TodoEvidence[]
  version?: number
  recurrence?: TaskRecurrence | null
  recurrenceSeriesId?: string | null
  recurrenceOccurrence?: number | null
  recurrenceSourceTaskId?: string | null
  nextTask?: JsTodo | null
  id: string
  title: string
  status: string
  priority?: string | null
  dueDate?: string | null
  caseId?: string | null
  court?: string | null
  caseNumber?: string | null
  caseName?: string | null
  client?: string | null
  opponent?: string | null
  partyNames?: string | null
  notes?: string | null
  progress?: JsTodoProgress[]
  createdAt?: string
  updatedAt?: string
  completedAt?: string | null
}

export interface ListTodosParams {
  openOnly?: boolean
  enrichCaseDetails?: boolean
  type?: 'todo' | 'memo'
  fields?: 'compact' | 'full'
  dueBefore?: string
  dueAfter?: string
  hasDueDate?: boolean
  updatedBefore?: string
  sortBy?: 'dueDate' | 'createdAt' | 'updatedAt'
  sortOrder?: 'asc' | 'desc'
  includeClosed?: boolean
  recurrenceSeriesId?: string
  page?: number
  limit?: number
  search?: string
  status?: string
  caseId?: string
  includeArchived?: boolean
}

export interface TodoMutationInput extends TodoStatusOptions {
  type?: 'todo' | 'memo'
  startDate?: string | null
  reviewAt?: string | null
  waitingFor?: string | null
  assigneeId?: string | null
  visibility?: 'private' | 'team' | 'company'
  teamId?: number | null
  parentId?: string | null
  evidence?: TodoEvidence[]
  recurrence?: TaskRecurrence | null
  title?: string
  status?: string
  priority?: string
  dueDate?: string | null
  caseId?: string
  court?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  notes?: string
}

export interface TodoTerminalContext {
  contextKind?: 'case' | 'global' | 'folder' | 'project'
  projectId?: string
  terminalId?: string
  cwd?: string
  jsId?: string
  court?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
}

export interface TodoTerminalResult {
  ok: boolean
  message: string
  changed?: boolean
  todo?: JsTodo | null
  todos?: JsTodo[]
}

export interface LtApi {
  workBoard: BoardApi
  departments: import('../../shared/workBoard').DepartmentsApi
  claudeRemoteControl: ClaudeRemoteControlApi
  remotion: {
    open(options: RemotionPreviewOptions): Promise<RemotionPreviewResult>
    close(sessionId: string): Promise<void>
    onSelection(callback: (selection: RemotionPreviewSelection) => void): () => void
  }
  media: MediaApi
  js: {
    workspaceStatus: () => Promise<{ running: boolean; state: string }>
    workspaceSet: (value: boolean) => Promise<{ running: boolean; state: string }>
    onTokenChanged: (cb: () => void) => () => void
    upcomingHearings: () => Promise<{ ok: boolean; hearings?: JsUpcomingHearing[]; fetchedAt?: string; error?: string; complete?: boolean }>
    setToken: (token: string) => Promise<void>
    hasToken: () => Promise<boolean>
    hearingSummary: () => Promise<{ ok: boolean; summary?: { todayCount: number; weekCount: number; fetchedAt: string }; error?: string }>
    tokenStatus: () => Promise<'ok' | 'missing' | 'locked'>
    setupStatus: () => Promise<SetupStatus>
    listCases: (params?: {
      page?: number
      limit?: number
      search?: string
      status?: string
      caseType?: string
      refresh?: boolean
    }) => Promise<{ ok: boolean; cases?: JsCase[]; error?: string }>
    getCase: (id: string) => Promise<{ ok: boolean; case?: JsCase; error?: string }>
    caseClosurePreview: (id: string) => Promise<{ ok: boolean; preview?: CaseClosurePreview; error?: string }>
    updateCaseStatus: (id: string, status: string, taskDispositions?: CaseTaskDisposition[], version?: number) => Promise<{ ok: boolean; case?: JsCase | null; recurringTasksNotice?: RecurringTasksNotice | null; error?: string }>
    updateCaseEngagement: (id: string, engagementStatus: string, taskDispositions?: CaseTaskDisposition[], version?: number) => Promise<{ ok: boolean; case?: JsCase | null; recurringTasksNotice?: RecurringTasksNotice | null; error?: string }>
  }
  todo: {
    assignees: (params: TodoAssigneesParams) => Promise<{ ok: boolean; assignees?: { id: string; name: string }[]; error?: string }>
    capabilities: () => Promise<{ ok: boolean; capabilities?: TodoCapabilities; error?: string }>
    evidenceSuggestions: (id: string) => Promise<{ ok: boolean; candidates?: TodoEvidence[]; error?: string }>
    list: (params?: ListTodosParams) => Promise<{ ok: boolean; todos?: JsTodo[]; error?: string }>
    get: (id: string) => Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }>
    create: (input: TodoMutationInput) => Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }>
    update: (
      id: string,
      patch: TodoMutationInput
    ) => Promise<{ ok: boolean; todo?: JsTodo | null; nextTask?: JsTodo | null; error?: string }>
    complete: (
      id: string,
      progressText?: string,
      context?: TodoTerminalContext,
      options?: TodoStatusOptions
    ) => Promise<{ ok: boolean; todo?: JsTodo | null; nextTask?: JsTodo | null; error?: string }>
    archive: (id: string, options?: TodoStatusOptions) => Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }>
    appendProgress: (
      id: string,
      text: string,
      context?: TodoTerminalContext
    ) => Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }>
    applyTerminalCommand: (
      command: string,
      context?: TodoTerminalContext
    ) => Promise<TodoTerminalResult>
    listFolderLinks: () => Promise<{ ok: boolean; links?: Record<string, TodoFolderLink>; error?: string }>
    setFolderLink: (
      todoId: string,
      folder: TodoFolderInput | null
    ) => Promise<{ ok: boolean; links?: Record<string, TodoFolderLink>; error?: string }>
    onFolderLinksChanged: (callback: (links: Record<string, TodoFolderLink>) => void) => () => void
  }
  app: {
    info: () => Promise<{
      version: string
      homeDirectory: string
      downloadsDirectory: string
      platform: string
      versions: { electron: string; node: string; chrome: string }
    }>
    generalChatDirectory: (profileId?: string) => Promise<string>
    openExternal: (url: string) => Promise<void>
    openHtml: (path: string) => Promise<void>
    newWindow: (opts?: NewWindowOptions) => Promise<void>
    closeWindow: () => Promise<void>
    forceCloseWindow: () => Promise<void>
    cancelWindowClose: () => void
    setWindowTitle: (title: string) => Promise<void>
    requestAttention: (reason?: 'done' | 'question') => void
    notify: (payload: { termId: string; title: string; body: string; urgency: 'done' | 'question' }) => void
    dismissNotify: (termId: string) => void
    setBadgeCount: (count: number) => void
    onNotifyActivate: (cb: (termId: string) => void) => () => void
    onCloseActiveTab: (cb: () => void) => () => void
    onCloseActiveCaseTab: (cb: () => void) => () => void
    onCloseWindowRequest: (cb: () => void) => () => void
  }
  update: {
    check: () => Promise<UpdateCheckResult>
  }
  dialog: {
    alert: (message: string) => Promise<void>
    confirm: (message: string) => Promise<boolean>
    // 버튼 중 하나를 고른다. 반환값은 버튼 순번(창을 닫으면 cancelIndex, 기본은 마지막 버튼).
    choose: (input: { message: string; detail?: string; buttons: string[]; cancelIndex?: number }) => Promise<number>
    openCase: () => Promise<{ path: string; name: string } | null>
    pickFolder: (opts?: {
      title?: string
      defaultPath?: string
    }) => Promise<{ path: string; name: string } | null>
    pickOfficeLogo: () => Promise<
      | { path: string; name: string; width: number; height: number; error?: never }
      | { error: string }
      | null
    >
  }
  caseManagement: {
    get: () => Promise<{ ok: boolean; state?: CaseManagementState; error?: string }>
    update: (input: CaseManagementPatch) => Promise<{ ok: boolean; state?: CaseManagementState; error?: string }>
  }
  settings: {
    get: () => Promise<AppSettings>
    set: (patch: Partial<AppSettings>) => Promise<AppSettings>
  }
  speech: import('../../shared/readAloud').SpeechApi
  dictation: {
    keyStatus: (provider: DictationProvider) => Promise<DictationKeyStatus>
    setKey: (key: string, provider: DictationProvider) => Promise<void>
    reviewSpeakers: (input: SpeakerReviewInput) => Promise<SpeakerReviewResult>
    transcribe: (input: DictationTranscribeInput) => Promise<DictationTranscribeResult>
    checkpoint: (chunk: DictationCheckpoint) => Promise<void>
    backup: (input: DictationBackup) => Promise<void>
    backups: (query: DictationBackupQuery) => Promise<DictationBackup[]>
    removeBackup: (id: string) => Promise<void>
    onPowerSuspend?: (cb: () => void) => () => void
    onPowerResume?: (cb: () => void) => () => void
  }
  docWarp: {
    decode: (path: string) => Promise<{ bytes: ArrayBuffer; converted: boolean }>
    loadSidecar: (path: string) => Promise<string | null>
    save: (input: {
      sourcePath: string
      outputs: { name: string; data: Uint8Array }[]
      sidecar: string
    }) => Promise<{ dir: string; files: string[]; sidecar: string }>
  }
  export: {
    mdToPdf: (
      html: string,
      defaultPath?: string
    ) => Promise<{ ok: boolean; path?: string; error?: string }>
    mdToHwpx: (
      markdown: string,
      title?: string,
      defaultPath?: string
    ) => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  fs: {
    list: (
      dirPath: string,
      opts?: FsListOptions
    ) => Promise<{ name: string; path: string; isDir: boolean; mtimeMs?: number }[]>
    readBytes: (filePath: string) => Promise<ArrayBuffer>
    readHwpText: (filePath: string) => Promise<{ ok: boolean; text: string; error?: string }>
    readHwpMarkdown: (
      filePath: string
    ) => Promise<{ ok: boolean; markdown: string; error?: string }>
    readDocxText: (filePath: string) => Promise<{ ok: boolean; text: string; error?: string }>
    writeText: (
      path: string,
      content: string,
      options?: FsWriteTextOptions
    ) => Promise<FsWriteTextResult>
    saveAs: (
      content: string,
      defaultPath?: string
    ) => Promise<{ ok: boolean; path?: string; error?: string }>
    saveDocumentDraft: (
      identity: DocumentDraftIdentity & { title?: string; content: string }
    ) => Promise<{ ok: boolean; entry?: DocumentDraftEntry; error?: string }>
    addDocumentDraftHistory: (
      identity: DocumentDraftIdentity & { title?: string; content: string }
    ) => Promise<{ ok: boolean; entry?: DocumentDraftHistoryEntry; error?: string }>
    loadDocumentDraft: (
      identity: DocumentDraftIdentity
    ) => Promise<{ ok: boolean; draft?: DocumentDraftEntry | null; error?: string }>
    listDocumentDrafts: () => Promise<{
      ok: boolean
      drafts?: DocumentDraftEntry[]
      error?: string
    }>
    listDocumentDraftHistory: (identity: DocumentDraftIdentity) => Promise<{
      ok: boolean
      history?: DocumentDraftHistoryEntry[]
      error?: string
    }>
    deleteDocumentDraft: (identity: DocumentDraftIdentity) => Promise<{ ok: boolean; error?: string }>
    copyInto: (destDir: string, srcPaths: string[]) => Promise<{ copied: string[] }>
    adoptCompareVersion: (
      versionPath: string,
      options?: { targetPath?: string; removeVersion?: boolean }
    ) => Promise<{ ok: boolean; targetPath?: string; error?: string }>
    move: (src: string, destDir: string) => Promise<{ ok: boolean; path?: string; error?: string }>
    rename: (path: string, name: string) => Promise<{ ok: boolean; path?: string; error?: string }>
    delete: (path: string) => Promise<{ ok: boolean; error?: string }>
    mkdir: (dir: string, name: string) => Promise<{ ok: boolean; path?: string; error?: string }>
    createFile: (
      dir: string,
      name: string,
      content?: string
    ) => Promise<{ ok: boolean; path?: string; error?: string }>
    pathForFile: (file: File) => string
    prepareDrag: (paths: string[]) => Promise<{
      ok: boolean
      id?: string
      entries?: { source: string; file: string }[]
      error?: string
    }>
    startDrag: (id: string) => void
    dragPathsForFiles: (files: File[]) => string[]
    onDragError: (cb: (message: string) => void) => () => void
    listPdfs: (dir: string) => Promise<{ name: string; path: string }[]>
    readText: (filePath: string) => Promise<{
      ext: string
      kind: 'text' | 'binary'
      text: string
      size: number
      mtimeMs?: number
      truncated?: boolean
    }>
    stat: (
      filePath: string
    ) => Promise<
      | { ok: true; size: number; isDir: boolean; mtimeMs?: number }
      | { ok: false; error: string; missing: boolean }
    >
    clipboardFiles: () => Promise<{ paths: string[]; formats: string[] }>
    saveClipboardImage: (data: Uint8Array, mimeType?: string) => Promise<{ path: string }>
    download: (
      source: string | string[]
    ) => Promise<{ ok: boolean; path?: string; count?: number; canceled?: boolean; error?: string }>
    onDownloadProgress: (cb: (progress: FsDownloadProgress) => void) => () => void
    watch: (dir: string, cb: (event: FsWatchEvent) => void) => () => void
    autoDownloadRecords: (source: string) => Promise<{
      ok: boolean
      path?: string
      count?: number
      downloaded?: number
      skipped?: number
      failed?: number
      inProgress?: boolean
      error?: string
    }>
  }
  projects: {
    workspace: (id: string) => Promise<{ cwd: string; project: Project; ssh?: SshConn; profileId?: string }>
    setWorkingFolder: (id: string, folder: ProjectFolderLink, expectedUpdatedAt: string) => Promise<{ cwd: string; project: Project; ssh?: SshConn; profileId?: string }>
    list: () => Promise<Project[]>
    save: (input: ProjectInput) => Promise<Project>
    remove: (id: string, expectedUpdatedAt?: string) => Promise<void>
    onChanged: (callback: () => void) => () => void
  }
  case: {
    getPairing: (drafts: string) => Promise<string | undefined>
    setPairing: (drafts: string, records: string) => Promise<void>
    getJsPairing: (id: string) => Promise<{ drafts: string; records?: string } | undefined>
    setJsPairing: (id: string, drafts: string, records?: string) => Promise<void>
    // 같은 사건의 모든 폴더 지정(이 기기 + 모든 SSH 프로필), 최신순.
    pairingsForCase: (caseId: string) => Promise<{ key: string; drafts: string; records?: string; updatedAt: string }[]>
    // 홈 폴더에서 시작한 사건 세션: 대상 미리보기와 일괄 이동(key는 미리보기 항목의 key)
    previewHomeSessionMoves: () => Promise<{ ok: true; items: HomeSessionMoveItem[] } | { ok: false; error: string }>
    runHomeSessionMoves: (keys: string[]) => Promise<{ ok: true; results: HomeSessionMoveResult[] } | { ok: false; error: string }>
    history: () => Promise<{ drafts: string; records?: string; name: string; ts: number }[]>
    addHistory: (entry: {
      drafts: string
      records?: string
      name: string
    }) => Promise<{ drafts: string; records?: string; name: string; ts: number }[]>
  }
  ssh: {
    listDir: (
      profile: SshProfile,
      path: string,
      opts?: { refresh?: boolean }
    ) => Promise<
      { ok: true; entries: RemoteEntry[]; cwd: string } | { ok: false; error: string }
    >
    searchDirs: (
      profile: SshProfile,
      path: string,
      opts: { query: string; maxDepth?: number; limit?: number }
    ) => Promise<
      | { ok: true; entries: RemoteEntry[]; cwd: string; truncated?: boolean }
      | { ok: false; error: string }
    >
    test: (
      profile: SshProfile
    ) => Promise<{ ok: true; cwd: string } | { ok: false; error: string }>
    clearDirCache: () => Promise<{ ok: boolean; error?: string }>
  }
  sessions: {
    current: (
      cwd: string,
      since?: number,
      ssh?: SshConn
    ) => Promise<{ sessionId: string; title?: string } | null>
    list: (
      cwd: string,
      ssh?: SshConn,
      context?: SessionSearchContext,
      limit?: number
    ) => Promise<SessionListEntry[]>
    transcript: (sessionId: string, ssh?: SshConn, provider?: AgentProvider) => Promise<SessionTranscript | null>
    remember: (input: SessionRememberInput) => Promise<{ ok: boolean; error?: string }>
    byCase: (q: CaseActivityQuery) => Promise<Record<string, CaseActivity>>
    workLog: (days?: number, options?: { quick?: boolean; force?: boolean }) => Promise<WorkLogDay[]>
    advisoryTime: import('../../main/workTimeLink').WorkTimeApi
    workLogDepartments: () => Promise<WorkLogDepartment[]>
    loadBoardState: () => Promise<{
      version: 1
      updatedAt: number
      overrides: Record<string, { state: 'done' | 'review'; at: number }>
      liveSnapshots?: unknown[]
      remoteLiveSnapshots?: unknown[]
    }>
    saveBoardState: (patch: {
      overrides?: Record<string, { state: 'done' | 'review'; at: number }>
      liveSnapshots?: unknown[]
    }) => Promise<{
      ok: boolean
      state: {
        version: 1
        updatedAt: number
        overrides: Record<string, { state: 'done' | 'review'; at: number }>
        liveSnapshots?: unknown[]
        remoteLiveSnapshots?: unknown[]
      }
    }>
    loadActivityState: () => Promise<{
      version: 1
      updatedAt: number
      sidebarActivity: {
        cases: Record<string, { updatedAt?: number; lastPromptAt?: number }>
        tasks: Record<string, { updatedAt?: number; lastPromptAt?: number }>
      }
      sessionVisits?: unknown[]
      boardUi?: {
        view?: 'kanban' | 'cases' | 'timeline'
        period?: 'today' | 'week' | 'month'
        sourceFilter?: 'all' | 'live' | 'local' | 'ssh' | 'android'
        quickFilter?: 'all' | 'running' | 'review' | 'done'
        caseFilter?: string
        collapsedCases?: Record<string, boolean>
      }
    }>
    saveActivityState: (patch: {
      sidebarActivity?: {
        cases?: Record<string, { updatedAt?: number; lastPromptAt?: number }>
        tasks?: Record<string, { updatedAt?: number; lastPromptAt?: number }>
      }
      sessionVisits?: unknown[]
      boardUi?: {
        view?: 'kanban' | 'cases' | 'timeline'
        period?: 'today' | 'week' | 'month'
        sourceFilter?: 'all' | 'live' | 'local' | 'ssh' | 'android'
        quickFilter?: 'all' | 'running' | 'review' | 'done'
        caseFilter?: string
        collapsedCases?: Record<string, boolean>
      }
    }) => Promise<{
      ok: boolean
      state?: {
        version: 1
        updatedAt: number
        sidebarActivity: {
          cases: Record<string, { updatedAt?: number; lastPromptAt?: number }>
          tasks: Record<string, { updatedAt?: number; lastPromptAt?: number }>
        }
        sessionVisits?: unknown[]
      }
    }>
    setDepartment: (input: SessionDepartmentInput) => Promise<{ ok: boolean; error?: string }>
    byFolder: (q: CaseActivityQuery) => Promise<FolderActivity[]>
  }
  agent: {
    create: (opts: AgentCreateOptions) => Promise<AgentCommandResult>
    snapshot: (sessionId: string, opts?: AgentSessionSnapshotOptions) => Promise<AgentSessionSnapshotResult>
    // Claude 대화 기록을 cwd의 projects 폴더로 옮긴다(cwd가 바뀐 과거 세션을 이어 열 때).
    moveTranscript: (input: AgentTranscriptMoveInput) => Promise<AgentTranscriptMoveResult>
    worktreeFork: (input: AgentWorktreeForkInput) => Promise<AgentWorktreeForkResult>
    send: (sessionId: string, input: AgentSendInput) => Promise<AgentCommandResult>
    models: (sessionId: string) => Promise<AgentModelListResult>
    departments: (sessionId: string) => Promise<AgentDepartmentsResult>
    setDepartment: (sessionId: string, department?: string) => Promise<{ ok: boolean; error?: string }>
    setModel: (sessionId: string, model?: string, reasoningEffort?: string) => Promise<AgentCommandResult>
    slashCommand: (sessionId: string, command: string, argument?: string) => Promise<AgentCommandResult>
    mcpStatus: (sessionId: string) => Promise<AgentCommandResult>
    promoteQueued: (sessionId: string, queueId: string) => Promise<AgentCommandResult>
    removeQueued: (sessionId: string, queueId: string) => Promise<AgentCommandResult>
    approve: (decision: AgentPermissionDecision) => Promise<AgentCommandResult>
    answerDialog: (answer: AgentDialogAnswer) => Promise<AgentCommandResult>
    interrupt: (sessionId: string) => Promise<AgentCommandResult>
    close: (sessionId: string) => Promise<AgentCommandResult>
    authLogin: (sessionId: string) => Promise<AgentCommandResult>
    authInput: (sessionId: string, text: string) => Promise<AgentCommandResult>
    onEvent: (cb: (event: AgentEvent) => void) => () => void
  }
  workspace: {
    sharedUiRead: (ssh: SshConn) => Promise<SharedUiResult>
    sharedUiApply: (ssh: SshConn, operation: SharedUiOperation) => Promise<SharedUiResult>

    save: (snapshot: WorkspaceSnapshot) => Promise<WorkspaceSaveResult>
    list: () => Promise<WorkspaceListResult>
    load: (id?: string) => Promise<WorkspaceLoadResult>
    autoSave: (
      snapshot: WorkspaceSnapshot,
      location: AutomaticWorkspaceLocation
    ) => Promise<WorkspaceSaveResult & { remoteError?: string }>
    autoLoad: (location: AutomaticWorkspaceLocation, observe?: boolean) => Promise<AutomaticWorkspaceLoadResult>
    autoList: (ssh?: SshConn, includeClosed?: boolean) => Promise<{ ok: boolean; snapshots?: WorkspaceSnapshot[]; error?: string }>
    autoObserve: (location: AutomaticWorkspaceLocation, snapshot: WorkspaceSnapshot) => Promise<void>
    exportFile: (snapshot: WorkspaceSnapshot) => Promise<WorkspaceSaveResult>
    importFile: () => Promise<WorkspaceLoadResult>
  }
  claude: {
    ask: (payload: string, opts?: SendClaudeOptions) => Promise<void>
    onIncoming: (cb: (payload: string, opts?: SendClaudeOptions) => void) => () => void
  }
  tabs: {
    returnToWindow: (payload: TabPayload) => Promise<TabMoveResult>
    beginDrag: (payload: TabPayload) => Promise<void>
    dropOnTabBar: (side?: 'left' | 'right') => Promise<TabMoveResult>
    endDrag: (onlyTab?: boolean) => Promise<TabMoveResult>
    ready: () => Promise<void>
    onReceive: (cb: (p: TabPayload) => void) => () => void
  }
  pty: {
    create: (opts: PtyCreateOpts) => Promise<void>
    write: (id: string, data: string) => void
    resize: (id: string, cols: number, rows: number) => void
    detach: (id: string) => void
    kill: (id: string) => void
    onData: (cb: (p: { id: string; data: string }) => void) => () => void
    onExit: (cb: (p: { id: string; exitCode: number }) => void) => () => void
  }
  deck?: {
    publishState: (state: import('../../shared/deckBridge').DeckStateSnapshot) => void
    onAction: (cb: (action: import('../../shared/deckBridge').DeckActionCommand) => void) => () => void
  }
}

declare global {
  interface Window {
    lt: LtApi
  }
}
