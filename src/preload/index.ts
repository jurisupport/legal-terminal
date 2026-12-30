import type { SpeechApi } from '../shared/readAloud'
import type { BoardApi } from '../shared/workBoard'
import type { SharedUiOperation, SharedUiResult } from '../shared/sharedUiState'
import type { JsUpcomingHearing, TodoAssigneesParams } from '../main/jurisupport'
import type { RecurringTasksNotice, TaskRecurrence } from '../shared/todoSummary'
import type { TodoFolderInput, TodoFolderLink } from '../shared/todoFolder'
import type { CaseManagementState, CaseManagementPatch } from '../shared/caseManagement'
import type { RemotionPreviewOptions, RemotionPreviewSelection, RemotionPreviewResult } from '../shared/remotionPreview'
import type { MediaApi, MediaSelection, MediaViewState } from '../shared/media'
import type { AgentWorkspaceContext } from '../shared/agentWorkspaceContext'
import type { SendClaudeOptions } from '../shared/claudeAsk'
import type { Project, ProjectFolderLink, ProjectInput } from '../shared/project'
import type { SpeakerReviewInput, SpeakerReviewResult, DictationKeyStatus, DictationProvider, DictationTranscribeInput, DictationTranscribeResult } from '../shared/dictation'
import type { DictationBackup, DictationBackupQuery, DictationCheckpoint } from '../shared/dictationRecovery'
import type { ClaudeRemoteControlApi, RemoteControlConnection } from '../shared/claudeRemoteControl'
import type { DeckActionCommand, DeckStateSnapshot } from '../shared/deckBridge'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { SetupStatus } from '../main/setupCheck'

// 렌더러에 노출되는 좁은 API 표면. 이후 마일스톤에서
// pty.* / ide.* / fs.* / sidecar.* / caseIndex.* 채널이 여기에 추가된다.
interface SshConn {
  host: string
  user: string
  port?: number
  identityFile?: string
  remoteControl?: boolean
}

interface SshProfile extends SshConn {
  id: string
  label: string
  draftsRoot?: string
  recordsRoot?: string
  quickStartPaths?: string[]
}

interface RemoteEntry {
  name: string
  path: string
  isDir: boolean
  mtimeMs?: number
}

interface FsListOptions {
  refresh?: boolean
}

interface FileSignature {
  size: number
  mtimeMs?: number
}

interface FsWriteTextOptions {
  expected?: FileSignature
}

type FsWriteTextResult =
  | { ok: true; stat?: FileSignature }
  | { ok: false; error?: string; conflict?: boolean; stat?: FileSignature }

interface FsDownloadProgress {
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

interface FsWatchEvent {
  dir: string
  path?: string
  eventType?: string
}

interface FolderMatchSuggestion {
  path: string
  name: string
  reason: string
  score: number
}

interface PtyCreateOpts {
  id: string
  cwd?: string
  cols: number
  rows: number
  autoLaunchAgent?: AgentProvider
  autoLaunchClaude?: boolean
  resumeSessionId?: string
  ssh?: SshConn
}

interface TerminalTabPayload {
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
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  memo?: string
  sessionTitle?: string
  renamed?: boolean
  createdAt?: number
  resumeSessionId?: string
  ssh?: SshConn
  sshLabel?: string
  profileId?: string
  side?: 'left' | 'right'
}

interface DocumentTabPayload {
  id?: string
  title: string
  kind?: 'markdown' | 'mdview' | 'file' | 'pdf' | 'image' | 'hwp' | 'docx' | 'csv' | 'settings' | 'hearing' | 'media'
  caseTabId?: string
  path?: string
  side?: 'left' | 'right'
  mediaState?: MediaViewState
}

type TabPayload =
  | {
      kind: 'doc'
      tab?: DocumentTabPayload
      path?: string
      title?: string
      side?: 'left' | 'right'
    }
  | { kind: 'terminal'; tab: TerminalTabPayload }

interface NewWindowOptions {
  docOnly?: boolean
  tabs?: TabPayload[]
  termOnly?: boolean
}

interface TabMoveResult {
  action: 'moved' | 'none'
  removeSource?: boolean
}

interface WorkspaceDocTabPayload {
  id: string
  title: string
  kind: 'markdown' | 'mdview' | 'file' | 'pdf' | 'image' | 'hwp' | 'docx' | 'csv' | 'settings' | 'hearing' | 'media'
  caseTabId?: string
  path?: string
  side?: 'left' | 'right'
  mediaState?: MediaViewState
}

interface WorkspaceCaseTabPayload {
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
}

interface DocumentDraftIdentity {
  path?: string
  draftId?: string
}

interface DocumentDraftEntry {
  key: string
  path?: string
  draftId?: string
  title: string
  content: string
  savedAt: string
}

interface DocumentDraftHistoryEntry {
  id: string
  key: string
  path?: string
  draftId?: string
  title: string
  content: string
  savedAt: string
}

interface WorkspaceSnapshot {
  version: number
  savedAt: string
  workspaceId?: string
  workspaceLabel?: string
  workspaceDevice?: string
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

interface WorkspaceEntry {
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
  client?: string
  recordsFolder?: string
  profileId?: string
  sshLabel?: string
  searchText?: string
}

interface WorkspaceSaveResult {
  ok: boolean
  path?: string
  savedAt?: string
  entry?: WorkspaceEntry
  error?: string
  canceled?: boolean
}

interface WorkspaceLoadResult {
  ok: boolean
  path?: string
  snapshot?: WorkspaceSnapshot | null
  entry?: WorkspaceEntry
  error?: string
  canceled?: boolean
}

interface WorkspaceListResult {
  ok: boolean
  entries?: WorkspaceEntry[]
  error?: string
}

interface AutomaticWorkspaceLocation {
  caseId?: string
  projectId?: string
  cwd: string
  profileId?: string
  ssh?: SshConn
}

interface AutomaticWorkspaceLoadResult {
  ok: boolean
  local?: WorkspaceLoadResult
  remote?: WorkspaceLoadResult
  error?: string
}

interface SessionSearchContext {
  projectId?: string
  query?: string
  displayTitle?: string
  caseNumber?: string
  caseName?: string
  court?: string
  client?: string
  folderName?: string
  recordsFolder?: string
  profileId?: string
  sshLabel?: string
}

interface SessionListEntry {
  sessionId: string
  title?: string
  transcriptTitle?: string
  mtime: number
  cwd?: string
  displayTitle?: string
  caseNumber?: string
  caseName?: string
  folderName?: string
  indexed?: boolean
}

interface SessionRememberInput extends SessionSearchContext {
  sessionId: string
  cwd: string
  title?: string
  transcriptTitle?: string
  workSummary?: string
  workSummaryAt?: number
  workSummaryAtTurn?: number
  mtime?: number
  ssh?: SshConn
}

interface CaseActivityQuery {
  cases: { id: string; caseNumber?: string | null; caseName?: string | null }[]
  limitPerCase?: number
}

interface CaseSessionSummary {
  sessionId: string
  title?: string
  mtime: number
  cwd?: string
  profileId?: string
  sshLabel?: string
  workSummary?: string
  workSummaryAt?: number
}

interface CaseActivity {
  sessions: CaseSessionSummary[]
  lastActivity: number
  total: number
}

interface WorkLogItem {
  sessionId: string
  cwd?: string
  profileId?: string
  sshLabel?: string
  caseNumber?: string
  caseName?: string
  folderName?: string
  title?: string
  workSummary?: string
  count: number
  firstText?: string
  lastTs: number
}

interface WorkLogDay {
  date: string
  epoch: number
  items: WorkLogItem[]
}

interface WorkLogDepartment {
  name: string
  color: string
  description?: string
}

interface SessionDepartmentInput {
  sessionId: string
  cwd: string
  profileId?: string
  department?: string
  source: 'direct' | 'confirmed' | 'none'
}

interface AgentDepartmentsResult {
  ok: boolean
  teams?: WorkLogDepartment[]
  current?: { department?: string; departmentSource?: string; departmentReason?: string }
  error?: string
}

interface FolderActivity {
  key: string
  folderName: string
  cwd: string
  profileId?: string
  sshLabel?: string
  sessions: CaseSessionSummary[]
  lastActivity: number
  total: number
}

interface SessionTranscriptMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
}

interface SessionTranscript {
  sessionId: string
  messages: SessionTranscriptMessage[]
  files?: { path: string; kind: 'write' | 'edit' }[]
  model?: string
  mtime: number
  truncated?: boolean
}

type AgentPermissionMode = 'ask' | 'plan' | 'acceptEdits' | 'bypassPermissions' | 'dontAsk'
type AgentProvider = 'claude' | 'codex' | 'antigravity'

interface OfficeProfileSettings {
  officeName?: string
  hideOfficeName?: boolean
  phone?: string
  fax?: string
  email?: string
  address?: string
  footerText?: string
  logoPath?: string
}

interface AppSettings {
  dictationProvider?: DictationProvider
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

interface JsTodoProgress {
  id?: string
  text: string
  createdAt?: string
  source?: string
  terminalId?: string
  cwd?: string
}

interface TodoEvidence {
  kind: 'document' | 'progress' | 'event' | 'file'
  id?: string
  uri?: string
  label: string
  occurredAt?: string
  reason?: string
  status: 'candidate' | 'confirmed' | 'dismissed'
}
interface TodoStatusOptions {
  childDispositions?: { id: string; action: 'complete' | 'close' | 'keep'; reason?: string }[]
  version?: number
  stopRecurrence?: boolean
}
interface CaseTaskDisposition {
  id: string
  action: 'complete' | 'close' | 'keep' | 'transfer'
  targetCaseId?: string
  reason?: string
  version?: number
}
interface CaseClosurePreview {
  id: string
  version: number
  status: string
  engagementStatus: string
  tasks: JsTodo[]
  blocked: boolean
}
interface TodoCapabilities {
  queryFields: string[]
  createFields: string[]
  updateFields: string[]
  statusFields: string[]
  evidenceSuggestions: boolean
  caseClosure: boolean
  caseEngagement?: boolean
  taskAssignees?: boolean
}
interface JsTodo {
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

interface ListTodosParams {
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

interface TodoMutationInput extends TodoStatusOptions {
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

interface TodoTerminalContext {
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

interface TodoTerminalResult {
  ok: boolean
  message: string
  changed?: boolean
  todo?: JsTodo | null
  todos?: JsTodo[]
}

interface AgentAttachment {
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

interface AgentCreateOptions {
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
}

interface AgentWorktreeForkInput {
  cwd: string
  branchName?: string
}

interface AgentWorktreeForkResult extends AgentCommandResult {
  path?: string
  root?: string
  branchName?: string
}

interface AgentSessionSnapshotOptions {
  includeMessages?: boolean
}

interface AgentSessionSnapshot {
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

interface AgentSessionSnapshotResult extends AgentCommandResult {
  session?: AgentSessionSnapshot
}

interface AgentTranscriptMoveInput {
  sessionId: string
  cwd: string
  ssh?: { host: string; user: string; port?: number; identityFile?: string }
  // true: 옮기지 않고 기록이 cwd의 기록 폴더에 있는지(needsMove)와 처음 cwd만 확인
  check?: boolean
}

// 홈 폴더에서 시작한 사건 세션 일괄 이동(설정 > AI · 에이전트)
interface HomeSessionMoveItem {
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

interface HomeSessionMoveResult {
  key: string
  sessionId: string
  profileId?: string
  target?: string
  status: 'moved' | 'already' | 'missing' | 'busy' | 'skipped' | 'failed'
  error?: string
}

type AgentTranscriptMoveResult =
  | { ok: true; moved: boolean; needsMove?: boolean; recordedCwd?: string }
  | { ok: false; error: string }

interface AgentModelOption {
  id: string
  model: string
  displayName: string
  resolvedModel?: string
  description?: string
  isDefault?: boolean
  supportedReasoningEfforts?: AgentReasoningEffortOption[]
  defaultReasoningEffort?: string
}

interface AgentModelListResult extends AgentCommandResult {
  models?: AgentModelOption[]
  selectedModel?: string
  selectedReasoningEffort?: string
}

interface AgentMessageQuote {
  messageId: string
  preview: string
  selectionStart?: number
  selectionEnd?: number
}

interface AgentReasoningEffortOption {
  reasoningEffort: string
  description?: string
}

interface AgentSendInput {
  workspaceContext?: AgentWorkspaceContext
  text: string
  displayText?: string
  quote?: AgentMessageQuote
  attachments?: AgentAttachment[]
  permissionMode?: AgentPermissionMode
  delivery?: 'normal' | 'queue' | 'steer'
}

interface AgentPermissionDecision {
  sessionId?: string
  requestId: string
  decision: 'allow' | 'reject'
  message?: string
  remember?: boolean
}

interface AgentDialogAnswer {
  sessionId: string
  dialogId: string
  answers?: Record<string, string>
  response?: string
  cancelled?: boolean
}

interface AgentCommandResult {
  ok: boolean
  error?: string
}

type AgentEvent = { type: string; sessionId?: string; [key: string]: unknown }

interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  updateAvailable?: boolean
  releaseUrl?: string
  error?: string
}

let fsWatchSeq = 0

type DragEntry = { source: string; file: string }
type PreparedDrag = { ok: boolean; id?: string; entries?: DragEntry[]; error?: string }
const dragSources = new Map<string, string>()
const dragPathKey = (path: string): string => {
  const key = path.replace(/\\/g, '/').normalize('NFC')
  return process.platform === 'win32' ? key.toLowerCase() : key
}
const rememberDragSources = (entries: DragEntry[]): void => {
  for (const entry of entries) dragSources.set(dragPathKey(entry.file), entry.source)
}
ipcRenderer.on('fs:dragPrepared', (_event, entries: DragEntry[]) => rememberDragSources(entries))

const media: MediaApi = {
  forwardAsk: (input) => ipcRenderer.invoke('media:forwardAsk', input),
  onAsk: (callback) => {
    const listener = (_event: unknown, request: Parameters<typeof callback>[0]): void => callback(request)
    ipcRenderer.on('media:ask', listener)
    return () => ipcRenderer.removeListener('media:ask', listener)
  },
  open: (input) => ipcRenderer.invoke('media:open', input),
  release: (token) => ipcRenderer.invoke('media:release', token),
  cancel: (requestId) => ipcRenderer.invoke('media:cancel', requestId),
  versions: (path) => ipcRenderer.invoke('media:versions', path),
  check: (input) => ipcRenderer.invoke('media:check', input),
  saveCapture: (input) => ipcRenderer.invoke('media:saveCapture', input),
  onProgress: (callback) => {
    const listener = (_event: unknown, progress: Parameters<typeof callback>[0]): void => callback(progress)
    ipcRenderer.on('media:progress', listener)
    return () => ipcRenderer.removeListener('media:progress', listener)
  }
}

const workBoard: BoardApi = {
  open: (workspace, folder) => ipcRenderer.invoke('workBoard:open', workspace, folder),
  snapshot: workspace => ipcRenderer.invoke('workBoard:snapshot', workspace),
  skills: workspace => ipcRenderer.invoke('workBoard:skills', workspace),
  skillFile: (workspace, name) => ipcRenderer.invoke('workBoard:skillFile', workspace, name),
  saveSkillFile: (workspace, file, mode) => ipcRenderer.invoke('workBoard:saveSkillFile', workspace, file, mode),
  removeSkillFile: (workspace, name) => ipcRenderer.invoke('workBoard:removeSkillFile', workspace, name),
  takeOwnership: (workspace, expectedOwner) => ipcRenderer.invoke('workBoard:takeOwnership', workspace, expectedOwner),
  updateTask: (workspace, id, draft, revision) => ipcRenderer.invoke('workBoard:updateTask', workspace, id, draft, revision),
  removeTask: (workspace, id, revision) => ipcRenderer.invoke('workBoard:removeTask', workspace, id, revision),
  addFollowUp: (workspace, sourceId, draft, requestId, expectedRevision) =>
    ipcRenderer.invoke('workBoard:addFollowUp', workspace, sourceId, draft, requestId, expectedRevision),
  add: (workspace, drafts, batchId) => ipcRenderer.invoke('workBoard:add', workspace, drafts, batchId),
  decide: (workspace, id, action, reason, expectedRevision, todoScope) => ipcRenderer.invoke('workBoard:decide', workspace, id, action, reason, expectedRevision, todoScope),
  reorder: (workspace, ids) => ipcRenderer.invoke('workBoard:reorder', workspace, ids),
  configure: (workspace, patch) => ipcRenderer.invoke('workBoard:configure', workspace, patch),
  saveTeams: (workspace, teams) => ipcRenderer.invoke('workBoard:saveTeams', workspace, teams),
  saveDepartmentBundle: (workspace, bundle) => ipcRenderer.invoke('workBoard:saveDepartmentBundle', workspace, bundle),
  draftDepartment: (workspace, input) => ipcRenderer.invoke('workBoard:draftDepartment', workspace, input),
  saveRoutines: (workspace, routines) => ipcRenderer.invoke('workBoard:saveRoutines', workspace, routines),
  restoreTeams: (workspace, id) => ipcRenderer.invoke('workBoard:restoreTeams', workspace, id),
  importLegacyTeams: (workspace) => ipcRenderer.invoke('workBoard:importLegacyTeams', workspace),
  suggestedTeams: (workspace) => ipcRenderer.invoke('workBoard:suggestedTeams', workspace),
  agentFile: (workspace, name) => ipcRenderer.invoke('workBoard:agentFile', workspace, name),
  saveAgentFile: (workspace, file, mode) => ipcRenderer.invoke('workBoard:saveAgentFile', workspace, file, mode),
  removeAgentFile: (workspace, name) => ipcRenderer.invoke('workBoard:removeAgentFile', workspace, name),
  detail: (workspace, id) => ipcRenderer.invoke('workBoard:detail', workspace, id),
  downloadDocument: (workspace, id, path) => ipcRenderer.invoke('workBoard:downloadDocument', workspace, id, path),
  downloadReport: (workspace, id) => ipcRenderer.invoke('workBoard:downloadReport', workspace, id),
  documentPath: (workspace, id, path) => ipcRenderer.invoke('workBoard:documentPath', workspace, id, path),
  documentText: (workspace, id, path, offset) => ipcRenderer.invoke('workBoard:documentText', workspace, id, path, offset),
  daily: workspace => ipcRenderer.invoke('workBoard:daily', workspace),
  counts: inbox => ipcRenderer.invoke('workBoard:counts', inbox),
  onChange: listener => {
    const changed = (_event: Electron.IpcRendererEvent, workspace: string, message?: string) => listener(workspace, message)
    ipcRenderer.on('workBoard:changed', changed)
    return () => ipcRenderer.removeListener('workBoard:changed', changed)
  }
}

const departments: import('../shared/workBoard').DepartmentsApi = {
  snapshot: (scope) => ipcRenderer.invoke('departments:snapshot', scope),
  save: (scope, teams) => ipcRenderer.invoke('departments:save', scope, teams),
  saveBundle: (scope, bundle) => ipcRenderer.invoke('departments:saveBundle', scope, bundle),
  restore: (scope, versionId) => ipcRenderer.invoke('departments:restore', scope, versionId),
  suggested: (scope) => ipcRenderer.invoke('departments:suggested', scope),
  agentFile: (scope, name) => ipcRenderer.invoke('departments:agentFile', scope, name),
  saveAgentFile: (scope, file, mode) => ipcRenderer.invoke('departments:saveAgentFile', scope, file, mode),
  removeAgentFile: (scope, name) => ipcRenderer.invoke('departments:removeAgentFile', scope, name),
  draftWithAi: (scope, input) => ipcRenderer.invoke('departments:draftWithAi', scope, input)
}

const api = {
  workBoard,
  departments,
  claudeRemoteControl: {
    open: (input) => ipcRenderer.invoke('claudeRemoteControl:open', input),
    bounds: (id, bounds) => ipcRenderer.invoke('claudeRemoteControl:bounds', id, bounds),
    close: (id) => ipcRenderer.invoke('claudeRemoteControl:close', id)
  } satisfies ClaudeRemoteControlApi,
  media,
  remotion: {
    open: (options: RemotionPreviewOptions): Promise<RemotionPreviewResult> => ipcRenderer.invoke('remotion:open', options),
    close: (sessionId: string): Promise<void> => ipcRenderer.invoke('remotion:close', sessionId),
    onSelection: (callback: (selection: RemotionPreviewSelection) => void): (() => void) => {
      const listener = (_event: unknown, selection: RemotionPreviewSelection): void => callback(selection)
      ipcRenderer.on('remotion:selection', listener)
      return () => ipcRenderer.removeListener('remotion:selection', listener)
    }
  },
  app: {
    info: (): Promise<{
      version: string
      homeDirectory: string
      downloadsDirectory: string
      platform: string
      versions: { electron: string; node: string; chrome: string }
    }> => ipcRenderer.invoke('app:info'),
    generalChatDirectory: (profileId?: string): Promise<string> => ipcRenderer.invoke('app:generalChatDirectory', profileId),
    openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url),
    openHtml: (path: string): Promise<void> => ipcRenderer.invoke('app:openHtml', path),
    newWindow: (opts?: NewWindowOptions): Promise<void> => ipcRenderer.invoke('window:new', opts),
    closeWindow: (): Promise<void> => ipcRenderer.invoke('window:close'),
    forceCloseWindow: (): Promise<void> => ipcRenderer.invoke('window:forceClose'),
    cancelWindowClose: (): void => ipcRenderer.send('window:cancelClose'),
    setWindowTitle: (title: string): Promise<void> =>
      ipcRenderer.invoke('app:setWindowTitle', title),
    requestAttention: (reason?: 'done' | 'question'): void =>
      ipcRenderer.send('app:requestAttention', { reason }),
    notify: (payload: { termId: string; title: string; body: string; urgency: 'done' | 'question' }): void =>
      ipcRenderer.send('app:notify', payload),
    dismissNotify: (termId: string): void => ipcRenderer.send('app:dismissNotify', { termId }),
    setBadgeCount: (count: number): void => ipcRenderer.send('app:setBadgeCount', count),
    onNotifyActivate: (cb: (termId: string) => void): (() => void) => {
      const listener = (_e: unknown, termId: string): void => cb(termId)
      ipcRenderer.on('app:notifyActivate', listener)
      return () => ipcRenderer.removeListener('app:notifyActivate', listener)
    },
    onCloseActiveTab: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('app:closeActiveTab', listener)
      return () => ipcRenderer.removeListener('app:closeActiveTab', listener)
    },
    onCloseActiveCaseTab: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('app:closeActiveCaseTab', listener)
      return () => ipcRenderer.removeListener('app:closeActiveCaseTab', listener)
    },
    onCloseWindowRequest: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('app:closeWindowRequested', listener)
      ipcRenderer.send('window:closeGuardReady', true)
      return () => {
        ipcRenderer.removeListener('app:closeWindowRequested', listener)
        ipcRenderer.send('window:closeGuardReady', false)
      }
    }
  },
  update: {
    check: (): Promise<UpdateCheckResult> => ipcRenderer.invoke('update:check')
  },
  dialog: {
    alert: async (message: string): Promise<void> => {
      await ipcRenderer.invoke('dialog:message', 'alert', message)
    },
    confirm: (message: string): Promise<boolean> =>
      ipcRenderer.invoke('dialog:message', 'confirm', message),
    choose: (input: { message: string; detail?: string; buttons: string[]; cancelIndex?: number }): Promise<number> =>
      ipcRenderer.invoke('dialog:choose', input),
    openCase: (): Promise<{ path: string; name: string } | null> =>
      ipcRenderer.invoke('dialog:openCase'),
    pickFolder: (opts?: {
      title?: string
      defaultPath?: string
    }): Promise<{ path: string; name: string } | null> =>
      ipcRenderer.invoke('dialog:pickFolder', opts),
    pickOfficeLogo: (): Promise<
      { path: string; name: string; width: number; height: number; error?: never } | { error: string } | null
    > => ipcRenderer.invoke('dialog:pickOfficeLogo')
  },
  caseManagement: {
    get: (): Promise<{ ok: boolean; state?: CaseManagementState; error?: string }> => ipcRenderer.invoke('caseManagement:get'),
    update: (input: CaseManagementPatch): Promise<{ ok: boolean; state?: CaseManagementState; error?: string }> => ipcRenderer.invoke('caseManagement:update', input)
  },
  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:set', patch)
  },
  speech: {
    synthesize: input => ipcRenderer.invoke('speech:synthesize', input),
    chooseMp3: () => ipcRenderer.invoke('speech:chooseMp3'),
    saveMp3: (token, audio) => ipcRenderer.invoke('speech:saveMp3', token, audio),
    cancel: () => ipcRenderer.send('speech:cancel')
  } satisfies SpeechApi,
  dictation: {
    keyStatus: (provider: DictationProvider): Promise<DictationKeyStatus> =>
      ipcRenderer.invoke('dictation:keyStatus', provider),
    setKey: (key: string, provider: DictationProvider): Promise<void> => ipcRenderer.invoke('dictation:setKey', key, provider),
    reviewSpeakers: (input: SpeakerReviewInput): Promise<SpeakerReviewResult> =>
      ipcRenderer.invoke('dictation:reviewSpeakers', input),
    transcribe: (input: DictationTranscribeInput): Promise<DictationTranscribeResult> =>
      ipcRenderer.invoke('dictation:transcribe', input),
    checkpoint: (chunk: DictationCheckpoint): Promise<void> => ipcRenderer.invoke('dictation:checkpoint', chunk),
    backup: (input: DictationBackup): Promise<void> => ipcRenderer.invoke('dictation:backup', input),
    backups: (query: DictationBackupQuery): Promise<DictationBackup[]> => ipcRenderer.invoke('dictation:backups', query),
    removeBackup: (id: string): Promise<void> => ipcRenderer.invoke('dictation:removeBackup', id),
    onPowerSuspend: (cb: () => void): (() => void) => {
      const fn = (): void => cb()
      ipcRenderer.on('power:suspend', fn)
      return () => ipcRenderer.removeListener('power:suspend', fn)
    },
    onPowerResume: (cb: () => void): (() => void) => {
      const fn = (): void => cb()
      ipcRenderer.on('power:resume', fn)
      return () => ipcRenderer.removeListener('power:resume', fn)
    }
  },
  docWarp: {
    decode: (path: string): Promise<{ bytes: ArrayBuffer; converted: boolean }> =>
      ipcRenderer.invoke('docwarp:decode', path),
    loadSidecar: (path: string): Promise<string | null> => ipcRenderer.invoke('docwarp:loadSidecar', path),
    save: (input: {
      sourcePath: string
      outputs: { name: string; data: Uint8Array }[]
      sidecar: string
    }): Promise<{ dir: string; files: string[]; sidecar: string }> => ipcRenderer.invoke('docwarp:save', input)
  },
  export: {
    mdToPdf: (
      html: string,
      defaultPath?: string
    ): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('export:mdToPdf', { html, defaultPath }),
    mdToHwpx: (
      markdown: string,
      title?: string,
      defaultPath?: string
    ): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('export:mdToHwpx', { markdown, title, defaultPath })
  },
  fs: {
    list: (
      dirPath: string,
      opts?: FsListOptions
    ): Promise<{ name: string; path: string; isDir: boolean; mtimeMs?: number }[]> =>
      ipcRenderer.invoke('fs:list', dirPath, opts),
    readBytes: (filePath: string): Promise<ArrayBuffer> =>
      ipcRenderer.invoke('fs:readBytes', filePath),
    readHwpText: (
      filePath: string
    ): Promise<{ ok: boolean; text: string; error?: string }> =>
      ipcRenderer.invoke('fs:readHwpText', filePath),
    readHwpMarkdown: (
      filePath: string
    ): Promise<{ ok: boolean; markdown: string; error?: string }> =>
      ipcRenderer.invoke('fs:readHwpMarkdown', filePath),
    readDocxText: (
      filePath: string
    ): Promise<{ ok: boolean; text: string; error?: string }> =>
      ipcRenderer.invoke('fs:readDocxText', filePath),
    writeText: (
      path: string,
      content: string,
      options?: FsWriteTextOptions
    ): Promise<FsWriteTextResult> =>
      ipcRenderer.invoke('fs:writeText', { path, content, ...options }),
    saveAs: (
      content: string,
      defaultPath?: string
    ): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('fs:saveAs', { content, defaultPath }),
    saveDocumentDraft: (
      identity: DocumentDraftIdentity & { title?: string; content: string }
    ): Promise<{ ok: boolean; entry?: DocumentDraftEntry; error?: string }> =>
      ipcRenderer.invoke('fs:saveDocumentDraft', identity),
    addDocumentDraftHistory: (
      identity: DocumentDraftIdentity & { title?: string; content: string }
    ): Promise<{ ok: boolean; entry?: DocumentDraftHistoryEntry; error?: string }> =>
      ipcRenderer.invoke('fs:addDocumentDraftHistory', identity),
    loadDocumentDraft: (
      identity: DocumentDraftIdentity
    ): Promise<{ ok: boolean; draft?: DocumentDraftEntry | null; error?: string }> =>
      ipcRenderer.invoke('fs:loadDocumentDraft', identity),
    listDocumentDrafts: (): Promise<{
      ok: boolean
      drafts?: DocumentDraftEntry[]
      error?: string
    }> => ipcRenderer.invoke('fs:listDocumentDrafts'),
    listDocumentDraftHistory: (
      identity: DocumentDraftIdentity
    ): Promise<{
      ok: boolean
      history?: DocumentDraftHistoryEntry[]
      error?: string
    }> => ipcRenderer.invoke('fs:listDocumentDraftHistory', identity),
    deleteDocumentDraft: (
      identity: DocumentDraftIdentity
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('fs:deleteDocumentDraft', identity),
    copyInto: (destDir: string, srcPaths: string[]): Promise<{ copied: string[] }> =>
      ipcRenderer.invoke('fs:copyInto', { destDir, srcPaths }),
    adoptCompareVersion: (
      versionPath: string,
      options?: { targetPath?: string; removeVersion?: boolean }
    ): Promise<{ ok: boolean; targetPath?: string; error?: string }> =>
      ipcRenderer.invoke('fs:adoptCompareVersion', {
        versionPath,
        ...(options ?? {})
      }),
    clipboardFiles: (): Promise<{ paths: string[]; formats: string[] }> =>
      ipcRenderer.invoke('fs:clipboardFiles'),
    saveClipboardImage: (data: Uint8Array, mimeType?: string): Promise<{ path: string }> =>
      ipcRenderer.invoke('fs:saveClipboardImage', { data, mimeType }),
    download: (
      source: string | string[]
    ): Promise<{ ok: boolean; path?: string; count?: number; canceled?: boolean; error?: string }> =>
      ipcRenderer.invoke('fs:download', source),
    onDownloadProgress: (cb: (progress: FsDownloadProgress) => void): (() => void) => {
      const listener = (_event: unknown, progress: FsDownloadProgress): void => cb(progress)
      ipcRenderer.on('fs:downloadProgress', listener)
      return () => ipcRenderer.removeListener('fs:downloadProgress', listener)
    },
    watch: (dir: string, cb: (event: FsWatchEvent) => void): (() => void) => {
      const id = `fs-watch-${++fsWatchSeq}`
      const listener = (_event: unknown, event: FsWatchEvent & { id?: string }): void => {
        if (event.id === id) cb(event)
      }
      ipcRenderer.on('fs:changed', listener)
      ipcRenderer.send('fs:watch', { id, dir })
      return () => {
        ipcRenderer.removeListener('fs:changed', listener)
        ipcRenderer.send('fs:unwatch', id)
      }
    },
    autoDownloadRecords: (
      source: string
    ): Promise<{
      ok: boolean
      path?: string
      count?: number
      downloaded?: number
      skipped?: number
      failed?: number
      inProgress?: boolean
      error?: string
    }> => ipcRenderer.invoke('fs:autoDownloadRecords', source),
    move: (src: string, destDir: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('fs:move', { src, destDir }),
    rename: (
      path: string,
      name: string
    ): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('fs:rename', { path, name }),
    delete: (path: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('fs:delete', path),
    mkdir: (dir: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('fs:mkdir', { dir, name }),
    createFile: (
      dir: string,
      name: string,
      content?: string
    ): Promise<{ ok: boolean; path?: string; error?: string }> =>
      ipcRenderer.invoke('fs:createFile', { dir, name, content }),
    pathForFile: (file: File): string => webUtils.getPathForFile(file),
    prepareDrag: async (paths: string[]): Promise<PreparedDrag> => {
      const result: PreparedDrag = await ipcRenderer.invoke('fs:prepareDrag', paths)
      if (result.ok && result.entries) rememberDragSources(result.entries)
      return result
    },
    startDrag: (id: string): void => ipcRenderer.send('fs:startDrag', id),
    dragPathsForFiles: (files: File[]): string[] => {
      const paths = files.map((file) => dragSources.get(dragPathKey(webUtils.getPathForFile(file))))
      return paths.length && paths.every((path): path is string => !!path) ? paths : []
    },
    onDragError: (cb: (message: string) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, message: string): void => cb(message)
      ipcRenderer.on('fs:dragError', listener)
      return () => ipcRenderer.removeListener('fs:dragError', listener)
    },
    listPdfs: (dir: string): Promise<{ name: string; path: string }[]> =>
      ipcRenderer.invoke('fs:listPdfs', dir),
    readText: (
      filePath: string
    ): Promise<{
      ext: string
      kind: 'text' | 'binary'
      text: string
      size: number
      mtimeMs?: number
      truncated?: boolean
    }> => ipcRenderer.invoke('fs:readText', filePath),
    stat: (
      filePath: string
    ): Promise<
      | { ok: true; size: number; isDir: boolean; mtimeMs?: number }
      | { ok: false; error: string; missing: boolean }
    > => ipcRenderer.invoke('fs:stat', filePath)
  },
  projects: {
    workspace: (id: string): Promise<{ cwd: string; project: Project; ssh?: SshConn; profileId?: string }> => ipcRenderer.invoke('projects:workspace', id),
    setWorkingFolder: (id: string, folder: ProjectFolderLink, expectedUpdatedAt: string): Promise<{ cwd: string; project: Project; ssh?: SshConn; profileId?: string }> =>
      ipcRenderer.invoke('projects:setWorkingFolder', id, folder, expectedUpdatedAt),
    list: (): Promise<Project[]> => ipcRenderer.invoke('projects:list'),
    save: (input: ProjectInput): Promise<Project> => ipcRenderer.invoke('projects:save', input),
    remove: (id: string, expectedUpdatedAt?: string): Promise<void> =>
      ipcRenderer.invoke('projects:remove', id, expectedUpdatedAt),
    onChanged: (callback: () => void): (() => void) => {
      const listener = (): void => callback()
      ipcRenderer.on('projects:changed', listener)
      return () => ipcRenderer.removeListener('projects:changed', listener)
    }
  },
  case: {
    getPairing: (drafts: string): Promise<string | undefined> =>
      ipcRenderer.invoke('case:getPairing', drafts),
    setPairing: (drafts: string, records: string): Promise<void> =>
      ipcRenderer.invoke('case:setPairing', { drafts, records }),
    getJsPairing: (id: string): Promise<{ drafts: string; records?: string } | undefined> =>
      ipcRenderer.invoke('case:getJsPairing', id),
    setJsPairing: (id: string, drafts: string, records?: string): Promise<void> =>
      ipcRenderer.invoke('case:setJsPairing', { id, drafts, records }),
    pairingsForCase: (
      caseId: string
    ): Promise<{ key: string; drafts: string; records?: string; updatedAt: string }[]> =>
      ipcRenderer.invoke('case:pairingsForCase', caseId),
    previewHomeSessionMoves: (): Promise<{ ok: true; items: HomeSessionMoveItem[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke('caseSessions:previewHomeMoves'),
    runHomeSessionMoves: (keys: string[]): Promise<{ ok: true; results: HomeSessionMoveResult[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke('caseSessions:runHomeMoves', keys),
    history: (): Promise<
      { drafts: string; records?: string; name: string; ts: number }[]
    > => ipcRenderer.invoke('case:history'),
    addHistory: (entry: {
      drafts: string
      records?: string
      name: string
    }): Promise<{ drafts: string; records?: string; name: string; ts: number }[]> =>
      ipcRenderer.invoke('case:addHistory', entry)
  },
  js: {
    workspaceStatus: () => ipcRenderer.invoke('workspace:status'),
    workspaceSet: (value: boolean) => ipcRenderer.invoke('workspace:set', value),
    onTokenChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('js:tokenChanged', listener)
      return () => ipcRenderer.removeListener('js:tokenChanged', listener)
    },
    upcomingHearings: (): Promise<{ ok: boolean; hearings?: JsUpcomingHearing[]; fetchedAt?: string; error?: string; complete?: boolean }> => ipcRenderer.invoke('js:upcomingHearings'),
    setToken: (token: string): Promise<void> => ipcRenderer.invoke('js:setToken', token),
    hasToken: (): Promise<boolean> => ipcRenderer.invoke('js:hasToken'),
    hearingSummary: (): Promise<{ ok: boolean; summary?: { todayCount: number; weekCount: number; fetchedAt: string }; error?: string }> => ipcRenderer.invoke('js:hearingSummary'),
    tokenStatus: (): Promise<'ok' | 'missing' | 'locked'> => ipcRenderer.invoke('js:tokenStatus'),
    // 시작 화면 준비 상태(설치된 도구·연결 키)
    setupStatus: (): Promise<SetupStatus> => ipcRenderer.invoke('setup:status'),
    listCases: (
      params?: {
        page?: number
        limit?: number
        search?: string
        status?: string
        caseType?: string
        refresh?: boolean
      }
    ): Promise<{ ok: boolean; cases?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('js:listCases', params ?? {}),
    getCase: (id: string): Promise<{ ok: boolean; case?: unknown; error?: string }> =>
      ipcRenderer.invoke('js:getCase', id),
    caseClosurePreview: (id: string): Promise<{ ok: boolean; preview?: CaseClosurePreview; error?: string }> => ipcRenderer.invoke('js:caseClosurePreview', id),
    updateCaseStatus: (id: string, status: string, taskDispositions?: CaseTaskDisposition[], version?: number): Promise<{ ok: boolean; case?: unknown; recurringTasksNotice?: RecurringTasksNotice | null; error?: string }> => ipcRenderer.invoke('js:updateCaseStatus', { id, status, taskDispositions, version }),
    updateCaseEngagement: (id: string, engagementStatus: string, taskDispositions?: CaseTaskDisposition[], version?: number): Promise<{ ok: boolean; case?: unknown; recurringTasksNotice?: RecurringTasksNotice | null; error?: string }> => ipcRenderer.invoke('js:updateCaseEngagement', { id, engagementStatus, taskDispositions, version })
  },
  todo: {
    assignees: (params: TodoAssigneesParams): Promise<{ ok: boolean; assignees?: { id: string; name: string }[]; error?: string }> => ipcRenderer.invoke('todo:assignees', params),
    capabilities: (): Promise<{ ok: boolean; capabilities?: TodoCapabilities; error?: string }> => ipcRenderer.invoke('todo:capabilities'),
    evidenceSuggestions: (id: string): Promise<{ ok: boolean; candidates?: TodoEvidence[]; error?: string }> => ipcRenderer.invoke('todo:evidenceSuggestions', id),
    list: (params?: ListTodosParams): Promise<{ ok: boolean; todos?: JsTodo[]; error?: string }> =>
      ipcRenderer.invoke('todo:list', params ?? {}),
    get: (id: string): Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:get', id),
    create: (input: TodoMutationInput): Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:create', input),
    update: (
      id: string,
      patch: TodoMutationInput
    ): Promise<{ ok: boolean; todo?: JsTodo | null; nextTask?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:update', { id, patch }),
    complete: (
      id: string,
      progressText?: string,
      context?: TodoTerminalContext,
      options?: TodoStatusOptions
    ): Promise<{ ok: boolean; todo?: JsTodo | null; nextTask?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:complete', { id, progressText, context, options }),
    archive: (id: string, options?: TodoStatusOptions): Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:archive', { id, options }),
    appendProgress: (
      id: string,
      text: string,
      context?: TodoTerminalContext
    ): Promise<{ ok: boolean; todo?: JsTodo | null; error?: string }> =>
      ipcRenderer.invoke('todo:appendProgress', { id, text, context }),
    applyTerminalCommand: (
      command: string,
      context?: TodoTerminalContext
    ): Promise<TodoTerminalResult> =>
      ipcRenderer.invoke('todo:applyTerminalCommand', { command, context }),
    listFolderLinks: (): Promise<{ ok: boolean; links?: Record<string, TodoFolderLink>; error?: string }> =>
      ipcRenderer.invoke('todo:listFolderLinks'),
    setFolderLink: (
      todoId: string,
      folder: TodoFolderInput | null
    ): Promise<{ ok: boolean; links?: Record<string, TodoFolderLink>; error?: string }> =>
      ipcRenderer.invoke('todo:setFolderLink', { todoId, folder }),
    onFolderLinksChanged: (callback: (links: Record<string, TodoFolderLink>) => void): (() => void) => {
      const listener = (_e: Electron.IpcRendererEvent, links: Record<string, TodoFolderLink>): void => callback(links)
      ipcRenderer.on('todo:folderLinksChanged', listener)
      return () => ipcRenderer.removeListener('todo:folderLinksChanged', listener)
    }
  },
  ssh: {
    // 원격 디렉터리 목록 (사건 폴더 선택용). 키/agent 인증 시에만 성공.
    listDir: (
      profile: SshProfile,
      path: string,
      opts?: { refresh?: boolean }
    ): Promise<
      { ok: true; entries: RemoteEntry[]; cwd: string } | { ok: false; error: string }
    > => ipcRenderer.invoke('ssh:listDir', { profile, path, ...opts }),
    searchDirs: (
      profile: SshProfile,
      path: string,
      opts: { query: string; maxDepth?: number; limit?: number }
    ): Promise<
      | { ok: true; entries: RemoteEntry[]; cwd: string; truncated?: boolean }
      | { ok: false; error: string }
    > => ipcRenderer.invoke('ssh:searchDirs', { profile, path, ...opts }),
    test: (
      profile: SshProfile
    ): Promise<{ ok: true; cwd: string } | { ok: false; error: string }> =>
      ipcRenderer.invoke('ssh:test', profile),
    clearDirCache: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('ssh:clearDirCache')
  },
  sessions: {
    current: (
      cwd: string,
      since?: number,
      ssh?: SshConn
    ): Promise<{ sessionId: string; title?: string } | null> =>
      ipcRenderer.invoke('sessions:current', { cwd, since, ssh }),
    list: (
      cwd: string,
      ssh?: SshConn,
      context?: SessionSearchContext,
      limit?: number
    ): Promise<SessionListEntry[]> =>
      ipcRenderer.invoke('sessions:list', { cwd, ssh, context, limit }),
    transcript: (sessionId: string, ssh?: SshConn, provider?: AgentProvider): Promise<SessionTranscript | null> =>
      ipcRenderer.invoke('sessions:transcript', { sessionId, ssh, ...(provider ? { provider } : {}) }),
    remember: (input: SessionRememberInput): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('sessions:remember', input),
    byCase: (q: CaseActivityQuery): Promise<Record<string, CaseActivity>> =>
      ipcRenderer.invoke('sessions:byCase', q),
    workLog: (days?: number, options?: { quick?: boolean; force?: boolean }): Promise<WorkLogDay[]> =>
      ipcRenderer.invoke('sessions:workLog', { days, quick: options?.quick, force: options?.force }),
    advisoryTime: (input: import('../main/workTimeLink').WorkTimeRequest): Promise<import('../main/workTimeLink').WorkTimeResult> =>
      ipcRenderer.invoke('sessions:advisoryTime', input),
    workLogDepartments: (): Promise<WorkLogDepartment[]> => ipcRenderer.invoke('sessions:workLogDepartments'),
    loadBoardState: (): Promise<{
      version: 1
      updatedAt: number
      overrides: Record<string, { state: 'done' | 'review'; at: number }>
      liveSnapshots?: unknown[]
      remoteLiveSnapshots?: unknown[]
    }> => ipcRenderer.invoke('sessions:loadBoardState'),
    saveBoardState: (patch: {
      overrides?: Record<string, { state: 'done' | 'review'; at: number }>
      liveSnapshots?: unknown[]
    }): Promise<{
      ok: boolean
      state: {
        version: 1
        updatedAt: number
        overrides: Record<string, { state: 'done' | 'review'; at: number }>
        liveSnapshots?: unknown[]
        remoteLiveSnapshots?: unknown[]
      }
    }> =>
      ipcRenderer.invoke('sessions:saveBoardState', patch),
    loadActivityState: (): Promise<{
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
    }> => ipcRenderer.invoke('sessions:loadActivityState'),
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
    }): Promise<{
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
    }> => ipcRenderer.invoke('sessions:saveActivityState', patch),
    setDepartment: (input: SessionDepartmentInput): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('sessions:setDepartment', input),
    byFolder: (q: CaseActivityQuery): Promise<FolderActivity[]> =>
      ipcRenderer.invoke('sessions:byFolder', q)
  },
  agent: {
    create: (opts: AgentCreateOptions): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:create', opts),
    snapshot: (sessionId: string, opts?: AgentSessionSnapshotOptions): Promise<AgentSessionSnapshotResult> =>
      opts ? ipcRenderer.invoke('agent:snapshot', sessionId, opts) : ipcRenderer.invoke('agent:snapshot', sessionId),
    moveTranscript: (input: AgentTranscriptMoveInput): Promise<AgentTranscriptMoveResult> =>
      ipcRenderer.invoke('agent:moveTranscript', input),
    worktreeFork: (input: AgentWorktreeForkInput): Promise<AgentWorktreeForkResult> =>
      ipcRenderer.invoke('agent:worktreeFork', input),
    send: (sessionId: string, input: AgentSendInput): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:send', { sessionId, input }),
    models: (sessionId: string): Promise<AgentModelListResult> =>
      ipcRenderer.invoke('agent:models', sessionId),
    departments: (sessionId: string): Promise<AgentDepartmentsResult> =>
      ipcRenderer.invoke('agent:departments', sessionId),
    setDepartment: (sessionId: string, department?: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('agent:setDepartment', { sessionId, department }),
    setModel: (sessionId: string, model?: string, reasoningEffort?: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:setModel', { sessionId, model, reasoningEffort }),
    slashCommand: (sessionId: string, command: string, argument?: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:slashCommand', { sessionId, command, argument }),
    mcpStatus: (sessionId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:mcpStatus', sessionId),
    promoteQueued: (sessionId: string, queueId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:promoteQueued', { sessionId, queueId }),
    removeQueued: (sessionId: string, queueId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:removeQueued', { sessionId, queueId }),
    approve: (decision: AgentPermissionDecision): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:approve', decision),
    answerDialog: (answer: AgentDialogAnswer): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:answerDialog', answer),
    interrupt: (sessionId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:interrupt', sessionId),
    close: (sessionId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:close', sessionId),
    authLogin: (sessionId: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:authLogin', sessionId),
    authInput: (sessionId: string, text: string): Promise<AgentCommandResult> =>
      ipcRenderer.invoke('agent:authInput', { sessionId, input: { text } }),
    onEvent: (cb: (event: AgentEvent) => void): (() => void) => {
      const listener = (_e: unknown, event: AgentEvent): void => cb(event)
      ipcRenderer.on('agent:event', listener)
      return () => ipcRenderer.removeListener('agent:event', listener)
    }
  },
  workspace: {
    sharedUiRead: (ssh: SshConn): Promise<SharedUiResult> => ipcRenderer.invoke('workspace:sharedUiRead', ssh),
    sharedUiApply: (ssh: SshConn, operation: SharedUiOperation): Promise<SharedUiResult> => ipcRenderer.invoke('workspace:sharedUiApply', ssh, operation),

    save: (snapshot: WorkspaceSnapshot): Promise<WorkspaceSaveResult> =>
      ipcRenderer.invoke('workspace:save', snapshot),
    list: (): Promise<WorkspaceListResult> => ipcRenderer.invoke('workspace:list'),
    load: (id?: string): Promise<WorkspaceLoadResult> => ipcRenderer.invoke('workspace:load', id),
    autoSave: (
      snapshot: WorkspaceSnapshot,
      location: AutomaticWorkspaceLocation
    ): Promise<WorkspaceSaveResult & { remoteError?: string }> =>
      ipcRenderer.invoke('workspace:autoSave', { snapshot, location }),
    autoLoad: (location: AutomaticWorkspaceLocation, observe?: boolean): Promise<AutomaticWorkspaceLoadResult> =>
      ipcRenderer.invoke('workspace:autoLoad', location, observe),
    autoList: (ssh?: SshConn, includeClosed?: boolean): Promise<{ ok: boolean; snapshots?: WorkspaceSnapshot[]; error?: string }> =>
      ipcRenderer.invoke('workspace:autoList', ssh, includeClosed),
    autoObserve: (location: AutomaticWorkspaceLocation, snapshot: WorkspaceSnapshot): Promise<void> =>
      ipcRenderer.invoke('workspace:autoObserve', location, snapshot),
    exportFile: (snapshot: WorkspaceSnapshot): Promise<WorkspaceSaveResult> =>
      ipcRenderer.invoke('workspace:exportFile', snapshot),
    importFile: (): Promise<WorkspaceLoadResult> => ipcRenderer.invoke('workspace:importFile')
  },
  claude: {
    ask: (payload: string, opts?: SendClaudeOptions): Promise<void> => ipcRenderer.invoke('claude:ask', payload, opts),
    onIncoming: (cb: (payload: string, opts?: SendClaudeOptions) => void): (() => void) => {
      const listener = (_e: unknown, payload: string, opts?: SendClaudeOptions): void => cb(payload, opts)
      ipcRenderer.on('claude:incoming', listener)
      return () => ipcRenderer.removeListener('claude:incoming', listener)
    }
  },
  tabs: {
    returnToWindow: (payload: TabPayload): Promise<TabMoveResult> =>
      ipcRenderer.invoke('tabs:returnToWindow', payload),
    beginDrag: (payload: TabPayload): Promise<void> =>
      ipcRenderer.invoke('tabs:beginDrag', payload),
    dropOnTabBar: (side?: 'left' | 'right'): Promise<TabMoveResult> =>
      ipcRenderer.invoke('tabs:dropOnTabBar', { side }),
    endDrag: (onlyTab = false): Promise<TabMoveResult> => ipcRenderer.invoke('tabs:endDrag', onlyTab),
    ready: (): Promise<void> => ipcRenderer.invoke('tabs:ready'),
    onReceive: (cb: (p: TabPayload) => void): (() => void) => {
      const listener = (_e: unknown, p: TabPayload): void => cb(p)
      ipcRenderer.on('tabs:receive', listener)
      return () => ipcRenderer.removeListener('tabs:receive', listener)
    }
  },
  pty: {
    create: (opts: PtyCreateOpts): Promise<void> => ipcRenderer.invoke('pty:create', opts),
    write: (id: string, data: string): void => ipcRenderer.send('pty:write', { id, data }),
    resize: (id: string, cols: number, rows: number): void =>
      ipcRenderer.send('pty:resize', { id, cols, rows }),
    detach: (id: string): void => ipcRenderer.send('pty:detach', { id }),
    kill: (id: string): void => ipcRenderer.send('pty:kill', { id }),
    onData: (cb: (p: { id: string; data: string }) => void): (() => void) => {
      const listener = (_e: unknown, p: { id: string; data: string }): void => cb(p)
      ipcRenderer.on('pty:data', listener)
      return () => ipcRenderer.removeListener('pty:data', listener)
    },
    onExit: (cb: (p: { id: string; exitCode: number }) => void): (() => void) => {
      const listener = (_e: unknown, p: { id: string; exitCode: number }): void => cb(p)
      ipcRenderer.on('pty:exit', listener)
      return () => ipcRenderer.removeListener('pty:exit', listener)
    }
  },
  deck: {
    publishState: (state: DeckStateSnapshot): void => ipcRenderer.send('deck:state', state),
    onAction: (cb: (action: DeckActionCommand) => void): (() => void) => {
      const listener = (_e: unknown, action: DeckActionCommand): void => cb(action)
      ipcRenderer.on('deck:action', listener)
      return () => ipcRenderer.removeListener('deck:action', listener)
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('lt', api)
  } catch (error) {
    console.error('[preload] contextBridge 노출 실패', error)
  }
} else {
  // contextIsolation 비활성 시 폴백 (개발 편의용; 배포에서는 항상 isolated)
  ;(window as unknown as { lt: typeof api }).lt = api
}

export type LtApi = typeof api
