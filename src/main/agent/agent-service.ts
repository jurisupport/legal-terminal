import { normalizeMediaSelection, mediaSelectionText } from '../../shared/media'
import { shell, type IpcMain, type WebContents } from 'electron'
import { createHash, randomUUID } from 'crypto'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { copyFileSync, existsSync, mkdirSync } from 'fs'
import { mkdir, realpath, stat } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { createRequire } from 'module'
import { basename, dirname, isAbsolute, join, relative, win32 } from 'path'
import { readSessionTokenUsage, rememberSessionMeta, sessionDepartment } from '../sessions'
import type { SessionDepartment } from '../workLogData'
import {
  query,
  type EffortLevel,
  type McpServerStatus,
  type McpHttpServerConfig,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type UserDialogRequest,
  type UserDialogResult
} from '@anthropic-ai/claude-agent-sdk'
import type {
  AgentAttachment,
  AgentCommandResult,
  AgentCompareConfig,
  AgentCreateOptions,
  AgentContextUsage,
  AgentEvent,
  AgentAuthInput,
  AgentAuthStatus,
  AgentDialogAnswer,
  AgentDialogQuestion,
  AgentDialogRequest,
  AgentModelListResult,
  AgentModelOption,
  AgentPermissionDecision,
  AgentPermissionMode,
  AgentPermissionRequest,
  AgentProvider,
  AgentSendInput,
  AgentSessionPreviewMessage,
  AgentSessionSnapshotOptions,
  AgentSessionSnapshotResult,
  AgentSlashCommand,
  AgentSshConn,
  AgentSource,
  AgentStatus,
  AgentRateLimitUsage,
  AgentTokenUsage,
  AgentWorktreeForkInput,
  AgentWorktreeForkResult
} from './agent-types'
import {
  buildCompareModePromptContext,
  compareVersionPath,
  compareVersionSuffix,
  currentAgentContext,
  prependAgentContext,
  shouldRedirectCompareWritePath
} from './agentPrompt'
import type { AgentWorkspaceContext } from '../../shared/agentWorkspaceContext'
import { isHomeLikeFolder } from '../../shared/caseWorkFolder'
import { listTodos, getAgentMcpConnection, agentMcpAccountEpoch, onAgentMcpAccountChange } from '../jurisupport'
import { MANAGED_MCP, MANAGED_MCP_ENV, managedToolName, managedToolDecision, managedMcpApproval, managedDisallowedTools, claudeManagedServers, codexManagedConfig, redactManagedSecrets, type ManagedMcpConnection } from './agentMcp'
import { acquireProjectMcp, releaseProjectMcp, disposeProjectMcp, getProjectAgentContext, getProjectWorkspace, forwardProjectMcp } from '../projectAgent'
import { PROJECT_MCP, PROJECT_MCP_ENV, projectToolName, projectToolDecision, projectMcpToken, projectDisallowedTools, claudeProjectServers, codexProjectConfig, type ProjectMcpConnection } from './projectMcpConfig'
import { ANTIGRAVITY_LOGIN_MESSAGE, ANTIGRAVITY_REMOTE_LOGIN_MESSAGE, antigravityExecutable, remoteAntigravityCommand, runAntigravityTurn, runRemoteAntigravityTurn } from './antigravity'
import { codexTurnRunStatus, codexWorkStepStatus } from './agentProgress'
import { AGENT_BUSY_MESSAGE, agentExecutionArgs, agentExecutionCommand } from './agentExecutionLock'
import { moveClaudeTranscript, type TranscriptMoveInput } from './claudeTranscriptMove'
import { RemoteAgentTransport, probeRemoteAgentRun, type RemoteAgentOptions, type RemoteAgentRunInfo } from './remoteAgentTransport'
import {
  buildSshArgs as buildAgentSshArgs,
  getControlPathForProfile,
  type SshUsage
} from '../sshOptions'

export { codexTurnRunStatus, codexWorkStepStatus } from './agentProgress'

type AgentProcess = ChildProcessWithoutNullStreams | RemoteAgentTransport

interface PendingPermission {
  sessionId: string
  toolUseId: string
  input: Record<string, unknown>
  suggestions?: PermissionUpdate[]
  finish: (value: any, decision: 'allow' | 'reject', emitWorking?: boolean) => void
  timer: NodeJS.Timeout | undefined
}

interface PendingDialog {
  sessionId: string
  kind?: 'claude' | 'codex-user-input'
  finish: (value: any, answer?: AgentDialogAnswer) => void
  timer: NodeJS.Timeout | undefined
}

interface QueuedAgentMessage {
  queueId: string
  input: AgentSendInput
  delivery: 'queue' | 'steer'
}

interface CodexPendingRequest {
  method?: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface CodexTurnWaiter {
  turnId?: string
  completed?: boolean
  resolve: () => void
  reject: (error: Error) => void
}

interface ClaudeTask {
  toolId: string
  name?: string
  status: string
  background: boolean
}

interface AgentSession {
  id: string
  cwd: string
  // 사건 작업폴더가 바뀌어 다음 턴부터 적용할 cwd. 대화 기록 이동이 끝나야 cwd가 바뀐다.
  pendingCwd?: string
  title?: string
  provider: AgentProvider
  model?: string
  reasoningEffort?: string
  permissionMode: AgentPermissionMode
  resumeSessionId?: string
  freshSession?: boolean
  claudeFreshConversation?: boolean
  tools?: string[]
  allowedTools?: string[]
  disallowedTools?: string[]
  source: AgentSource
  ssh?: AgentSshConn
  context?: string
  workspaceContext?: AgentWorkspaceContext
  compareMode?: AgentCompareConfig
  managedMcp?: ManagedMcpConnection
  projectMcp?: ProjectMcpConnection
  projectMcpReady?: boolean
  projectTunnel?: { url: string; close: () => void }
  projectConnectionLost?: boolean
  managedAccountInvalid?: boolean
  managedMcpReady?: boolean
  managedSecrets?: Set<string>
  managedToolIds?: Map<string, string>
  codexMcpMode?: AgentPermissionMode
  authStatus?: AgentAuthStatus
  commandProbe?: AbortController
  slashCommands?: AgentSlashCommand[]
  antigravityQuotaProbe?: AbortController
  claudeUsageProbe?: ChildProcessWithoutNullStreams
  claudeUsageProbeLastAt?: number
  claudeUsageSummaryLastContextTokens?: number
  usageHydration?: Promise<void>
  claudeTurnUsageBase?: AgentTokenUsage
  claudeTurnUsage?: Omit<AgentTokenUsage, 'turns' | 'updatedAt'>
  claudeTurnUsageMessageIds?: Set<string>
  viewers: Map<number, WebContents>
  pendingPermissions: Map<string, PendingPermission>
  pendingDialogs: Map<string, PendingDialog>
  dialogs: Map<string, AgentDialogRequest>
  assistantMessages: Set<string>
  assistantText: Map<string, string>
  assistantStreamed: Set<string>
  previewMessages?: AgentSessionPreviewMessage[]
  startedTools: Set<string>
  proposedDiffTools?: Set<string>
  claudeTasks?: Map<string, ClaudeTask>
  claudeBackgroundTasks?: Set<string>
  queue: QueuedAgentMessage[]
  turnUserMessageId?: string
  turnAssistantMessageId?: string
  activeAssistantMessageId?: string
  running?: AbortController
  remoteProcess?: AgentProcess
  remoteRunMetadata?: Record<string, unknown>
  remoteRestoring?: boolean
  remoteRestoreTimer?: NodeJS.Timeout
  pendingModelList?: { promise: Promise<AgentModelListResult>; resume: () => void }
  remoteReplay?: boolean
  remoteHistoricalRestore?: boolean
  detached?: boolean
  lastStatus?: AgentStatus
  authProcess?: ChildProcessWithoutNullStreams
  authCallbackForward?: string
  authCallbackPreparing?: boolean
  authRemotePid?: number
  authStdoutBuffer?: string
  authUrlBuffers?: { stdout: string; stderr: string }
  authUrlFound?: boolean
  codexProcess?: AgentProcess
  codexInitialized?: boolean
  codexExecutionProtected?: boolean
  codexThreadReady?: boolean
  codexThreadId?: string
  codexRequestSeq?: number
  codexPending?: Map<number, CodexPendingRequest>
  codexStdoutBuffer?: string
  codexTurnWaiter?: CodexTurnWaiter
  codexTokenUsageTurnIds?: Set<string>
  codexActiveWork?: Set<string>
  tokenUsage: AgentTokenUsage
  contextUsage?: AgentContextUsage
  rateLimitUsage?: AgentRateLimitUsage
  rateLimitUsages?: Map<string, AgentRateLimitUsage>
  turnCount?: number
  firstUserText?: string
  lastUserText?: string
  lastPromptAt?: number
  recordedPromptAt?: number
  titleGenRunning?: boolean
  titleGeneratedAtTurn?: number
  generatedTitle?: string
  workSummaryRunning?: boolean
  // 입력창에서 고른 부서. 세션 ID가 생기기 전이면 첫 턴 결과에서 저장한다.
  pendingDepartment?: SessionDepartment
  activeDepartmentTools?: Partial<Record<import('../../shared/workBoard').BoardDepartmentToolKey, import('../../shared/workBoard').BoardToolLevel>>
  workSummaryAtTurn?: number
  workSummaryTimer?: NodeJS.Timeout
}

const sessions = new Map<string, AgentSession>()
const CLAUDE_DIALOG_KINDS = ['permission_ask_user_question']
const projectWorkspaceUpdates = new Set<string>()
const PROJECT_WORKSPACE_UPDATING = '프로젝트 작업 폴더를 변경하고 있습니다. 잠시 후 다시 시도해 주세요.'

function projectWorkspaceUpdating(session: Pick<AgentSession, 'workspaceContext'>): boolean {
  return session.workspaceContext?.kind === 'project' && Boolean(session.workspaceContext.projectId && projectWorkspaceUpdates.has(session.workspaceContext.projectId))
}

// Keep native conversation identity while replacing only an idle execution directory.
// The caller validates the folder and supplies an optimistic store commit; no AI turn is sent.
export async function retargetProjectAgentWorkspace<T>(
  projectId: string,
  prepare: () => Promise<{ cwd: string; ssh?: AgentSshConn; commit: () => Promise<T> }>
): Promise<T> {
  if (projectWorkspaceUpdates.has(projectId)) throw new Error(PROJECT_WORKSPACE_UPDATING)
  projectWorkspaceUpdates.add(projectId)
  try {
    const targets = [...sessions.values()].filter((session) => session.workspaceContext?.kind === 'project' && session.workspaceContext.projectId === projectId)
    if (targets.some((session) => session.running || session.authProcess || session.remoteRestoring || session.remoteProcess || session.queue.length || currentSessionStatus(session) !== 'idle')) {
      throw new Error('프로젝트의 AI 작업과 대기 중인 지시가 끝난 뒤 작업 폴더를 변경해 주세요.')
    }
    const next = await prepare()
    for (const session of targets) {
      const current = session.ssh
      const expected = next.ssh
      if (session.source !== (expected ? 'ssh' : 'local') || Boolean(current) !== Boolean(expected) ||
        (current && expected && (current.host !== expected.host || current.user !== expected.user || (current.port ?? 22) !== (expected.port ?? 22) ||
          (current.identityFile ?? '') !== (expected.identityFile ?? '') || Boolean(current.remoteControl) !== Boolean(expected.remoteControl)))) {
        throw new Error('기존 대화를 유지하려면 같은 컴퓨터의 작업 폴더를 선택해 주세요.')
      }
      session.commandProbe?.abort()
      session.commandProbe = undefined
    }
    await Promise.all(targets.map((session) => withTimeout(stopCodexProcess(session), '작업 폴더 변경을 위한 실행 연결 종료')))
    const result = await next.commit()
    for (const session of targets) {
      if (sessions.get(session.id) !== session) continue
      releaseSessionProjectMcp(session)
      session.projectConnectionLost = false
      session.cwd = next.cwd
      session.workspaceContext = { ...session.workspaceContext!, cwd: next.cwd }
      session.codexThreadReady = false
      session.codexMcpMode = undefined
      session.remoteRunMetadata = undefined
      session.slashCommands = undefined
      emit(session, { type: 'session:init', sessionId: session.id, title: session.title, cwd: session.cwd, provider: session.provider, source: session.source })
    }
    return result
  } finally {
    projectWorkspaceUpdates.delete(projectId)
  }
}

function claudeSessionServers(session: AgentSession): Record<string, McpHttpServerConfig> {
  return {
    ...(session.projectMcp ? claudeProjectServers(session.projectMcp, session.permissionMode) : {}),
    ...(session.managedMcp ? claudeManagedServers(session.managedMcp, session.permissionMode) : {})
  }
}

function codexSessionConfig(session: AgentSession): Record<string, unknown> | undefined {
  const project = session.projectMcp ? codexProjectConfig(session.projectMcp, session.permissionMode) : {}
  const managed = session.managedMcp ? codexManagedConfig(session.managedMcp, session.permissionMode) : {}
  if (!session.projectMcp && !session.managedMcp && !session.codexThreadId) return
  const config: Record<string, unknown> = { ...project, ...managed }
  config['shell_environment_policy.set'] = {
    ...(project['shell_environment_policy.set'] as Record<string, string> ?? {}),
    ...(managed['shell_environment_policy.set'] as Record<string, string> ?? {}),
    ...(session.codexThreadId ? { LEGAL_TERMINAL_BROWSER_TOKEN: '' } : {})
  }
  if (session.codexThreadId) {
    // Older threads retain the removed built-in browser MCP and its environment config.
    config['mcp_servers.legal_terminal_browser'] = { url: 'http://127.0.0.1:1/mcp', enabled: false }
  }
  return config
}

onAgentMcpAccountChange(() => {
  for (const session of sessions.values()) {
    if (!session.managedMcp && !session.workspaceContext?.todoManagement) continue
    if (!session.managedMcp) {
      if (session.running) interruptAgentSession(session.id)
      continue
    }
    session.managedAccountInvalid = true
    if (session.workspaceContext) session.workspaceContext = { ...session.workspaceContext, todoManagement: false }
    session.managedMcpReady = false
    interruptAgentSession(session.id)
    emit(session, { type: 'error', sessionId: session.id, message: 'JuriSupport 계정이 변경되어 할일 연결을 중지했습니다. 새 할일 Agent를 열어 주세요.', recoverable: true })
  }
})
function assertManagedAccount(session: AgentSession): void {
  if (session.workspaceContext?.todoManagement === false || session.managedAccountInvalid || (session.managedMcp && session.managedMcp.epoch !== agentMcpAccountEpoch())) {
    throw new Error('JuriSupport 계정이 변경되었습니다. 새 할일 Agent를 열어 주세요.')
  }
}

function projectSessionError(session: Pick<AgentSession, 'workspaceContext' | 'source'>, next?: AgentWorkspaceContext): string | undefined {
  const current = session.workspaceContext
  if (current?.kind !== 'project' && next?.kind !== 'project') return
  if (!current?.projectId || current.kind !== 'project' || current.todoManagement !== undefined ||
      (next && (next.kind !== 'project' || next.projectId !== current.projectId || next.todoManagement !== undefined))) {
    return '프로젝트 작업 범위가 변경되었습니다. 해당 프로젝트에서 새 대화를 열어 주세요.'
  }
}

function releaseSessionProjectMcp(session: AgentSession): void {
  session.projectTunnel?.close()
  session.projectTunnel = undefined
  const current = sessions.get(session.id)
  if (!current || current === session) releaseProjectMcp(session.id)
  session.projectMcp = undefined
  session.projectMcpReady = false
}

async function prepareProjectContext(session: AgentSession): Promise<string> {
  const error = projectSessionError(session)
  if (error) throw new Error(error)
  const projectId = session.workspaceContext!.projectId!
  try {
    const workspace = await getProjectWorkspace(projectId)
    if (workspace.ssh) {
      const expected = workspace.ssh
      const actual = session.ssh
      if (session.source !== 'ssh' || !actual || !workspace.profileId || actual.host !== expected.host ||
          actual.user !== expected.user || (actual.port ?? 22) !== (expected.port ?? 22) ||
          (actual.identityFile ?? '') !== (expected.identityFile ?? '') || Boolean(actual.remoteControl) !== Boolean(expected.remoteControl) ||
          session.cwd !== workspace.cwd) throw new Error('프로젝트 원격 실행 위치가 변경되었습니다. 프로젝트에서 새 대화를 열어 주세요.')
    } else if (session.source !== 'local' || await realpath(session.cwd) !== await realpath(workspace.cwd)) {
      throw new Error('프로젝트 전용 작업 폴더가 일치하지 않습니다. 프로젝트에서 대화를 다시 열어 주세요.')
    }
    const context = await getProjectAgentContext(projectId, workspace.cwd)
    if (sessions.get(session.id) !== session || session.running?.signal.aborted) throw new Error('프로젝트 대화가 닫혔습니다.')
    if (!session.projectMcp) {
      session.projectMcp = await acquireProjectMcp(session.id, projectId, {
        isActive: () => sessions.get(session.id) === session && !session.running?.signal.aborted,
        canWrite: () => sessions.get(session.id) === session && Boolean(session.running && !session.running.signal.aborted) &&
          session.permissionMode !== 'plan' && session.permissionMode !== 'dontAsk',
        approveWrite: async (input) => {
          const running = session.running
          if (!running || running.signal.aborted || sessions.get(session.id) !== session) return false
          const result = await requestPermission(session, `mcp__${PROJECT_MCP}__project_record_note`, input, {
            signal: running.signal, toolUseID: randomUUID(), title: '프로젝트 메모 기록'
          })
          return result.behavior === 'allow' && session.running === running && !running.signal.aborted &&
            sessions.get(session.id) === session && projectToolDecision(`mcp__${PROJECT_MCP}__project_record_note`, session.permissionMode) !== 'deny'
        }
      })
      if (sessions.get(session.id) !== session || session.running?.signal.aborted) throw new Error('프로젝트 대화가 닫혔습니다.')
      session.managedSecrets ??= new Set()
      session.managedSecrets.add(projectMcpToken(session.projectMcp))
      if (workspace.profileId && workspace.ssh) {
        const tunnel = await forwardProjectMcp(workspace.profileId, session.projectMcp.url, () => {
          if (sessions.get(session.id) !== session) return
          session.projectConnectionLost = true
          releaseSessionProjectMcp(session)
          session.running?.abort()
          session.remoteProcess?.kill()
          session.codexProcess?.kill()
          emit(session, { type: 'error', sessionId: session.id, message: '프로젝트 자료 연결이 끊겨 원격 요청을 중지했습니다. 연결을 확인한 뒤 다시 보내 주세요.', recoverable: true })
          emit(session, { type: 'status', sessionId: session.id, status: 'error' })
        }, workspace.ssh)
        if (sessions.get(session.id) !== session || session.running?.signal.aborted || !session.projectMcp) {
          tunnel.close()
          throw new Error('프로젝트 대화가 닫혔습니다.')
        }
        session.projectTunnel = tunnel
        session.projectMcp = { ...session.projectMcp, url: tunnel.url }
      }
      if (session.codexProcess) await stopCodexProcess(session)
      session.codexMcpMode = undefined
    }
    session.projectConnectionLost = false
    return context
  } catch (error) {
    releaseSessionProjectMcp(session)
    throw error
  }
}

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'ListMcpResources',
  'ReadMcpResource'
])
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const PERMISSION_TIMEOUT_MS = 5 * 60_000
const USER_DIALOG_TIMEOUT_MS = 30 * 60_000
const MCP_STATUS_TIMEOUT_MS = 20_000
const GIT_WORKTREE_TIMEOUT_MS = 60_000
const CLAUDE_USAGE_PROBE_COOLDOWN_MS = 60_000
const CLAUDE_USAGE_SUMMARY_CONTEXT_TOKEN_INTERVAL = 20_000
const REMOTE_CONTEXT_USAGE_TIMEOUT_MS = 3_000
const MIN_TEXT_OVERLAP = 4
const sshBin =
  process.platform === 'win32'
    ? resolveWindowsOpenSsh() || 'ssh.exe'
    : 'ssh'
const CLAUDE_AGENT_SDK_BINARY_BY_PLATFORM: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'claude',
  linux: 'claude',
  win32: 'claude.exe'
}
const CLAUDE_AUTH_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS'
])

interface SshArgsOptions {
  usage?: SshUsage
  batchMode?: boolean
  tty?: boolean
  controlMaster?: boolean
  connectTimeout?: number
}

function durableProcess(proc: AgentProcess | undefined): proc is RemoteAgentTransport {
  return Boolean(proc && 'detach' in proc && 'ready' in proc)
}

function remoteOptions(session: AgentSession): RemoteAgentOptions {
  if (!session.ssh) throw new Error('원격 연결 정보가 없습니다.')
  return {
    sshBin, sshArgs: sshArgs(session.ssh, { usage: 'interactive' }), env: cleanEnv(),
    identity: { id: session.id, provider: session.provider, resumeSessionId: session.resumeSessionId, freshSession: session.freshSession }
  }
}

function watchRemoteConnection(session: AgentSession, proc: RemoteAgentTransport): void {
  proc.on('connection', (connected: boolean) => {
    if (session.detached) return
    emitProcessEvent(session, 'remote-connection', connected ? '원격 연결됨' : '원격 재연결 중',
      connected ? '원격 컴퓨터에 연결했습니다.' : '연결이 끊겼습니다. 전송된 작업은 원격에서 계속되며 연결되면 진행 상황을 불러옵니다.',
      connected ? 'completed' : 'running')
  })
}

// A sleeping/disconnected laptop must never time out an approval on the host.
function responseTimer(session: AgentSession, callback: () => void, timeout: number): NodeJS.Timeout | undefined {
  return session.source === 'ssh' ? undefined : setTimeout(callback, timeout)
}

function managedFingerprint(connection: ManagedMcpConnection): string {
  return createHash('sha256').update(connection.token).digest('hex')
}

function restoreRemoteSession(session: AgentSession, retryDelay = 3000): void {
  const retrying = session.remoteRestoring
  // A fired retry must not trigger another restore on the next wake from sleep.
  session.remoteRestoreTimer = undefined
  session.remoteRestoring = true
  const finishInspection = (): void => {
    session.remoteRestoring = false
    if (retrying) emitProcessEvent(session, 'remote-connection', '원격 작업 확인 완료', undefined, 'completed')
  }
  void (async () => {
    try {
      const info = await probeRemoteAgentRun(remoteOptions(session))
      if (sessions.get(session.id) !== session || session.detached) return
      if (!info) {
        finishInspection()
        refreshAgentAuthStatus(session)
        prefetchClaudeSlashCommands(session)
        if (session.provider === 'antigravity') startNextQueuedMessage(session)
        return
      }
      const meta = info.metadata
      session.claudeFreshConversation = false
      if (session.workspaceContext?.kind === 'project') {
        if (meta.projectId !== session.workspaceContext.projectId || meta.clientRequired !== true) {
          throw new Error('저장된 원격 작업이 현재 프로젝트와 다릅니다. 프로젝트에서 새 대화를 열어 주세요.')
        }
        // Project tools belong to the open app. Never reattach a process with an expired tunnel/token.
        if (info.running) throw new Error('이 프로젝트의 이전 원격 요청이 실행 중입니다. 종료를 확인한 뒤 대화를 준비합니다.')
        // A completed project conversation can resume after its selected working folder changes.
        // The next turn validates the current project workspace before launching a fresh process.
        session.resumeSessionId = info.sessionId ?? session.resumeSessionId
        if (session.provider === 'codex') session.codexThreadId = session.resumeSessionId
        finishInspection()
        refreshAgentAuthStatus(session)
        prefetchClaudeSlashCommands(session)
        return
      }
      if (typeof meta.cwd === 'string' && meta.cwd && !sameCwd(meta.cwd, session.cwd)) {
        // 작업폴더가 바뀐 뒤 다시 연 대화: 저장된 실행은 원래 폴더 기준으로 복원하고,
        // 다음 턴 전에 대화 기록을 새 작업폴더로 옮긴다(applyPendingCwd).
        session.pendingCwd = session.cwd
        session.cwd = meta.cwd
      }
      if (meta.managedFingerprint) {
        const connection = await getAgentMcpConnection()
        if (!connection || managedFingerprint(connection) !== meta.managedFingerprint) {
          throw new Error('이 원격 작업을 시작한 JuriSupport 계정으로 연결해 주세요.')
        }
        session.managedMcp = connection
        session.managedSecrets = new Set([connection.token])
        session.managedMcpReady = true
      }
      if (sessions.get(session.id) !== session || session.detached) return
      session.remoteRunMetadata = meta
      session.resumeSessionId = info.sessionId ?? session.resumeSessionId
      const mode = meta.permissionMode
      if (mode === 'ask' || mode === 'plan' || mode === 'acceptEdits' || mode === 'bypassPermissions' || mode === 'dontAsk') session.permissionMode = mode
      session.model = stringValue(meta.model)
      session.reasoningEffort = stringValue(meta.reasoningEffort)
      session.turnAssistantMessageId = stringValue(meta.assistantMessageId) ?? randomUUID()
      session.activeAssistantMessageId = session.turnAssistantMessageId
      session.lastUserText = stringValue(meta.userText)
      session.firstUserText ??= session.lastUserText
      const running = new AbortController()
      session.running = running
      session.remoteReplay = true
      session.remoteHistoricalRestore = !info.running
      finishInspection()
      // Hydration includes this turn already; restore its saved baseline before replay.
      await session.usageHydration
      if (sessions.get(session.id) !== session || session.detached) return
      session.tokenUsage = (asRecord(meta.tokenUsage) as unknown as AgentTokenUsage) ?? emptyTokenUsage()
      session.claudeTurnUsageBase = { ...session.tokenUsage }
      session.claudeTurnUsageMessageIds = new Set()
      emit(session, { type: 'session:restored', sessionId: session.id, startedAt: info.startedAt })
      emit(session, { type: 'message:user', sessionId: session.id, timestamp: info.startedAt,
        messageId: stringValue(meta.messageId) ?? `remote-${info.runId}`, text: session.lastUserText ?? '원격 작업', attachments: [] })
      if (session.provider !== 'antigravity') emitAuthStatus(session, 'authenticated')
      emitCurrentSessionStatus(session)
      // A detached worker from an older app still has its browser MCP configured.
      if (meta.browserFingerprint && info.running) {
        running.abort()
        emit(session, { type: 'error', sessionId: session.id, message: '브라우저 기능이 제거되어 이전 브라우저 연결을 사용하던 원격 작업을 중지했습니다. 결과를 확인한 뒤 지시를 다시 보내 주세요.', recoverable: true })
        emit(session, { type: 'status', sessionId: session.id, status: 'error' })
      }
      const work = session.provider === 'antigravity'
        ? runAntigravityMessage(session, '', running, session.model, info)
        : session.provider === 'claude' ? runRemoteAgentMessage(session, '', running, info) : restoreRemoteCodexMessage(session, running, info)
      let failed = false
      void work.catch((error) => {
        failed = true
        if (!session.detached && !running.signal.aborted) {
          emit(session, { type: 'error', sessionId: session.id, message: String(error), recoverable: true })
          emit(session, { type: 'status', sessionId: session.id, status: 'error' })
        }
      }).finally(() => {
        if (session.running === running) session.running = undefined
        session.remoteReplay = false
        session.remoteRunMetadata = undefined
        if (!session.detached) {
          finishClaudeTasks(session, running.signal.aborted)
          if (!failed && session.lastStatus !== 'error') emitCurrentSessionStatus(session)
          session.remoteHistoricalRestore = false
          startNextQueuedMessage(session)
        } else {
          session.remoteHistoricalRestore = false
        }
      })
    } catch (error) {
      if (sessions.get(session.id) !== session || session.detached) return
      // Do not start a duplicate turn while the remote host cannot be inspected.
      emitProcessEvent(session, 'remote-connection', '원격 작업 확인 중', String(error), 'running')
      session.remoteRestoreTimer = setTimeout(() => restoreRemoteSession(session, Math.min(retryDelay * 2, 30_000)), retryDelay)
      session.remoteRestoreTimer.unref()
    }
  })()
}

function sdkPermissionMode(mode: AgentPermissionMode): PermissionMode {
  if (mode === 'ask') return 'default'
  if (mode === 'acceptEdits') return 'acceptEdits'
  return mode
}

function claudeEffort(value: string | undefined): EffortLevel | undefined {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max'
    ? value
    : undefined
}

function claudeModel(session: AgentSession): string | undefined {
  return session.model?.trim() || (session.resumeSessionId ? undefined : 'default')
}

function cliPermissionMode(mode: AgentPermissionMode): string {
  if (mode === 'ask') return 'default'
  if (mode === 'acceptEdits') return 'acceptEdits'
  return mode
}

function resolveAgentProvider(provider: AgentProvider | undefined, _source: AgentSource): AgentProvider {
  return provider === 'codex' || provider === 'antigravity' ? provider : 'claude'
}

function shq(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

const CASE_HOME_CWD_ERROR = '사건 작업폴더가 홈 폴더로 되어 있어 실행하지 않았습니다. 사건 화면에서 작업폴더를 지정한 뒤 다시 보내 주세요.'

function sameCwd(a: string, b: string): boolean {
  const trim = (value: string): string => value.length > 1 ? value.replace(/[\\/]+$/, '') : value
  return trim(a) === trim(b)
}

// 사건 대화는 원격 홈 폴더에서 실행하지 않는다 — cd 뒤 실제 경로를 홈과 비교한다.
function remoteCaseHomeGuard(session: AgentSession): string {
  if (session.workspaceContext?.kind !== 'case') return ''
  return `[ "$(pwd -P)" != "$(cd "$HOME" && pwd -P)" ] || { echo ${shq(CASE_HOME_CWD_ERROR)} >&2; exit 64; }`
}

async function assertCaseCwdNotHome(session: AgentSession): Promise<void> {
  if (session.workspaceContext?.kind !== 'case') return
  if (session.source === 'ssh') {
    if (isHomeLikeFolder(session.cwd)) throw new Error(CASE_HOME_CWD_ERROR)
    return
  }
  const [cwd, home] = await Promise.all([realpath(session.cwd).catch(() => session.cwd), realpath(homedir()).catch(() => homedir())])
  if (isHomeLikeFolder(cwd, home)) throw new Error(CASE_HOME_CWD_ERROR)
}

// 작업폴더 변경을 다음 턴 전에 적용한다. Claude 대화는 기록(jsonl)을 새 cwd의 projects 폴더로
// 옮긴 뒤에만 cwd를 바꾼다 — 옮기지 못하면 옛 cwd로 이어 실행하지 않고 오류로 알린다.
async function applyPendingCwd(session: AgentSession): Promise<void> {
  const next = session.pendingCwd
  if (!next) return
  if (sameCwd(next, session.cwd)) {
    session.pendingCwd = undefined
    return
  }
  if (session.source !== 'ssh' && !(await stat(next).catch(() => null))?.isDirectory()) {
    throw new Error(`새 작업폴더(${next})를 이 컴퓨터에서 찾을 수 없습니다. 다른 컴퓨터의 폴더라면 그 컴퓨터에서 새 대화를 열어 주세요.`)
  }
  if (session.provider === 'claude' && session.resumeSessionId) {
    const moved = await moveClaudeTranscript({
      sessionId: session.resumeSessionId,
      cwd: next,
      ssh: session.source === 'ssh' ? session.ssh : undefined
    })
    // 아직 기록이 저장되지 않은 새 대화는 옮길 것이 없다.
    const nothingYet = !moved.ok && moved.code === 'notfound' && session.claudeFreshConversation
    if (!moved.ok && !nothingYet) throw new Error(`이 대화를 새 작업폴더(${next})로 옮기지 못했습니다. ${moved.error}`)
  }
  if (session.pendingCwd !== next) return
  if (session.provider === 'codex' && session.codexProcess) {
    await stopCodexProcess(session)
    session.codexThreadReady = false
    session.codexMcpMode = undefined
  }
  session.cwd = next
  session.pendingCwd = undefined
  session.remoteRunMetadata = undefined
  session.slashCommands = undefined
  if (session.workspaceContext) session.workspaceContext = { ...session.workspaceContext, cwd: next }
  emit(session, { type: 'session:init', sessionId: session.id, title: session.title, cwd: session.cwd, provider: session.provider, source: session.source })
}

function resolveWindowsOpenSsh(): string | undefined {
  const winDir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const candidate = join(winDir, 'System32', 'OpenSSH', 'ssh.exe')
  return existsSync(candidate) ? candidate : undefined
}

export interface LocalCodexSpawnSpec {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

export interface LocalCodexSpawnOptions {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  exists?: (candidate: string) => boolean
  executionArgs?: string[]
}

const WINDOWS_CODEX_CANDIDATES = ['codex.exe', 'codex.com', 'codex.cmd', 'codex.bat'] as const

function caseInsensitiveEnvValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value) return value
  }
  return undefined
}

function quoteWindowsCmdArg(value: string): string {
  if (!value) return '""'
  if (!/[\s"&<>|^(),;=]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

export function resolveWindowsCodexExecutable(
  env: Record<string, string | undefined> = process.env,
  exists: (candidate: string) => boolean = existsSync
): string | undefined {
  const pathValues: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && value) pathValues.push(value)
  }
  const appData = caseInsensitiveEnvValue(env, 'APPDATA')
  const userProfile = caseInsensitiveEnvValue(env, 'USERPROFILE')
  const npmDir = appData
    ? win32.join(appData, 'npm')
    : userProfile
      ? win32.join(userProfile, 'AppData', 'Roaming', 'npm')
      : undefined
  const rawDirs = [
    ...pathValues.flatMap((value) => value.split(';')).map((entry) => entry.trim().replace(/^"(.*)"$/, '$1')),
    ...(npmDir ? [npmDir] : [])
  ].filter(Boolean)

  const seen = new Set<string>()
  for (const dir of rawDirs) {
    const normalized = dir.toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    for (const name of WINDOWS_CODEX_CANDIDATES) {
      const candidate = win32.join(dir, name)
      if (exists(candidate)) return candidate
    }
  }
  return undefined
}

export function localCodexSpawnSpec(
  args: string[],
  options: LocalCodexSpawnOptions = {}
): LocalCodexSpawnSpec {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    if (options.executionArgs?.length) {
      return { command: 'python3', args: [...options.executionArgs, 'codex', ...args] }
    }
    return { command: 'codex', args }
  }

  const env = options.env ?? process.env
  const resolved = resolveWindowsCodexExecutable(env, options.exists)
  if (resolved && !/\.(cmd|bat)$/i.test(resolved)) {
    return { command: resolved, args }
  }

  const comSpec = caseInsensitiveEnvValue(env, 'ComSpec') || 'cmd.exe'
  const executable = resolved ? quoteWindowsCmdArg(resolved) : 'codex'
  const commandLine = [executable, ...args.map(quoteWindowsCmdArg)].join(' ')
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true
  }
}

export function localCodexLoginSpawnSpec(
  options: Omit<LocalCodexSpawnOptions, 'executionArgs'> = {}
): LocalCodexSpawnSpec {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return {
      command: '/bin/sh',
      args: ['-lc', 'codex logout >/dev/null 2>&1 || true; exec codex login --device-auth']
    }
  }

  const env = options.env ?? process.env
  const resolved = resolveWindowsCodexExecutable(env, options.exists)
  const comSpec = caseInsensitiveEnvValue(env, 'ComSpec') || 'cmd.exe'
  const executable = resolved ? quoteWindowsCmdArg(resolved) : 'codex'
  const commandLine = `call ${executable} logout >NUL 2>&1 & call ${executable} login --device-auth`
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true
  }
}

export function isCodexCliNotFound(
  code: number | null,
  output: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return (
    code === 127 ||
    (platform === 'win32' && code === 9009) ||
    /codex command not found|ENOENT|is not recognized as an internal or external command/i.test(output)
  )
}

function sshErrorMessage(error: Error): string {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT' && /ssh/i.test(error.message)) {
    return '로컬 Windows OpenSSH Client(ssh.exe)를 찾을 수 없습니다. Windows 설정 > 시스템 > 선택적 기능에서 OpenSSH Client를 설치한 뒤 앱을 다시 시작하세요.'
  }
  return error.message
}

function sshArgs(ssh: AgentSshConn, opts: SshArgsOptions = {}): string[] {
  return buildAgentSshArgs(ssh, {
    ...opts,
    usage: opts.usage ?? (opts.tty || opts.batchMode === false ? 'interactive' : 'oneshot'),
    connectTimeout: opts.connectTimeout ?? 20
  })
}

function shellArgFlag(flag: string, value: string | undefined): string {
  return value ? ` ${flag} ${shq(value)}` : ''
}

function shellListFlag(flag: string, values: string[] | undefined): string {
  return values && values.length ? ` ${flag} ${shq(values.join(','))}` : ''
}

function unsetClaudeAuthEnvCommand(): string {
  return `unset ${Array.from(CLAUDE_AUTH_ENV_KEYS).join(' ')}`
}

export function packagedClaudeAgentSdkExecutable(): string | undefined {
  const binaryName = CLAUDE_AGENT_SDK_BINARY_BY_PLATFORM[process.platform]
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (!binaryName || !resourcesPath) return undefined

  const packageName = `claude-agent-sdk-${process.platform}-${process.arch}`
  const candidate = join(
    resourcesPath,
    'app.asar.unpacked',
    'node_modules',
    '@anthropic-ai',
    packageName,
    binaryName
  )
  return existsSync(candidate) ? candidate : undefined
}

function localClaudeAuthExecutable(): string {
  const packaged = packagedClaudeAgentSdkExecutable()
  if (packaged) return packaged
  const binaryName = CLAUDE_AGENT_SDK_BINARY_BY_PLATFORM[process.platform] ?? 'claude'
  try {
    const sdkRequire = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'))
    return join(dirname(sdkRequire.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), binaryName)
  } catch {
    return binaryName
  }
}

// Preserve the remote login shell's PATH precedence (e.g. ~/.local/bin standalone CLIs)
// while still appending standard user/Homebrew fallback locations if missing.
const REMOTE_FALLBACK_PATH = 'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin"'

function remoteClaudeCommand(session: AgentSession): string {
  const mode = cliPermissionMode(session.permissionMode)
  const flags = [
    '--verbose --output-format stream-json --input-format stream-json',
    '--include-partial-messages --include-hook-events',
    '--permission-prompt-tool stdio',
    session.managedMcp ? '--strict-mcp-config' : '',
    `--permission-mode ${shq(mode)}`,
    session.permissionMode === 'bypassPermissions' ? '--allow-dangerously-skip-permissions' : '',
    shellArgFlag('--resume', session.resumeSessionId).trim(),
    shellArgFlag('--model', claudeModel(session)).trim(),
    shellArgFlag('--effort', claudeEffort(session.reasoningEffort)).trim(),
    shellListFlag('--tools', session.tools).trim(),
    shellListFlag('--allowedTools', session.allowedTools).trim(),
    shellListFlag('--disallowedTools', [...(session.disallowedTools ?? []), ...(session.managedMcp ? managedDisallowedTools(session.managedMcp, session.permissionMode) : []), ...(session.projectMcp ? projectDisallowedTools(session.permissionMode) : [])]).trim()
  ]
    .filter(Boolean)
    .join(' ')
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    'export CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true',
    `cd ${shq(session.cwd)} || exit`,
    remoteCaseHomeGuard(session),
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    'command -v python3 >/dev/null 2>&1 || { echo "동시 실행 보호를 위해 서버에 Python 3가 필요합니다." >&2; exit 127; }',
    `exec ${agentExecutionCommand(session)} "$claude_bin" ${flags}`
  ].filter(Boolean).join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteClaudeSlashProbeCommand(session: AgentSession): string {
  const flags = [
    '--verbose --output-format stream-json --input-format stream-json',
    '--permission-mode dontAsk',
    shellArgFlag('--model', claudeModel(session)).trim(),
    shellArgFlag('--effort', claudeEffort(session.reasoningEffort)).trim()
  ].filter(Boolean).join(' ')
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    `cd ${shq(session.cwd)} || exit`,
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    `exec "$claude_bin" ${flags}`
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteClaudeUsageCommand(args: string[]): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    'cd "${TMPDIR:-/tmp}" || exit',
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    `exec "$claude_bin" ${args.map(shq).join(' ')}`
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteCodexCommand(session: AgentSession, protectExecution = false, direct = false): string {
  const executable = protectExecution ? `${agentExecutionCommand(session)} "$codex_bin"` : '"$codex_bin"'
  const tokenEnvs = [...(session.projectMcp ? [PROJECT_MCP_ENV] : []), ...(session.managedMcp ? [MANAGED_MCP_ENV] : [])]
  const launch = tokenEnvs.length
    ? `set +x; ${tokenEnvs.map(name => `IFS= read -r ${name} || exit 1; export ${name}`).join('; ')}; exec ${executable} app-server`
    : session.ssh?.remoteControl && !protectExecution && !direct
    ? 'if "$codex_bin" app-server daemon bootstrap --remote-control </dev/null >/dev/null 2>&1; then exec "$codex_bin" app-server proxy; fi; exec "$codex_bin" app-server'
    : `exec ${executable} app-server`
  const inner = [
    REMOTE_FALLBACK_PATH,
    `cd ${shq(session.cwd)} || exit`,
    remoteCaseHomeGuard(session),
    'codex_bin=$(command -v codex 2>/dev/null || true)',
    'if [ -z "$codex_bin" ]; then echo "codex command not found on remote PATH" >&2; exit 127; fi',
    ...(protectExecution ? ['command -v python3 >/dev/null 2>&1 || { echo "동시 실행 보호를 위해 서버에 Python 3가 필요합니다." >&2; exit 127; }'] : []),
    launch
  ].filter(Boolean).join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteCodexAuthCommand(): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    'codex_bin=$(command -v codex 2>/dev/null || true)',
    'if [ -z "$codex_bin" ]; then echo "codex command not found on remote PATH" >&2; exit 127; fi',
    '"$codex_bin" logout >/dev/null 2>&1 || true',
    'exec "$codex_bin" login --device-auth'
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteCodexAuthStatusCommand(): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    'codex_bin=$(command -v codex 2>/dev/null || true)',
    'if [ -z "$codex_bin" ]; then echo "codex command not found on remote PATH" >&2; exit 127; fi',
    'exec "$codex_bin" login status'
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteClaudeAuthCommand(): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    '"$claude_bin" auth logout >/dev/null 2>&1 || true',
    'printf "__LT_CLAUDE_AUTH_PID__=%s\\n" "$$"',
    'exec "$claude_bin" auth login --claudeai'
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

function remoteClaudeAuthPortCommand(pid: number): string {
  return [
    `pid=${pid}`,
    'if command -v lsof >/dev/null 2>&1; then',
    `  lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n.*:\\([0-9][0-9]*\\)$/\\1/p' | head -n 1`,
    'elif command -v ss >/dev/null 2>&1; then',
    `  ss -ltnpH 2>/dev/null | awk -v pid="$pid" 'index($0, "pid=" pid ",") { count = split($4, parts, ":"); print parts[count]; exit }'`,
    'fi'
  ].join('\n')
}

function remoteClaudeAuthStatusCommand(): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    'exec "$claude_bin" auth status'
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

export function cleanEnv(
  platform: NodeJS.Platform = process.platform,
  sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (key === 'CLAUDECODE') continue
    if (key.startsWith('CLAUDE_CODE_')) continue
    if (CLAUDE_AUTH_ENV_KEYS.has(key)) continue
    if (key === 'ENABLE_IDE_INTEGRATION') continue
    if (key === PROJECT_MCP_ENV || key === 'LEGAL_TERMINAL_BROWSER_TOKEN') continue
    env[key] = value
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `legal-terminal/${sourceEnv.npm_package_version ?? 'dev'}`
  if (platform !== 'win32') {
    const localBin = sourceEnv.HOME ? `${sourceEnv.HOME.replace(/\/+$/, '')}/.local/bin` : undefined
    const existing = (env.PATH ?? '').split(':').filter(Boolean)
    const firstSystemIndex = existing.findIndex((dir) => ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].includes(dir))
    const userPrefix = firstSystemIndex === -1 ? existing : existing.slice(0, firstSystemIndex)
    const rest = firstSystemIndex === -1 ? [] : existing.slice(firstSystemIndex)
    env.PATH = Array.from(
      new Set([
        ...userPrefix,
        ...(localBin ? [localBin] : []),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/opt/local/bin',
        ...rest
      ])
    ).join(':')
  }
  return env
}

function stripAnsi(value: string): string {
  return value
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

function cleanProcessText(value: string): string {
  return stripAnsi(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function extractUrls(value: string): string[] {
  const matches = value.match(/https?:\/\/[^\s<>"'`]+/g) ?? []
  return [...new Set(matches.map((url) => url.replace(/[),.;\]]+$/g, '')))]
}

function completeAuthOutputLines({ buffer = '', chunk = '' } = {}) {
  const combined = buffer + chunk
  const lineBreak = combined.lastIndexOf('\n')
  return lineBreak < 0
    ? ['', combined]
    : [combined.slice(0, lineBreak + 1), combined.slice(lineBreak + 1)]
}

function isCompleteClaudeAuthUrl(value = '') {
  // Claude Code also prints an opaque sign-in link without named OAuth parameters.
  if (/^https:\/\/claude\.ai\/oauth\/authorize\?z-[A-Za-z0-9_-]{43}$/.test(value)) return true
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    if (!['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'].includes(url.hostname)) return false
    if (!/^\/(?:cai\/)?oauth\/authorize\/?$/.test(url.pathname)) return false
    return ['client_id', 'response_type', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state']
      .every((key) => Boolean(url.searchParams.get(key)))
  } catch {
    return false
  }
}

function extractAuthCodes(value: string): string[] {
  const codes: string[] = []
  for (const match of value.matchAll(/(?:code|코드)[^\n:：]*[:：]\s*([A-Z0-9][A-Z0-9-]{5,})/gi)) {
    codes.push(match[1])
  }
  for (const match of value.matchAll(/\b([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,3})\b/g)) {
    codes.push(match[1])
  }
  return [...new Set(codes)]
}

function launchClaudeAuthPage(session: AgentSession, urls: string[]): void {
  const proc = session.authProcess
  if (!proc || !urls.length) return
  // Launch once from the process that owns the login, independent of panel listeners.
  void shell.openExternal(urls[0], { activate: true }).catch(() => {
    if (session.authProcess === proc) {
      emit(session, { type: 'auth:output', sessionId: session.id, text: '', browserOpenFailed: true })
    }
  })
  emit(session, { type: 'auth:output', sessionId: session.id, text: '', urls })
}

function stopClaudeAuthCallbackForward(session: AgentSession): void {
  const forward = session.authCallbackForward
  session.authCallbackForward = undefined
  session.authCallbackPreparing = false
  if (!forward || !session.ssh || process.platform === 'win32') return
  execFile(
    sshBin,
    [
      '-S',
      getControlPathForProfile(session.ssh),
      '-O',
      'cancel',
      '-L',
      forward,
      `${session.ssh.user}@${session.ssh.host}`
    ],
    { windowsHide: true, timeout: 3_000, env: cleanEnv() },
    () => {}
  )
}

function openClaudeAuthUrls(session: AgentSession, urls: string[]): void {
  // Claude also prints a manual code link. It never calls back to the SSH host.
  const redirect = new URL(urls[0]).searchParams.get('redirect_uri') ?? ''
  if (
    session.provider !== 'claude' ||
    session.source !== 'ssh' ||
    !session.ssh ||
    !session.authRemotePid ||
    !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\//i.test(redirect) ||
    process.platform === 'win32'
  ) {
    launchClaudeAuthPage(session, urls)
    return
  }
  if (session.authCallbackPreparing) return
  session.authCallbackPreparing = true
  const authProcess = session.authProcess
  execFile(
    sshBin,
    // Only this probe and its subsequent -O forward/cancel commands share a socket.
    [...sshArgs(session.ssh, { controlMaster: true }), remoteClaudeAuthPortCommand(session.authRemotePid)],
    { windowsHide: true, timeout: 5_000, env: cleanEnv(), encoding: 'utf8' },
    (portError, stdout) => {
      if (!authProcess || session.authProcess !== authProcess) {
        session.authCallbackPreparing = false
        return
      }
      const port = Number(String(stdout).trim())
      if (portError || !Number.isInteger(port) || port < 1 || port > 65_535) {
        session.authCallbackPreparing = false
        launchClaudeAuthPage(session, urls)
        return
      }
      const forward = `${port}:127.0.0.1:${port}`
      execFile(
        sshBin,
        [
          '-S',
          getControlPathForProfile(session.ssh!),
          '-O',
          'forward',
          '-L',
          forward,
          `${session.ssh!.user}@${session.ssh!.host}`
        ],
        { windowsHide: true, timeout: 5_000, env: cleanEnv() },
        (forwardError) => {
          session.authCallbackPreparing = false
          if (!forwardError) session.authCallbackForward = forward
          if (session.authProcess !== authProcess) {
            stopClaudeAuthCallbackForward(session)
            return
          }
          launchClaudeAuthPage(session, urls)
        }
      )
    }
  )
}

function remoteClaudeAuthOutput(session: AgentSession, text: string): string {
  if (session.authRemotePid || session.provider !== 'claude' || session.source !== 'ssh') return text
  const combined = `${session.authStdoutBuffer ?? ''}${text}`
  const match = combined.match(/(^|\n)__LT_CLAUDE_AUTH_PID__=(\d+)\n/)
  if (!match || match.index === undefined) {
    session.authStdoutBuffer = combined
    return ''
  }
  session.authStdoutBuffer = undefined
  session.authRemotePid = Number(match[2])
  const markerStart = match.index + match[1].length
  return combined.slice(0, markerStart) + combined.slice(match.index + match[0].length)
}

function emitAuthOutput(session: AgentSession, chunk: Buffer | string, stream: 'stdout' | 'stderr'): void {
  const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
  let text = cleanProcessText(raw)
  let urls: string[]
  if (session.provider === 'claude') {
    const buffers = session.authUrlBuffers ?? { stdout: '', stderr: '' }
    session.authUrlBuffers = buffers
    // A terminal hyperlink can span several reads. Keep its actual target even
    // if the visible label is shortened or the prompt has no final newline.
    const combined = buffers[stream] + raw
    const [completeText, remainder] = completeAuthOutputLines({ chunk: combined.replace(/[\r\t ]/g, '\n') })
    const link = combined.match(/\x1b\]8;[^;\x1b\x07\n]*;([^\x1b\x07\n]+)(?:\x07|\x1b\\)/)?.[1]
    const candidates = extractUrls(cleanProcessText(completeText))
    if (link) candidates.unshift(link)
    urls = session.authUrlFound ? [] : candidates.filter(isCompleteClaudeAuthUrl).slice(0, 1)
    if (urls.length) session.authUrlFound = true
    buffers[stream] = session.authUrlFound ? '' : remainder.slice(-16384)
    if (stream === 'stdout') text = remoteClaudeAuthOutput(session, text)
  } else {
    urls = extractUrls(text)
  }
  const codes = session.provider === 'claude' ? [] : extractAuthCodes(text)
  if (text.trim()) {
    emit(session, {
      type: 'auth:output',
      sessionId: session.id,
      text,
      urls: urls.length && session.provider !== 'claude' ? urls : undefined,
      codes: codes.length ? codes : undefined
    })
  }
  if (urls.length && session.provider === 'claude') openClaudeAuthUrls(session, urls)
}

function emitAuthStatus(session: AgentSession, state: AgentAuthStatus, message?: string): void {
  session.authStatus = state
  emit(session, { type: 'auth:status', sessionId: session.id, state, message })
  if (session.provider === 'claude' && state === 'authenticated') refreshClaudeUsageSummary(session)
  if ((state === 'authenticated' || state === 'error') && session.queue.length > 0) {
    queueMicrotask(() => {
      if (session.authStatus === 'authenticated' || session.authStatus === 'error') startNextQueuedMessage(session)
    })
  }
  if (state !== 'checking') session.pendingModelList?.resume()
}

function isAuthFailureOutput(value: string): boolean {
  return /failed to authenticate|authentication_failed|oauth session expired|not\s+(logged|signed)\s+in|login\s+required|not authenticated|unauthorized|refresh[_\s-]*token|sign in again|log out and sign in again|invalid authentication credentials|api error:\s*401|인증.*필요/i.test(
    value
  )
}

function loggedInFromAuthStatusOutput(output: string): boolean | undefined {
  const trimmed = output.trim()
  if (!trimmed) return undefined
  const jsonStart = trimmed.indexOf('{')
  const jsonEnd = trimmed.lastIndexOf('}')
  const jsonText = jsonStart >= 0 && jsonEnd > jsonStart ? trimmed.slice(jsonStart, jsonEnd + 1) : trimmed
  try {
    const parsed = JSON.parse(jsonText) as unknown
    const record = asRecord(parsed)
    if (typeof record?.loggedIn === 'boolean') return record.loggedIn
  } catch {
    /* Older Claude builds may print plain text. */
  }
  if (/"loggedIn"\s*:\s*true/i.test(trimmed)) return true
  if (/"loggedIn"\s*:\s*false/i.test(trimmed)) return false
  if (isAuthFailureOutput(trimmed)) return false
  if (/(logged|signed)\s+in|authenticated|claude\.ai/i.test(trimmed)) return true
  return undefined
}

function refreshAgentAuthStatus(session: AgentSession): void {
  if (session.provider === 'codex') {
    if (session.authProcess || session.running) return
    emitAuthStatus(session, 'checking')
    let proc: ChildProcessWithoutNullStreams
    try {
      const env = cleanEnv()
      const localSpec = session.source === 'ssh' && session.ssh ? undefined : localCodexSpawnSpec(['login', 'status'], { env })
      proc =
        session.source === 'ssh' && session.ssh
          ? spawn(sshBin, [...sshArgs(session.ssh), remoteCodexAuthStatusCommand()], {
              windowsHide: true,
              env
            })
          : spawn(localSpec!.command, localSpec!.args, {
              cwd: session.cwd,
              windowsHide: true,
              ...(localSpec!.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
              env
            })
    } catch (error) {
      emitAuthStatus(session, 'error', error instanceof Error ? sshErrorMessage(error) : String(error))
      return
    }
    proc.stdin?.end?.()
    let output = ''
    const append = (chunk: Buffer): void => {
      output += cleanProcessText(chunk.toString('utf8'))
    }
    proc.stdout.on('data', append)
    proc.stderr.on('data', append)
    let settled = false
    const timer =
      typeof setTimeout === 'function'
        ? setTimeout(() => {
            if (settled) return
            settled = true
            proc.kill?.()
            emitAuthStatus(session, 'error', 'Codex 로그인 상태 확인 시간이 초과되었습니다.')
          }, 20_000)
        : undefined
    proc.on('error', (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      emitAuthStatus(
        session,
        (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'error',
        sshErrorMessage(error)
      )
    })
    proc.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      const loggedIn = loggedInFromAuthStatusOutput(output)
      if (loggedIn === true) {
        emitAuthStatus(session, 'authenticated')
        return
      }
      if (isCodexCliNotFound(code, output)) {
        emitAuthStatus(session, 'unavailable', 'Codex CLI를 찾을 수 없습니다.')
        return
      }
      if (loggedIn === false || code !== 0) {
        emitAuthStatus(session, 'unauthenticated', output.trim() || undefined)
        return
      }
      emitAuthStatus(session, 'error', 'Codex 로그인 상태를 확인할 수 없습니다.')
    })
    return
  }
  if (session.provider !== 'claude') return
  if (session.authProcess || session.running) return
  emitAuthStatus(session, 'checking')
  let proc: ChildProcessWithoutNullStreams
  try {
    proc = session.source === 'ssh' && session.ssh
      ? spawn(sshBin, [...sshArgs(session.ssh), remoteClaudeAuthStatusCommand()], {
          windowsHide: true,
          env: cleanEnv()
        })
      : spawn(localClaudeAuthExecutable(), ['auth', 'status'], {
          cwd: session.cwd,
          windowsHide: true,
          env: cleanEnv()
        })
  } catch (error) {
    emitAuthStatus(session, 'error', error instanceof Error ? sshErrorMessage(error) : String(error))
    return
  }

  proc.stdin?.end?.()
  let output = ''
  const append = (chunk: Buffer): void => {
    output = (output + cleanProcessText(chunk.toString('utf8'))).slice(-6000)
  }
  proc.stdout.on('data', append)
  proc.stderr.on('data', append)
  let settled = false
  const timer =
    typeof setTimeout === 'function'
      ? setTimeout(() => {
          if (settled) return
          settled = true
          proc.kill?.()
          emitAuthStatus(session, 'error', 'Claude 로그인 상태 확인 시간이 초과되었습니다.')
        }, 20_000)
      : undefined
  proc.on('error', (error) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    emitAuthStatus(
      session,
      (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'error',
      sshErrorMessage(error)
    )
  })
  proc.on('close', (code) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    const loggedIn = loggedInFromAuthStatusOutput(output)
    if (loggedIn === true) {
      emitAuthStatus(session, 'authenticated')
      return
    }
    if (code === 127 || /claude command not found/i.test(output)) {
      emitAuthStatus(session, 'unavailable', `${session.source === 'ssh' ? '원격에서' : '이 PC에서'} Claude Code CLI를 찾을 수 없습니다.`)
      return
    }
    if (loggedIn === false || code !== 0) {
      emitAuthStatus(session, 'unauthenticated')
      return
    }
    emitAuthStatus(session, 'error', 'Claude 로그인 상태를 확인할 수 없습니다.')
  })
}

function safeJsonPreview(value: unknown, max = 1600): string {
  try {
    const text = JSON.stringify(value, null, 2)
    if (!text) return ''
    return text.length > max ? `${text.slice(0, max)}...` : text
  } catch {
    return String(value)
  }
}

function textPreview(value: unknown, max = 1600): string {
  const text = typeof value === 'string' ? value : safeJsonPreview(value, max)
  return text.length > max ? `${text.slice(0, max)}...` : text
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringArrayValue(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function unknownArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function normalizeSlashCommandName(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const name = trimmed.split(/\s+/, 1)[0]
  return name.startsWith('/') ? name : `/${name}`
}

function normalizeAgentSlashCommands(value: unknown): AgentSlashCommand[] {
  const seen = new Set<string>()
  return unknownArray(value)
    .map((item): AgentSlashCommand | undefined => {
      if (typeof item === 'string') {
        const name = normalizeSlashCommandName(item)
        return name ? { name } : undefined
      }

      const record = asRecord(item)
      const name = normalizeSlashCommandName(stringValue(record?.name) ?? '')
      if (!record || !name) return undefined
      const description = stringValue(record.description)
      const argumentHint = stringValue(record.argumentHint)
      const aliases = stringArrayValue(record.aliases)
        .map((alias) => normalizeSlashCommandName(alias))
        .filter((alias): alias is string => Boolean(alias))
      return {
        name,
        ...(description ? { description } : {}),
        ...(argumentHint ? { argumentHint } : {}),
        ...(aliases.length > 0 ? { aliases } : {})
      }
    })
    .filter((command): command is AgentSlashCommand => {
      if (!command) return false
      const key = command.name.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

async function* waitForAbort(signal: AbortSignal): AsyncGenerator<never, void, unknown> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = MCP_STATUS_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 시간이 초과되었습니다.`)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

const mcpStatusLabels: Record<McpServerStatus['status'], string> = {
  connected: '연결됨',
  failed: '실패',
  'needs-auth': '인증 필요',
  pending: '보류',
  disabled: '비활성'
}

function mcpConfigSummary(config: McpServerStatus['config'] | undefined): string | undefined {
  const record = asRecord(config)
  if (!record) return undefined
  const type = stringValue(record.type)
  const url = stringValue(record.url)
  const command = stringValue(record.command)
  const args = unknownArray(record.args).filter((item): item is string => typeof item === 'string')

  if (url) return [type, url].filter(Boolean).join(' ')
  if (command) return [type, command, ...args].filter(Boolean).join(' ')
  return type
}

function formatMcpStatus(statuses: McpServerStatus[]): string {
  if (statuses.length === 0) {
    return 'MCP 서버가 설정되어 있지 않습니다.'
  }

  const counts = statuses.reduce(
    (acc, server) => {
      acc[server.status] += 1
      return acc
    },
    {
      connected: 0,
      failed: 0,
      'needs-auth': 0,
      pending: 0,
      disabled: 0
    } satisfies Record<McpServerStatus['status'], number>
  )
  const summary = [
    `총 ${statuses.length}개`,
    `연결됨 ${counts.connected}개`,
    `실패 ${counts.failed}개`,
    `인증 필요 ${counts['needs-auth']}개`,
    `보류 ${counts.pending}개`,
    `비활성 ${counts.disabled}개`
  ].join(', ')

  const lines = [`MCP 상태를 확인했습니다. ${summary}.`, '']
  for (const server of statuses) {
    lines.push(`### ${server.name}`)
    lines.push(`- 상태: ${mcpStatusLabels[server.status]}`)
    if (server.scope) lines.push(`- 범위: ${server.scope}`)
    const config = mcpConfigSummary(server.config)
    if (config) lines.push(`- 설정: ${config}`)
    if (server.serverInfo) {
      lines.push(`- 서버: ${server.serverInfo.name} ${server.serverInfo.version}`)
    }
    if (server.error) lines.push(`- 오류: ${server.error}`)
    if (server.tools?.length) {
      const tools = server.tools.map((tool) => tool.name).join(', ')
      lines.push(`- 도구: ${tools}`)
    }
    lines.push('')
  }
  return lines.join('\n').trim()
}

function isMcpServerStatus(value: unknown): value is McpServerStatus['status'] {
  return (
    value === 'connected' ||
    value === 'failed' ||
    value === 'needs-auth' ||
    value === 'pending' ||
    value === 'disabled'
  )
}

function mcpStatusesFromUnknown(value: unknown): McpServerStatus[] {
  return unknownArray(value).flatMap((item) => {
    const record = asRecord(item)
    const name = stringValue(record?.name)
    const status = record?.status
    if (!record || !name || !isMcpServerStatus(status)) return []
    const serverInfo = asRecord(record.serverInfo) ?? asRecord(record.server_info)
    const serverName = stringValue(serverInfo?.name)
    const serverVersion = stringValue(serverInfo?.version)
    return [
      {
        name,
        status,
        ...(serverName || serverVersion ? { serverInfo: { name: serverName ?? name, version: serverVersion ?? '' } } : {}),
        ...(stringValue(record.error) ? { error: stringValue(record.error) } : {}),
        ...(asRecord(record.config) ? { config: asRecord(record.config) as McpServerStatus['config'] } : {}),
        ...(stringValue(record.scope) ? { scope: stringValue(record.scope) } : {})
      }
    ]
  })
}

function diffEditsFromInput(input: Record<string, unknown>): { oldString?: string; newString?: string }[] {
  const edits: { oldString?: string; newString?: string }[] = []
  for (const value of unknownArray(input.edits)) {
    const edit = asRecord(value)
    if (!edit) continue
    const oldString = stringValue(edit.old_string)
    const newString = stringValue(edit.new_string)
    if (oldString !== undefined || newString !== undefined) edits.push({ oldString, newString })
  }
  if (edits.length > 0) return edits

  const oldString = stringValue(input.old_string)
  const newString = stringValue(input.new_string) ?? stringValue(input.content)
  return oldString !== undefined || newString !== undefined ? [{ oldString, newString }] : []
}

function isAskUserQuestionTool(name: string): boolean {
  return /^(askuserquestion|ask_user_question|request_user_question|requestuserinput|request_user_input)$/i.test(name)
}

function normalizeDialogQuestions(payload: Record<string, unknown>): AgentDialogQuestion[] {
  const questions: AgentDialogQuestion[] = []
  for (const [questionIndex, questionValue] of unknownArray(payload.questions).entries()) {
    const question = asRecord(questionValue)
    if (!question) continue
    const text = stringValue(question.question) ?? stringValue(question.text)
    if (!text) continue
    const options: AgentDialogQuestion['options'] = []
    for (const [optionIndex, optionValue] of unknownArray(question.options).entries()) {
      const option = asRecord(optionValue)
      const label = stringValue(option?.label) ?? stringValue(option?.value)
      if (!label) continue
      options.push({
        id: stringValue(option?.id) ?? `${questionIndex}-${optionIndex}`,
        label,
        description: stringValue(option?.description),
        preview: stringValue(option?.preview)
      })
    }
    questions.push({
      id: stringValue(question.id) ?? `q-${questionIndex}`,
      question: text,
      header: stringValue(question.header),
      options,
      multiSelect: question.multiSelect === true
    })
  }
  return questions
}

function emitDialogRequest(
  session: AgentSession,
  dialog: Omit<AgentDialogRequest, 'sessionId'>
): AgentDialogRequest {
  const previous = session.dialogs.get(dialog.dialogId)
  const fullDialog: AgentDialogRequest = {
    ...previous,
    ...dialog,
    sessionId: session.id,
    blocking: previous?.blocking === true || dialog.blocking
  }
  session.dialogs.set(fullDialog.dialogId, fullDialog)
  emit(session, { type: 'dialog:request', sessionId: session.id, dialog: fullDialog })
  emit(session, { type: 'status', sessionId: session.id, status: 'waiting_user' })
  return fullDialog
}

function makeQuestionDialog(
  session: AgentSession,
  opts: {
    dialogId: string
    dialogKind: string
    payload: Record<string, unknown>
    toolUseId?: string
    blocking: boolean
  }
): AgentDialogRequest | null {
  const questions = normalizeDialogQuestions(opts.payload)
  if (questions.length === 0) return null
  const title =
    stringValue(opts.payload.title) ??
    stringValue(opts.payload.header) ??
    questions[0]?.header ??
    'Claude 질문'
  return emitDialogRequest(session, {
    dialogId: opts.dialogId,
    dialogKind: opts.dialogKind,
    title,
    questions,
    payloadPreview: safeJsonPreview(opts.payload),
    toolUseId: opts.toolUseId,
    blocking: opts.blocking
  })
}

function buildQuestionDialogResult(
  dialog: AgentDialogRequest,
  answer: AgentDialogAnswer
): UserDialogResult {
  if (answer.cancelled) return { behavior: 'cancelled' }
  const result = {
    questions: dialog.questions.map((question) => ({
      question: question.question,
      header: question.header ?? question.question.slice(0, 12),
      options: question.options.map((option) => ({
        label: option.label,
        description: option.description ?? '',
        ...(option.preview ? { preview: option.preview } : {})
      })),
      multiSelect: question.multiSelect === true
    })),
    answers: answer.answers ?? {},
    ...(answer.response?.trim() ? { response: answer.response.trim() } : {})
  }
  return { behavior: 'completed', result }
}

// AskUserQuestion 답변은 권한 응답의 updatedInput(answers/response)으로 CLI에 전달된다.
function questionPermissionUpdatedInput(
  input: Record<string, unknown>,
  answer: AgentDialogAnswer
): Record<string, unknown> {
  const response = answer.response?.trim()
  const answers = { ...(answer.answers ?? {}) }
  const unanswered = normalizeDialogQuestions(input).find((question) => !answers[question.question]?.trim())
  if (response && unanswered) answers[unanswered.question] = response
  return {
    ...input,
    answers,
    ...(response ? { response } : {})
  }
}

// AskUserQuestion 권한 요청을 선택지 카드로 띄우고, 답변을 PermissionResult로 돌려준다.
// 카드 id를 tool_use id로 맞춰 SSH 스트림의 블록 기반 카드와 합쳐지게 한다(중복 방지).
function awaitQuestionPermissionAnswer(
  session: AgentSession,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string,
  onResult: (result: PermissionResult, decision: 'allow' | 'reject') => void,
  signal?: AbortSignal
): boolean {
  const dialog = makeQuestionDialog(session, {
    dialogId: toolUseId,
    dialogKind: toolName,
    payload: input,
    toolUseId,
    blocking: true
  })
  if (!dialog) return false

  let timer: NodeJS.Timeout | undefined
  let settled = false
  const finish = (_value: unknown, answer?: AgentDialogAnswer): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    session.pendingDialogs.delete(toolUseId)
    emit(session, {
      type: 'dialog:resolved',
      sessionId: session.id,
      dialogId: toolUseId,
      answers: answer?.answers,
      response: answer?.response,
      cancelled: answer?.cancelled
    })
    emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    if (answer && !answer.cancelled) {
      onResult(
        {
          behavior: 'allow',
          updatedInput: questionPermissionUpdatedInput(input, answer),
          toolUseID: toolUseId
        } as PermissionResult,
        'allow'
      )
    } else {
      onResult(
        {
          behavior: 'deny',
          message: '사용자가 질문 선택에 응답하지 않았습니다.',
          toolUseID: toolUseId,
          decisionClassification: 'user_reject'
        } as PermissionResult,
        'reject'
      )
    }
  }
  function abort(): void {
    finish(undefined, { sessionId: session.id, dialogId: toolUseId, cancelled: true })
  }
  timer = responseTimer(session, () => {
    finish(undefined, { sessionId: session.id, dialogId: toolUseId, cancelled: true })
  }, USER_DIALOG_TIMEOUT_MS)
  session.pendingDialogs.set(toolUseId, { sessionId: session.id, finish, timer })
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  return true
}

function renderDialogAnswerText(dialog: AgentDialogRequest | undefined, answer: AgentDialogAnswer): string {
  const lines = ['사용자가 Claude의 선택 질문에 답했습니다.']
  if (dialog) {
    lines.push('', `선택 요청: ${dialog.title}`)
  }
  if (answer.cancelled) {
    lines.push('', '응답: 취소')
    return lines.join('\n')
  }
  const entries = Object.entries(answer.answers ?? {})
  if (entries.length > 0) {
    lines.push('', '선택 답변:')
    for (const [question, value] of entries) lines.push(`- ${question}: ${value}`)
  }
  const response = answer.response?.trim()
  if (response) lines.push('', '직접 입력:', response)
  return lines.join('\n')
}

function requestUserDialog(
  session: AgentSession,
  request: UserDialogRequest,
  signal: AbortSignal
): Promise<UserDialogResult> {
  const input = asRecord(request.payload.input)
  const requestId = stringValue(request.payload.requestId)
  const toolName = stringValue(request.payload.toolName)
  if (signal.aborted || !CLAUDE_DIALOG_KINDS.includes(request.dialogKind) || !input || !requestId ||
      !toolName || !isAskUserQuestionTool(toolName) || !asRecord(request.payload.permissionResult)) {
    return Promise.resolve({ behavior: 'cancelled' })
  }
  return new Promise<UserDialogResult>((resolve) => {
    const handled = awaitQuestionPermissionAnswer(
      session,
      request.dialogKind,
      { ...input, questions: request.payload.questions },
      request.toolUseID ?? requestId,
      (result, decision) => resolve(decision === 'allow'
        ? { behavior: 'completed', result }
        : { behavior: 'cancelled' }),
      signal
    )
    if (!handled) resolve({ behavior: 'cancelled' })
  })
}

const MAX_SESSION_PREVIEW_MESSAGES = 60
const MAX_SESSION_PREVIEW_CHARS = 20_000

function clipSessionPreviewText(text: string): string {
  if (text.length <= MAX_SESSION_PREVIEW_CHARS) return text
  return `${text.slice(0, MAX_SESSION_PREVIEW_CHARS)}\n\n[이전 세션 메시지가 길어 일부만 표시됩니다.]`
}

function recordSessionPreviewMessage(session: AgentSession, event: AgentEvent): void {
  const previewMessages = (session.previewMessages ??= [])
  if (event.type === 'message:user') {
    const text = event.text.trim() || (event.attachments?.length ? '[첨부 자료]' : '')
    if (!text) return
    const existing = previewMessages.find((m) => m.id === event.messageId && m.role === 'user')
    if (existing) {
      existing.text = text.slice(0, MAX_SESSION_PREVIEW_CHARS + 1)
      if (event.timestamp !== undefined) existing.timestamp = event.timestamp
    } else {
      previewMessages.push({
        id: event.messageId,
        role: 'user',
        text: text.slice(0, MAX_SESSION_PREVIEW_CHARS + 1),
        ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {})
      })
    }
  } else if (event.type === 'message:assistant_delta' && event.text) {
    const existing = previewMessages.find((m) => m.id === event.messageId && m.role === 'assistant')
    if (existing) {
      if (existing.text.length <= MAX_SESSION_PREVIEW_CHARS) {
        existing.text = (existing.text + event.text).slice(0, MAX_SESSION_PREVIEW_CHARS + 1)
      }
    } else {
      previewMessages.push({
        id: event.messageId,
        role: 'assistant',
        text: event.text.slice(0, MAX_SESSION_PREVIEW_CHARS + 1),
        timestamp: Date.now()
      })
    }
  } else if (event.type === 'message:assistant_replace') {
    const existing = previewMessages.find((m) => m.id === event.messageId && m.role === 'assistant')
    if (existing) {
      existing.text = event.text.slice(0, MAX_SESSION_PREVIEW_CHARS + 1)
    } else if (event.text.trim()) {
      previewMessages.push({
        id: event.messageId,
        role: 'assistant',
        text: event.text.slice(0, MAX_SESSION_PREVIEW_CHARS + 1),
        timestamp: Date.now()
      })
    }
  } else {
    return
  }
  if (previewMessages.length > MAX_SESSION_PREVIEW_MESSAGES) {
    previewMessages.splice(0, previewMessages.length - MAX_SESSION_PREVIEW_MESSAGES)
  }
}

function emit(session: AgentSession, event: AgentEvent): void {
  if (event.type === 'status') {
    session.lastStatus = event.status
    if (session.remoteReplay || session.remoteHistoricalRestore) {
      event = { ...event, replay: true }
    }
  }
  if (session.managedSecrets?.size) event = redactManagedSecrets(event, session.managedSecrets)
  recordSessionPreviewMessage(session, event)
  if (event.type === 'tool:start' && managedToolName(event.name)) {
    session.managedToolIds ??= new Map()
    session.managedToolIds.set(event.toolId, `mcp__${MANAGED_MCP}__${managedToolName(event.name)}`)
  }
  if (event.type === 'tool:done') {
    const toolName = session.managedToolIds?.get(event.toolId)
    if (toolName) {
      session.managedToolIds?.delete(event.toolId)
      emit(session, { type: 'process:event', sessionId: session.id, processId: event.toolId, title: 'JuriSupport 할일 도구', toolName, status: event.isError ? 'error' : 'completed', text: event.outputPreview })
    }
  }
  for (const [id, webContents] of session.viewers) {
    if (webContents.isDestroyed()) {
      session.viewers.delete(id)
      continue
    }
    webContents.send('agent:event', event)
  }
}

function attach(session: AgentSession, webContents: WebContents): void {
  if (webContents.isDestroyed()) return
  session.viewers.set(webContents.id, webContents)
  webContents.once('destroyed', () => {
    session.viewers.delete(webContents.id)
  })
}

function startAssistant(session: AgentSession, messageId: string): void {
  if (session.assistantMessages.has(messageId)) return
  session.assistantMessages.add(messageId)
  emit(session, { type: 'message:assistant_start', sessionId: session.id, messageId,
    timestamp: session.remoteReplay ? undefined : Date.now() })
}

function completeAssistant(session: AgentSession, messageId: string, transcriptId?: string): void {
  if (!session.assistantMessages.has(messageId)) return
  emit(session, { type: 'message:assistant_done', sessionId: session.id, messageId,
    ...(session.remoteHistoricalRestore || session.remoteReplay ? { replay: true } : {}),
    ...(transcriptId ? { transcriptId } : {}) })
}

function commonOverlapLength(left: string, right: string): number {
  const max = Math.min(left.length, right.length)
  if (max === 0) return 0
  const pattern = right.slice(0, max)
  const text = left.slice(left.length - max)
  const prefix = new Int32Array(max)
  let matched = 0
  for (let i = 1; i < max; i += 1) {
    while (matched > 0 && pattern.charCodeAt(i) !== pattern.charCodeAt(matched)) {
      matched = prefix[matched - 1]
    }
    if (pattern.charCodeAt(i) === pattern.charCodeAt(matched)) matched += 1
    prefix[i] = matched
  }
  matched = 0
  for (let i = 0; i < max; i += 1) {
    while (matched > 0 && text.charCodeAt(i) !== pattern.charCodeAt(matched)) {
      matched = prefix[matched - 1]
    }
    if (text.charCodeAt(i) === pattern.charCodeAt(matched)) matched += 1
  }
  return matched
}

function mergeAssistantSnapshot(current: string, snapshot: string): string {
  if (!current) return snapshot
  if (!snapshot) return current
  if (current === snapshot || current.includes(snapshot)) return current
  if (snapshot.startsWith(current) || snapshot.includes(current)) return snapshot
  const overlap = commonOverlapLength(current, snapshot)
  if (overlap >= MIN_TEXT_OVERLAP) return `${current}${snapshot.slice(overlap)}`
  const separator = current.endsWith('\n') || snapshot.startsWith('\n') ? '\n' : '\n\n'
  return `${current}${separator}${snapshot}`
}

function activeAssistantOutputId(session: AgentSession, fallback?: string): string {
  return session.turnAssistantMessageId ?? session.activeAssistantMessageId ?? fallback ?? randomUUID()
}

function appendAssistantText(session: AgentSession, messageId: string, text: string): void {
  if (!text) return
  startAssistant(session, messageId)
  session.assistantStreamed.add(messageId)
  const current = session.assistantText.get(messageId) ?? ''
  // Provider deltas are incremental; removing repeated text corrupts the final snapshot match.
  session.assistantText.set(messageId, current + text)
  emit(session, { type: 'message:assistant_delta', sessionId: session.id, messageId, text })
}

function reconcileAssistantSnapshot(session: AgentSession, messageId: string, text: string): void {
  if (!text) return
  startAssistant(session, messageId)
  const current = session.assistantText.get(messageId) ?? ''
  const next = mergeAssistantSnapshot(current, text)
  if (next === current) return
  session.assistantText.set(messageId, next)
  if (next.startsWith(current)) {
    const suffix = next.slice(current.length)
    if (suffix) emit(session, { type: 'message:assistant_delta', sessionId: session.id, messageId, text: suffix })
    return
  }
  emit(session, { type: 'message:assistant_replace', sessionId: session.id, messageId, text: next })
}

function emitProcessEvent(
  session: AgentSession,
  processId: string,
  title: string,
  text?: string,
  status?: string
): void {
  emit(session, { type: 'process:event', sessionId: session.id, processId, title, text, status })
}

function currentSessionStatus(session: AgentSession): AgentStatus {
  if (session.pendingPermissions.size > 0) return 'waiting_permission'
  if (session.pendingDialogs.size > 0) return 'waiting_user'
  if ((session.running && !session.running.signal.aborted) || session.codexActiveWork?.size || hasRunningClaudeTasks(session)) return 'working'
  return 'idle'
}

function finishClaudeTasks(session: AgentSession, aborted: boolean): void {
  const status = aborted ? 'cancelled' : 'error'
  let unfinished = Boolean(session.claudeBackgroundTasks?.size)
  if (unfinished) emitProcessEvent(session, 'claude-background-tasks', '백그라운드 작업',
    '실행 연결이 종료되어 작업 결과를 확인하지 못했습니다.', status)
  for (const task of session.claudeTasks?.values() ?? []) {
    if (task.status !== 'running' && task.status !== 'paused') continue
    task.status = status
    unfinished = true
    emitProcessEvent(session, task.toolId, `도구 · ${task.name ?? '작업'}`,
      '실행 연결이 종료되어 작업 결과를 확인하지 못했습니다.', status)
  }
  session.claudeBackgroundTasks = undefined
  if (unfinished && !aborted) emit(session, { type: 'status', sessionId: session.id, status: 'error' })
}

function emitCurrentSessionStatus(session: AgentSession): void {
  emit(session, { type: 'status', sessionId: session.id, status: currentSessionStatus(session) })
}

function emitInterrupted(session: AgentSession, message = '사용자가 Agent 작업을 중지했습니다.'): void {
  emit(session, { type: 'session:interrupted', sessionId: session.id, message })
}

function emptyTokenUsage(): AgentTokenUsage {
  return {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: 0,
    updatedAt: 0
  }
}

const RATE_LIMIT_TYPE_ORDER = ['five_hour', 'seven_day', 'seven_day_fable', 'seven_day_opus', 'seven_day_sonnet', 'overage']

function rateLimitTypeOrder(value: string | undefined): number {
  const index = value ? RATE_LIMIT_TYPE_ORDER.indexOf(value) : -1
  return index >= 0 ? index : RATE_LIMIT_TYPE_ORDER.length
}

function rateLimitStatusRank(value: AgentRateLimitUsage['status']): number {
  if (value === 'rejected') return 3
  if (value === 'allowed_warning') return 2
  if (value === 'allowed') return 1
  return 0
}

function rateLimitUsageKey(value: AgentRateLimitUsage): string {
  return value.rateLimitType ?? 'current'
}

function storeRateLimitUsage(session: AgentSession, next: AgentRateLimitUsage): AgentRateLimitUsage {
  if (!session.rateLimitUsages) session.rateLimitUsages = new Map()
  const key = rateLimitUsageKey(next)
  const existing = session.rateLimitUsages.get(key)
  const merged: AgentRateLimitUsage = {
    status: next.status ?? existing?.status,
    rateLimitType: next.rateLimitType ?? existing?.rateLimitType,
    utilization: next.utilization ?? existing?.utilization,
    remainingPercent: next.remainingPercent ?? existing?.remainingPercent,
    resetsAt: next.resetsAt ?? existing?.resetsAt,
    isUsingOverage: next.isUsingOverage ?? existing?.isUsingOverage,
    updatedAt: next.updatedAt
  }
  session.rateLimitUsages.set(key, merged)
  session.rateLimitUsage = primaryRateLimitUsage(sortedRateLimitUsages(session))
  return merged
}

function sortedRateLimitUsages(session: AgentSession): AgentRateLimitUsage[] {
  const values = Array.from(session.rateLimitUsages?.values() ?? [])
  return values.sort((a, b) => rateLimitTypeOrder(a.rateLimitType) - rateLimitTypeOrder(b.rateLimitType))
}

function primaryRateLimitUsage(limits: AgentRateLimitUsage[]): AgentRateLimitUsage | undefined {
  return [...limits].sort((a, b) => {
    const statusDelta = rateLimitStatusRank(b.status) - rateLimitStatusRank(a.status)
    if (statusDelta !== 0) return statusDelta
    const aRemaining = a.remainingPercent ?? Number.POSITIVE_INFINITY
    const bRemaining = b.remainingPercent ?? Number.POSITIVE_INFINITY
    if (aRemaining !== bRemaining) return aRemaining - bRemaining
    return rateLimitTypeOrder(a.rateLimitType) - rateLimitTypeOrder(b.rateLimitType)
  })[0]
}

function emitUsageUpdate(session: AgentSession): void {
  const rateLimits = sortedRateLimitUsages(session)
  emit(session, {
    type: 'usage:update',
    sessionId: session.id,
    usage: session.tokenUsage,
    context: session.contextUsage,
    rateLimit: session.rateLimitUsage,
    rateLimits
  })
}

export function shouldRefreshClaudeUsageSummaryForRateLimit(
  provider: AgentProvider,
  rateLimit: Pick<AgentRateLimitUsage, 'rateLimitType' | 'remainingPercent'>,
  knownRateLimitTypes: Iterable<string | undefined>
): boolean {
  if (provider !== 'claude' || rateLimit.rateLimitType === 'overage') return false
  if (rateLimit.remainingPercent === undefined) return true
  const known = new Set(knownRateLimitTypes)
  return !known.has('five_hour') || !known.has('seven_day')
}

export function shouldRefreshClaudeUsageSummaryForContextUsage(
  provider: AgentProvider,
  context: Pick<AgentContextUsage, 'totalTokens'> | undefined,
  lastContextTokens: number | undefined,
  intervalTokens = CLAUDE_USAGE_SUMMARY_CONTEXT_TOKEN_INTERVAL
): boolean {
  if (provider !== 'claude' || !context || intervalTokens <= 0) return false
  const totalTokens = context.totalTokens
  if (!Number.isFinite(totalTokens) || totalTokens < intervalTokens) return false
  if (lastContextTokens === undefined) return true
  if (totalTokens < lastContextTokens) return false
  return totalTokens - lastContextTokens >= intervalTokens
}

function usageTokensFromRecord(value: unknown): Omit<AgentTokenUsage, 'turns' | 'updatedAt'> | undefined {
  const usage = asRecord(value)
  if (!usage) return undefined
  const inputTokens = numberValue(usage.input_tokens) ?? numberValue(usage.inputTokens) ?? 0
  const outputTokens = numberValue(usage.output_tokens) ?? numberValue(usage.outputTokens) ?? 0
  const cacheCreationInputTokens =
    numberValue(usage.cache_creation_input_tokens) ?? numberValue(usage.cacheCreationInputTokens) ?? 0
  const cacheReadInputTokens =
    numberValue(usage.cache_read_input_tokens) ?? numberValue(usage.cacheReadInputTokens) ?? 0
  const totalTokens = inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens
  if (totalTokens <= 0) return undefined
  return {
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    totalTokens
  }
}

function addTokenUsage(
  base: AgentTokenUsage,
  usage: Omit<AgentTokenUsage, 'turns' | 'updatedAt'>,
  turns = base.turns
): AgentTokenUsage {
  return {
    turns,
    inputTokens: base.inputTokens + usage.inputTokens,
    outputTokens: base.outputTokens + usage.outputTokens,
    cacheCreationInputTokens: base.cacheCreationInputTokens + usage.cacheCreationInputTokens,
    cacheReadInputTokens: base.cacheReadInputTokens + usage.cacheReadInputTokens,
    totalTokens: base.totalTokens + usage.totalTokens,
    totalCostUsd: base.totalCostUsd,
    lastTurnTokens: usage.totalTokens,
    updatedAt: Date.now()
  }
}

function rememberClaudeAssistantUsage(session: AgentSession, message: Record<string, unknown>): void {
  if (session.provider !== 'claude' || !session.claudeTurnUsageBase) return
  const body = asRecord(message.message)
  const usage = usageTokensFromRecord(body?.usage)
  if (!body || !usage) return
  const messageId = stringValue(body.id) ?? stringValue(message.uuid)
  if (!messageId) return
  if (!session.claudeTurnUsageMessageIds) session.claudeTurnUsageMessageIds = new Set()
  if (session.claudeTurnUsageMessageIds.has(messageId)) return
  session.claudeTurnUsageMessageIds.add(messageId)
  const current = session.claudeTurnUsage
  session.claudeTurnUsage = current
    ? {
        inputTokens: current.inputTokens + usage.inputTokens,
        outputTokens: current.outputTokens + usage.outputTokens,
        cacheCreationInputTokens: current.cacheCreationInputTokens + usage.cacheCreationInputTokens,
        cacheReadInputTokens: current.cacheReadInputTokens + usage.cacheReadInputTokens,
        totalTokens: current.totalTokens + usage.totalTokens
      }
    : usage
  session.tokenUsage = addTokenUsage(session.claudeTurnUsageBase, session.claudeTurnUsage)
  emitUsageUpdate(session)
}

function costUsdFromModelUsage(value: unknown): number | undefined {
  const modelUsage = asRecord(value)
  if (!modelUsage) return undefined
  let total = 0
  for (const item of Object.values(modelUsage)) {
    const cost = numberValue(asRecord(item)?.costUSD)
    if (cost) total += cost
  }
  return total > 0 ? total : undefined
}

function accumulateResultUsage(session: AgentSession, message: Record<string, unknown>): void {
  const usage = usageTokensFromRecord(message.usage) ?? session.claudeTurnUsage
  if (!usage) return
  const cost =
    session.provider === 'codex'
      ? numberValue(message.total_cost_usd) ?? costUsdFromModelUsage(message.modelUsage)
      : undefined
  const totalCostUsd =
    session.provider === 'codex'
      ? cost !== undefined
        ? (session.tokenUsage.totalCostUsd ?? 0) + cost
        : session.tokenUsage.totalCostUsd
      : undefined
  const base = session.claudeTurnUsageBase ?? session.tokenUsage
  session.tokenUsage = { ...addTokenUsage(base, usage, base.turns + 1), totalCostUsd }
  session.claudeTurnUsageBase = undefined
  session.claudeTurnUsage = undefined
  session.claudeTurnUsageMessageIds = undefined
  emitUsageUpdate(session)
}

function normalizeContextUsage(value: unknown): AgentContextUsage | undefined {
  const usage = asRecord(value)
  if (!usage) return undefined
  const totalTokens = numberValue(usage.totalTokens)
  const maxTokens = numberValue(usage.maxTokens)
  const rawMaxTokens = numberValue(usage.rawMaxTokens)
  const limit = maxTokens ?? rawMaxTokens
  if (totalTokens === undefined || limit === undefined || limit <= 0) return undefined
  return {
    totalTokens,
    maxTokens: limit,
    remainingTokens: Math.max(0, limit - totalTokens),
    percentage: numberValue(usage.percentage) ?? Math.min(100, Math.max(0, (totalTokens / limit) * 100)),
    model: stringValue(usage.model),
    updatedAt: Date.now()
  }
}

function rememberContextUsage(session: AgentSession, value: unknown): void {
  const context = normalizeContextUsage(value)
  if (!context) return
  session.contextUsage = context
  if (context.totalTokens < (session.claudeUsageSummaryLastContextTokens ?? 0)) {
    session.claudeUsageSummaryLastContextTokens = context.totalTokens
  }
  if (
    shouldRefreshClaudeUsageSummaryForContextUsage(
      session.provider,
      context,
      session.claudeUsageSummaryLastContextTokens
    ) &&
    refreshClaudeUsageSummary(session)
  ) {
    session.claudeUsageSummaryLastContextTokens = context.totalTokens
  }
  emitUsageUpdate(session)
}

function normalizedUtilization(value: unknown): number | undefined {
  const raw = numberValue(value)
  if (raw === undefined) return undefined
  const percent = raw <= 1 ? raw * 100 : raw
  return Math.min(100, Math.max(0, percent))
}

function normalizeResetTime(value: unknown): number | undefined {
  const raw = numberValue(value)
  if (raw === undefined || raw <= 0) return undefined
  return raw < 10_000_000_000 ? raw * 1000 : raw
}

const CLAUDE_USAGE_MONTHS: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
}

function parseClaudeUsageResetTime(value: string | undefined): number | undefined {
  const cleaned = value?.replace(/\s*\([^)]*\)\s*$/, '').trim()
  if (!cleaned) return undefined
  const match = cleaned.match(/^([A-Za-z]+)\s+(\d{1,2})\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i)
  if (!match) {
    const direct = Date.parse(cleaned)
    return Number.isFinite(direct) ? direct : undefined
  }
  const month = CLAUDE_USAGE_MONTHS[match[1].toLowerCase()]
  const day = Number.parseInt(match[2], 10)
  let hour = Number.parseInt(match[3], 10)
  const minute = match[4] ? Number.parseInt(match[4], 10) : 0
  const meridiem = match[5].toLowerCase()
  if (meridiem === 'pm' && hour < 12) hour += 12
  if (meridiem === 'am' && hour === 12) hour = 0
  if (month === undefined || !Number.isFinite(day) || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    return undefined
  }
  const now = new Date()
  const reset = new Date(now.getFullYear(), month, day, hour, minute)
  if (reset.getTime() < now.getTime() - 30 * 24 * 60 * 60 * 1000) reset.setFullYear(reset.getFullYear() + 1)
  return reset.getTime()
}

export function claudeUsageRateLimitType(label: string): string | undefined {
  const normalized = label.trim().toLowerCase().replace(/\s+/g, ' ')
  if (normalized === 'session') return 'five_hour'
  if (normalized === 'week' || normalized === 'week (all models)') return 'seven_day'
  if (normalized.includes('fable')) return 'seven_day_fable'
  if (normalized.includes('sonnet')) return 'seven_day_sonnet'
  if (normalized.includes('opus')) return 'seven_day_opus'
  return undefined
}

function storeClaudeWindow(session: AgentSession, rateLimitType: string, used: number, resetsAt?: number): void {
  // get_usage and /usage use percentages, unlike the fractional rate_limit_event.
  const utilization = Math.min(100, Math.max(0, used))
  storeRateLimitUsage(session, {
    status: utilization >= 100 ? 'rejected' : utilization >= 85 ? 'allowed_warning' : 'allowed',
    rateLimitType,
    utilization,
    remainingPercent: 100 - utilization,
    resetsAt,
    isUsingOverage: false,
    updatedAt: Date.now()
  })
}

function rememberClaudePlanLimits(session: AgentSession, limits: Record<string, unknown>): boolean {
  const updated = new Set<string>()
  const store = (key: string | undefined, value: unknown): void => {
    const window = asRecord(value)
    const used = numberValue(window?.utilization)
    if (!key || used === undefined || updated.has(key)) return
    const reset = Date.parse(stringValue(window?.resets_at) ?? '')
    storeClaudeWindow(session, key, used, Number.isFinite(reset) ? reset : undefined)
    updated.add(key)
  }
  for (const key of RATE_LIMIT_TYPE_ORDER) {
    if (key !== 'overage') store(key, limits[key])
  }
  for (const item of unknownArray(limits.model_scoped)) {
    const name = stringValue(asRecord(item)?.display_name)
    if (name) store(claudeUsageRateLimitType(`Week (${name})`), item)
  }
  if (updated.size) emitUsageUpdate(session)
  return updated.has('five_hour') && updated.has('seven_day')
}

function rememberClaudeUsageSummary(session: AgentSession, text: string | undefined): boolean {
  if (session.provider !== 'claude' || !text) return false
  let updated = false
  for (const line of text.split(/\r?\n/)) {
    const match = line
      .trim()
      .match(/^Current\s+(.+?):\s+(\d+(?:\.\d+)?)%\s+used(?:\s+·\s+resets\s+(.+))?$/i)
    if (!match) continue
    const rateLimitType = claudeUsageRateLimitType(match[1])
    if (!rateLimitType) continue
    const usedPercent = Number.parseFloat(match[2])
    if (!Number.isFinite(usedPercent)) continue
    storeClaudeWindow(session, rateLimitType, usedPercent, parseClaudeUsageResetTime(match[3]))
    updated = true
  }
  if (updated) emitUsageUpdate(session)
  return updated
}

function sdkTextContent(value: unknown): string | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  if (record.type === 'assistant') {
    const body = asRecord(record.message)
    const text = unknownArray(body?.content)
      .map((blockValue) => {
        const block = asRecord(blockValue)
        return block?.type === 'text' ? stringValue(block.text) : undefined
      })
      .filter((item): item is string => Boolean(item))
      .join('')
    return text || undefined
  }
  if (record.type === 'result') return stringValue(record.result)
  if (record.type === 'system' && record.subtype === 'local_command_output') return stringValue(record.content)
  return undefined
}

function refreshClaudeUsageSummary(session: AgentSession): boolean {
  if (session.provider !== 'claude' || session.claudeUsageProbe || session.detached || session.authProcess) return false
  if (session.source === 'ssh' && !session.ssh) return false
  const now = Date.now()
  if (session.claudeUsageProbeLastAt && now - session.claudeUsageProbeLastAt < CLAUDE_USAGE_PROBE_COOLDOWN_MS) return false
  session.claudeUsageProbeLastAt = now
  return startClaudeUsageProbe(session, true)
}

function startClaudeUsageProbe(session: AgentSession, structured: boolean): boolean {
  const args = ['-p', '--verbose', '--output-format', 'stream-json', '--no-session-persistence']
  if (structured) args.push('--input-format', 'stream-json')
  else args.push('/usage')
  const requestId = randomUUID()
  let proc: ChildProcessWithoutNullStreams
  try {
    const options = { windowsHide: true, env: cleanEnv(), timeout: 15_000 }
    proc = session.source === 'ssh' && session.ssh
      ? spawn(sshBin, [...sshArgs(session.ssh), remoteClaudeUsageCommand(args)], options)
      : spawn(localClaudeAuthExecutable(), args, { ...options, cwd: tmpdir() })
  } catch {
    return false
  }
  session.claudeUsageProbe = proc
  let stdoutBuffer = ''
  let needsFallback = structured
  const handleLine = (line: string): void => {
    if (!line.trim() || session.claudeUsageProbe !== proc) return
    try {
      const message = asRecord(JSON.parse(line))
      if (!structured) {
        rememberClaudeUsageSummary(session, sdkTextContent(message))
        return
      }
      if (message?.type !== 'control_response') return
      const response = asRecord(message.response)
      if (response?.request_id !== requestId || response.subtype !== 'success') return
      const body = asRecord(response.response)
      const limits = asRecord(body?.rate_limits)
      if (limits) needsFallback = !rememberClaudePlanLimits(session, limits)
      else if (body?.rate_limits_available === false) needsFallback = false
    } catch {
      if (!structured) rememberClaudeUsageSummary(session, line)
    }
  }
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk
    const lines = stdoutBuffer.split(/\r?\n/)
    stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) handleLine(line)
  })
  proc.stderr.resume()
  proc.stdin.on('error', () => { /* Older CLIs may exit before reading the request. */ })
  proc.on('error', () => {
    if (session.claudeUsageProbe === proc) session.claudeUsageProbe = undefined
  })
  proc.on('close', () => {
    if (session.claudeUsageProbe !== proc) return
    if (stdoutBuffer.trim()) handleLine(stdoutBuffer)
    session.claudeUsageProbe = undefined
    // Older remote CLIs may only support the text command.
    if (needsFallback && !session.detached) startClaudeUsageProbe(session, false)
  })
  proc.stdin.end(structured ? JSON.stringify({
    type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true }
  }) + '\n' : undefined)
  return true
}

function rememberRateLimitUsage(session: AgentSession, value: unknown): AgentRateLimitUsage | undefined {
  const info = asRecord(value)
  if (!info) return undefined
  const utilization = normalizedUtilization(info.utilization)
  const status = stringValue(info.status)
  const rateLimit: AgentRateLimitUsage = {
    status: status === 'allowed' || status === 'allowed_warning' || status === 'rejected' ? status : undefined,
    rateLimitType: stringValue(info.rateLimitType),
    utilization,
    remainingPercent: utilization === undefined ? undefined : Math.max(0, 100 - utilization),
    resetsAt: normalizeResetTime(info.resetsAt),
    isUsingOverage: typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : undefined,
    updatedAt: Date.now()
  }
  storeRateLimitUsage(session, rateLimit)

  const overageStatus = stringValue(info.overageStatus)
  if (overageStatus === 'allowed' || overageStatus === 'allowed_warning' || overageStatus === 'rejected') {
    storeRateLimitUsage(session, {
      status: overageStatus,
      rateLimitType: 'overage',
      resetsAt: normalizeResetTime(info.overageResetsAt),
      isUsingOverage: typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : undefined,
      updatedAt: Date.now()
    })
  }

  emitUsageUpdate(session)
  if (
    shouldRefreshClaudeUsageSummaryForRateLimit(
      session.provider,
      rateLimit,
      Array.from(session.rateLimitUsages?.values() ?? [])
        .filter(usage => usage.remainingPercent !== undefined &&
          (!usage.resetsAt || usage.resetsAt > rateLimit.updatedAt) &&
          rateLimit.updatedAt - usage.updatedAt < CLAUDE_USAGE_PROBE_COOLDOWN_MS)
        .map(usage => usage.rateLimitType)
    )
  ) {
    refreshClaudeUsageSummary(session)
  }
  return rateLimit
}

function codexTokenBreakdown(value: unknown):
  | {
      totalTokens: number
      inputTokens: number
      cachedInputTokens: number
      outputTokens: number
      reasoningOutputTokens: number
    }
  | undefined {
  const record = asRecord(value)
  const totalTokens = numberValue(record?.totalTokens)
  if (!record || totalTokens === undefined) return undefined
  return {
    totalTokens,
    inputTokens: numberValue(record.inputTokens) ?? 0,
    cachedInputTokens: numberValue(record.cachedInputTokens) ?? 0,
    outputTokens: numberValue(record.outputTokens) ?? 0,
    reasoningOutputTokens: numberValue(record.reasoningOutputTokens) ?? 0
  }
}

function rememberCodexTokenUsage(session: AgentSession, params: Record<string, unknown>): void {
  const usage = asRecord(params.tokenUsage)
  const total = codexTokenBreakdown(usage?.total)
  if (!usage || !total) return
  const last = codexTokenBreakdown(usage.last)
  const turnId = stringValue(params.turnId)
  if (turnId) {
    if (!session.codexTokenUsageTurnIds) session.codexTokenUsageTurnIds = new Set()
    session.codexTokenUsageTurnIds.add(turnId)
  }
  const now = Date.now()
  session.tokenUsage = {
    turns: Math.max(session.tokenUsage.turns, session.codexTokenUsageTurnIds?.size ?? 0, last ? 1 : 0),
    inputTokens: total.inputTokens,
    outputTokens: total.outputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: total.cachedInputTokens,
    totalTokens: total.totalTokens,
    totalCostUsd: session.tokenUsage.totalCostUsd,
    lastTurnTokens: last?.totalTokens,
    updatedAt: now
  }
  const modelContextWindow = numberValue(usage.modelContextWindow)
  session.contextUsage = undefined
  if (last && modelContextWindow && modelContextWindow > 0) {
    session.contextUsage = {
      totalTokens: last.totalTokens,
      maxTokens: modelContextWindow,
      remainingTokens: Math.max(0, modelContextWindow - last.totalTokens),
      percentage: Math.min(100, Math.max(0, (last.totalTokens / modelContextWindow) * 100)),
      model: session.model,
      updatedAt: now
    }
  }
  emitUsageUpdate(session)
}

function rememberCodexRateLimits(session: AgentSession, value: unknown): void {
  const snapshot = asRecord(value)
  if (!snapshot) return
  const primary = asRecord(snapshot.primary)
  const usedPercent = numberValue(primary?.usedPercent)
  const reachedType = stringValue(snapshot.rateLimitReachedType)
  const rateLimit: AgentRateLimitUsage = {
    status: reachedType ? 'rejected' : usedPercent !== undefined && usedPercent >= 85 ? 'allowed_warning' : 'allowed',
    rateLimitType:
      stringValue(snapshot.limitName) ?? stringValue(snapshot.limitId) ?? stringValue(snapshot.planType) ?? undefined,
    utilization: usedPercent,
    remainingPercent: usedPercent === undefined ? undefined : Math.max(0, 100 - usedPercent),
    resetsAt: normalizeResetTime(primary?.resetsAt),
    isUsingOverage: false,
    updatedAt: Date.now()
  }
  storeRateLimitUsage(session, rateLimit)
  emitUsageUpdate(session)
}

function makeDiffProposal(session: AgentSession, toolId: string, input: Record<string, unknown>): void {
  if (session.proposedDiffTools?.has(toolId)) return
  const edits = diffEditsFromInput(input)
  const filePath = stringValue(input.file_path)
  if (!filePath && edits.length === 0) return
  session.proposedDiffTools ??= new Set()
  session.proposedDiffTools.add(toolId)
  const singleEdit = edits.length === 1 ? edits[0] : undefined
  emit(session, {
    type: 'diff:proposed',
    proposal: {
      proposalId: toolId,
      sessionId: session.id,
      toolUseId: toolId,
      filePath,
      oldString: singleEdit?.oldString,
      newString: singleEdit?.newString,
      edits: edits.length > 1 ? edits : undefined
    }
  })
}

function handleAssistantMessage(session: AgentSession, message: Record<string, unknown>): void {
  const parentToolId = stringValue(message.parent_tool_use_id)
  if (!parentToolId) rememberClaudeAssistantUsage(session, message)
  const body = asRecord(message.message)
  const messageId = parentToolId ?? activeAssistantOutputId(session, stringValue(body?.id) ?? stringValue(message.uuid))
  if (message.error) {
    emitProcessEvent(session, `assistant-error-${messageId}`, 'Claude 응답 오류', stringValue(message.error), 'error')
  }
  const blocks = unknownArray(body?.content)
  const textBlocks: string[] = []

  for (const blockValue of blocks) {
    const block = asRecord(blockValue)
    if (!block) continue
    const blockType = block.type
    if (blockType === 'text') {
      const text = stringValue(block.text)
      if (text) textBlocks.push(text)
      continue
    }
    if (blockType !== 'tool_use') continue
    const toolId = stringValue(block.id) ?? randomUUID()
    const name = stringValue(block.name) ?? 'tool'
    const input = asRecord(block.input) ?? {}
    if (isAskUserQuestionTool(name)) {
      continue
    }
    if (session.startedTools.has(toolId)) {
      emit(session, { type: 'tool:input', sessionId: session.id, toolId, inputPreview: safeJsonPreview(input), description: stringValue(input.description) })
    } else {
      session.startedTools.add(toolId)
      emit(session, {
        type: 'tool:start',
        sessionId: session.id,
        toolId,
        name,
        label: name,
        inputPreview: safeJsonPreview(input),
        description: stringValue(input.description)
      })
    }
    if (EDIT_TOOLS.has(name)) makeDiffProposal(session, toolId, input)
  }

  const snapshot = textBlocks.join('')
  if (parentToolId) {
    emit(session, {
      type: 'process:event', sessionId: session.id, processId: parentToolId,
      title: '도구 · Agent', toolName: 'Agent', status: 'running',
      text: snapshot || stringValue(message.task_description)
    })
    return
  }
  if (snapshot) {
    rememberClaudeUsageSummary(session, snapshot)
    reconcileAssistantSnapshot(session, messageId, snapshot)
  }
  completeAssistant(session, messageId, stringValue(message.uuid))
  if (session.activeAssistantMessageId === messageId) session.activeAssistantMessageId = undefined
}

function handleUserMessage(session: AgentSession, message: Record<string, unknown>): void {
  const body = asRecord(message.message)
  const blocks = unknownArray(body?.content)
  for (const blockValue of blocks) {
    const block = asRecord(blockValue)
    if (!block || block.type !== 'tool_result') continue
    const toolId = stringValue(block.tool_use_id) ?? randomUUID()
    const result = asRecord(message.tool_use_result)
    // ponytail: scan the small session task map; index by tool ID if sessions accumulate many tasks.
    const taskEntry = Array.from(session.claudeTasks?.entries() ?? []).find(([, entry]) => entry.toolId === toolId)
    const task = taskEntry?.[1]
    if (result?.status === 'async_launched' || result?.status === 'remote_launched' || result?.isAsync === true || stringValue(result?.backgroundTaskId)) {
      const taskId = stringValue(result?.agentId) ?? stringValue(result?.taskId) ?? stringValue(result?.backgroundTaskId)
      if (taskEntry) handleClaudeTaskMessage(session, {
        subtype: 'task_updated', task_id: taskEntry[0], patch: { is_backgrounded: true }
      })
      else if (taskId && !session.claudeTasks?.has(taskId)) {
        handleClaudeTaskMessage(session, {
          subtype: 'task_started', task_id: taskId, tool_use_id: toolId,
          task_type: result?.backgroundTaskId ? 'local_bash' : 'local_agent', description: result?.description, is_backgrounded: true
        })
      }
      continue
    }
    // A background launch result ends the tool call; the task notification ends the work.
    if (task?.background && block.is_error !== true) continue
    if (taskEntry) handleClaudeTaskMessage(session, {
      subtype: 'task_updated', task_id: taskEntry[0], patch: { status: block.is_error === true ? 'failed' : 'completed' }
    })
    emit(session, {
      type: 'tool:done',
      sessionId: session.id,
      toolId,
      outputPreview: textPreview(block.content),
      isError: block.is_error === true
    })

    if (block.is_error !== true && result?.staged !== true && (result?.structuredPatch || result?.gitDiff)) {
      const gitDiff = asRecord(result.gitDiff)
      emit(session, {
        type: 'diff:applied',
        sessionId: session.id,
        proposalId: toolId,
        filePath:
          stringValue(result.filePath) ??
          stringValue(result.file_path) ??
          stringValue(gitDiff?.filename),
        oldString: stringValue(result.oldString) ?? stringValue(result.old_string),
        newString:
          stringValue(result.newString) ??
          stringValue(result.new_string) ??
          stringValue(result.content),
        structuredPatch: result.structuredPatch,
        gitDiff: result.gitDiff
      })
    }
  }
}

function handleStreamEvent(session: AgentSession, message: Record<string, unknown>): void {
  const event = asRecord(message.event)
  if (!event) return
  const eventType = event.type
  const eventMessage = asRecord(event.message)
  const messageId = activeAssistantOutputId(
    session,
    stringValue(eventMessage?.id) ?? stringValue(message.session_id) ?? 'streaming'
  )
  if (eventType === 'message_start') {
    session.activeAssistantMessageId = messageId
    startAssistant(session, messageId)
    if (!session.assistantText.has(messageId)) session.assistantText.set(messageId, '')
    return
  }
  if (eventType === 'message_stop') {
    completeAssistant(session, messageId)
    if (session.activeAssistantMessageId === messageId) session.activeAssistantMessageId = undefined
    return
  }
  if (eventType === 'content_block_start') {
    const block = asRecord(event.content_block)
    if (block?.type === 'text') {
      const text = stringValue(block.text)
      if (text) appendAssistantText(session, messageId, text)
    }
    if (block?.type === 'tool_use') {
      const toolId = stringValue(block.id) ?? randomUUID()
      const name = stringValue(block.name) ?? 'tool'
      const input = asRecord(block.input) ?? {}
      if (isAskUserQuestionTool(name)) {
        return
      }
      if (session.startedTools.has(toolId)) return
      session.startedTools.add(toolId)
      emit(session, {
        type: 'tool:start',
        sessionId: session.id,
        toolId,
        name,
        label: name,
        inputPreview: safeJsonPreview(input),
        description: stringValue(input.description)
      })
      if (EDIT_TOOLS.has(name)) makeDiffProposal(session, toolId, input)
    }
    return
  }
  if (eventType !== 'content_block_delta') return
  const delta = asRecord(event.delta)
  if (delta?.type !== 'text_delta') return
  const text = stringValue(delta.text)
  if (!text) return
  appendAssistantText(session, messageId, text)
}

function hasRunningClaudeTasks(session: AgentSession): boolean {
  if (session.claudeBackgroundTasks?.size) return true
  return Array.from(session.claudeTasks?.values() ?? []).some((task) =>
    (task.status === 'running' || task.status === 'paused') && (!task.background || !session.claudeBackgroundTasks)
  )
}

function handleClaudeTaskMessage(session: AgentSession, message: Record<string, unknown>): boolean {
  const subtype = stringValue(message.subtype)
  if (!['task_started', 'task_progress', 'task_notification', 'task_updated'].includes(subtype ?? '')) return false
  const taskId = stringValue(message.task_id)
  if (!taskId || message.skip_transcript === true) return true
  session.claudeTasks ??= new Map()
  const previous = session.claudeTasks.get(taskId)
  const patch = asRecord(message.patch)
  if (subtype === 'task_updated' && !previous) return true
  const rawStatus = stringValue(patch?.status) ?? stringValue(message.status)
  const status = rawStatus === 'completed' ? 'done'
    : rawStatus === 'failed' ? 'error'
      : rawStatus === 'stopped' || rawStatus === 'killed' ? 'cancelled'
        : rawStatus === 'paused' ? 'paused'
          : rawStatus === 'running' || rawStatus === 'pending' || subtype === 'task_started' ? 'running'
            : previous?.status ?? 'running'
  const task: ClaudeTask = {
    toolId: previous?.toolId ?? stringValue(message.tool_use_id) ?? `claude-task:${taskId}`,
    name: previous?.name ?? (message.task_type === 'local_agent' || message.task_type === 'remote_agent' || message.subagent_type
      ? 'Agent' : message.task_type === 'local_bash' ? 'Bash' : undefined),
    status,
    background: typeof patch?.is_backgrounded === 'boolean' ? patch.is_backgrounded
      : typeof message.is_backgrounded === 'boolean' ? message.is_backgrounded : previous?.background ?? false
  }
  session.claudeTasks.set(taskId, task)
  // Individual events are newer than the last full background snapshot.
  if (task.background && (status === 'running' || status === 'paused')) session.claudeBackgroundTasks?.add(taskId)
  else session.claudeBackgroundTasks?.delete(taskId)
  emit(session, {
    type: 'process:event', sessionId: session.id, processId: task.toolId,
    title: task.name ? `도구 · ${task.name}` : '백그라운드 작업', toolName: task.name,
    text: stringValue(patch?.error) ?? stringValue(message.summary) ?? stringValue(patch?.description) ?? stringValue(message.description),
    elapsedMs: numberValue(asRecord(message.usage)?.duration_ms),
    status
  })
  emitCurrentSessionStatus(session)
  return true
}

function flushSessionPromptMeta(session: AgentSession, mtime?: number): void {
  if (!session.resumeSessionId || typeof rememberSessionMeta !== 'function') return
  const promptAt = session.lastPromptAt
  if (!promptAt && !mtime) return
  if (promptAt && session.recordedPromptAt === promptAt && !mtime) return
  if (promptAt) session.recordedPromptAt = promptAt
  void rememberSessionMeta({
    sessionId: session.resumeSessionId,
    provider: session.provider,
    cwd: session.cwd,
    ...(promptAt ? { lastPromptAt: promptAt } : {}),
    mtime: mtime ?? promptAt ?? Date.now(),
    ssh: session.source === 'ssh' ? session.ssh : undefined
  }).catch(() => {})
}

function handleSystemMessage(session: AgentSession, message: Record<string, unknown>): void {
  if (handleClaudeTaskMessage(session, message)) return
  const subtype = message.subtype
  if (subtype === 'background_tasks_changed') {
    const tasks = unknownArray(message.tasks).map(asRecord)
    session.claudeBackgroundTasks = new Set(tasks.map((task) => stringValue(task?.task_id)).filter((id): id is string => Boolean(id)))
    emitProcessEvent(session, 'claude-background-tasks', '백그라운드 작업',
      tasks.map((task) => stringValue(task?.description)).filter(Boolean).join('\n'),
      session.claudeBackgroundTasks.size > 0 ? 'running' : 'done')
    emitCurrentSessionStatus(session)
    return
  }
  if (subtype === 'init') {
    const claudeSessionId = stringValue(message.session_id)
    if (claudeSessionId) {
      session.resumeSessionId = claudeSessionId
      session.freshSession = undefined
      if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session)
    }
    const slashCommands = normalizeAgentSlashCommands(message.slash_commands)
    if (slashCommands.length > 0) session.slashCommands = slashCommands
    emit(session, {
      type: 'session:init',
      sessionId: session.id,
      title: session.title,
      cwd: stringValue(message.cwd) ?? session.cwd,
      source: session.source,
      ...(slashCommands.length > 0 ? { slashCommands } : {})
    })
    return
  }
  if (subtype === 'commands_changed') {
    const commands = normalizeAgentSlashCommands(message.commands)
    session.slashCommands = commands
    emit(session, { type: 'session:commands', sessionId: session.id, commands })
    return
  }
  if (subtype === 'status') {
    const status = message.status === 'requesting' || message.status === 'compacting' ? 'working' : 'idle'
    if (status === 'idle') {
      emitCurrentSessionStatus(session)
      return
    }
    emit(session, { type: 'status', sessionId: session.id, status })
    if (message.status === 'compacting') {
      emitProcessEvent(session, stringValue(message.uuid) ?? 'status-compacting', '컨텍스트 압축', undefined, 'running')
    }
    return
  }
  if (subtype === 'permission_denied') {
    const requestId = stringValue(message.tool_use_id) ?? randomUUID()
    emit(session, { type: 'permission:resolved', sessionId: session.id, requestId, decision: 'reject' })
    emitProcessEvent(
      session,
      requestId,
      '권한 거절',
      stringValue(message.decision_reason) ?? stringValue(message.message),
      'denied'
    )
    return
  }
  if (subtype === 'local_command_output') {
    const text = stringValue(message.content)
    if (text) {
      rememberClaudeUsageSummary(session, text)
      reconcileAssistantSnapshot(session, activeAssistantOutputId(session, stringValue(message.uuid)), text)
    }
    return
  }
  if (subtype === 'hook_started') {
    emitProcessEvent(
      session,
      stringValue(message.hook_id) ?? stringValue(message.uuid) ?? randomUUID(),
      `Hook · ${stringValue(message.hook_name) ?? 'hook'}`,
      stringValue(message.hook_event),
      'running'
    )
    return
  }
  if (subtype === 'hook_progress' || subtype === 'hook_response') {
    emitProcessEvent(
      session,
      stringValue(message.hook_id) ?? stringValue(message.uuid) ?? randomUUID(),
      `Hook · ${stringValue(message.hook_name) ?? 'hook'}`,
      stringValue(message.output) ?? stringValue(message.stdout) ?? stringValue(message.stderr),
      stringValue(message.outcome) ?? 'running'
    )
    return
  }
  if (subtype === 'api_retry') {
    emitProcessEvent(
      session,
      stringValue(message.uuid) ?? randomUUID(),
      'API 재시도',
      stringValue(message.error),
      `retry ${String(message.attempt ?? '?')}/${String(message.max_retries ?? '?')}`
    )
    return
  }
  if (subtype === 'plugin_install') {
    emitProcessEvent(
      session,
      `plugin-${stringValue(message.name) ?? stringValue(message.uuid) ?? 'install'}`,
      '플러그인',
      stringValue(message.name) ?? stringValue(message.error),
      stringValue(message.status)
    )
    return
  }
  if (subtype === 'notification') {
    emitProcessEvent(
      session,
      stringValue(message.uuid) ?? randomUUID(),
      stringValue(message.key) ?? '알림',
      stringValue(message.text),
      stringValue(message.priority)
    )
  }
}

// 작업일지에 세션 비용을 보이도록 턴마다 결과의 금액을 날짜별로 더해 둔다. 한 턴이 query 하나다.
function recordTurnCost(session: AgentSession, message: Record<string, unknown>): void {
  const usd = numberValue(message.total_cost_usd) ?? costUsdFromModelUsage(message.modelUsage)
  if (!usd || usd <= 0 || !session.resumeSessionId) return
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  void rememberSessionMeta({
    sessionId: session.resumeSessionId,
    provider: session.provider,
    cwd: session.cwd,
    costDelta: { date, usd },
    ssh: session.source === 'ssh' ? session.ssh : undefined
  }).catch(() => {})
}

function handleResultMessage(session: AgentSession, message: Record<string, unknown>): void {
  const subtype = stringValue(message.subtype)
  const isError = message.is_error === true || subtype !== 'success'
  rememberClaudeUsageSummary(session, stringValue(message.result))
  accumulateResultUsage(session, message)
  recordTurnCost(session, message)
  if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session, Date.now())
  if (session.pendingDepartment) void flushPendingDepartment(session).catch(() => {})
  if (Array.isArray(message.permission_denials)) {
    for (const denialValue of message.permission_denials) {
      const denial = asRecord(denialValue)
      const toolUseId = stringValue(denial?.tool_use_id)
      const toolName = stringValue(denial?.tool_name)
      const input = asRecord(denial?.tool_input)
      if (!toolUseId || !toolName || !input) continue
      emit(session, { type: 'permission:resolved', sessionId: session.id, requestId: toolUseId, decision: 'reject' })
      if (EDIT_TOOLS.has(toolName)) makeDiffProposal(session, toolUseId, input)
    }
  }
  emit(session, {
    type: 'status',
    sessionId: session.id,
    status: isError ? 'error' : hasRunningClaudeTasks(session) ? 'working' : 'done'
  })
  if (!isError) {
    session.turnCount = (session.turnCount ?? 0) + 1
    maybeGenerateSessionTitle(session)
    scheduleWorkSummary(session)
  }
  if (isError) {
    emit(session, {
      type: 'error',
      sessionId: session.id,
      message: stringValue(message.result)
        || (Array.isArray(message.errors) ? message.errors.filter(line => typeof line === 'string').join('\n') : '')
        || `Claude 종료 상태: ${subtype ?? 'unknown'}`,
      recoverable: true
    })
  }
}

// SDK 세션은 CLI(TUI)와 달리 transcript에 ai-title을 남기지 않는다.
// 첫 턴이 끝나면 대화 맥락(요청+답변)으로 제목을 생성해 세션 인덱스에 저장하고,
// 대화가 쌓인 뒤(6턴) 한 번 더 다듬는다. 실패해도 기존 제목 폴백으로 동작한다.
const TITLE_REFRESH_TURN = 6
const TITLE_GEN_MODEL = 'claude-haiku-4-5-20251001'
const TITLE_GEN_TIMEOUT_MS = 45_000

function clipForTitlePrompt(text: string | undefined, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function sanitizeGeneratedTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const line = raw
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!line) return undefined
  const title = line
    .replace(/^제목\s*[:：]\s*/, '')
    .replace(/^["'“”`*#\s]+|["'“”`*.\s]+$/g, '')
    .trim()
  if (!title || title.length > 60) return undefined
  return title.length > 40 ? `${title.slice(0, 40)}…` : title
}

function maybeGenerateSessionTitle(session: AgentSession): void {
  // 제목 생성은 로컬 SDK로 하므로 SSH 세션에도 가능 — 생성한 제목은 세션 인덱스에
  // ssh 키로 저장돼 원격 인덱스 동기화로 다른 기기에서도 보인다.
  if (session.provider !== 'claude') return
  if (session.source === 'ssh' && !session.ssh) return
  if (session.titleGenRunning || !session.firstUserText) return
  const turns = session.turnCount ?? 0
  const due =
    session.titleGeneratedAtTurn === undefined
      ? turns >= 1
      : session.titleGeneratedAtTurn < TITLE_REFRESH_TURN && turns >= TITLE_REFRESH_TURN
  if (!due) return
  session.titleGenRunning = true
  void generateSessionTitle(session)
    .catch(() => {
      /* 제목 생성은 부가 기능 — 실패 시 첫 메시지 기반 폴백 제목이 유지된다. */
    })
    .finally(() => {
      session.titleGenRunning = false
    })
}

// 제목·요약 같은 짧은 보조 질의. 대화가 실제로 쓰는 로그인으로 돌린다: SSH 세션은 그 서버의 Claude,
// 로컬 세션은 이 컴퓨터의 Claude. 세션 기록을 남기지 않아 작업일지·세션 목록에 섞이지 않는다.
// 로그인이 안 되면 매 턴 실패를 반복하지 않도록 한동안 다시 시도하지 않는다.
const SIDE_QUERY_AUTH_BACKOFF_MS = 30 * 60_000
const SIDE_QUERY_SYSTEM_PROMPT = 'You write short Korean titles and progress summaries for a law office app. Follow the requested format exactly.'
const sideQueryAuthFailedAt = new Map<string, number>()

type SideQueryOutcome = { text?: string; authFailed?: boolean }

function sideQueryKey(session: AgentSession): string {
  return session.source === 'ssh' && session.ssh ? `ssh:${session.ssh.user}@${session.ssh.host}:${session.ssh.port ?? 22}` : 'local'
}

async function runSideQuery(session: AgentSession, prompt: string): Promise<string | undefined> {
  const key = sideQueryKey(session)
  const failedAt = sideQueryAuthFailedAt.get(key)
  if (failedAt !== undefined && Date.now() - failedAt < SIDE_QUERY_AUTH_BACKOFF_MS) return undefined
  const outcome = session.source === 'ssh' && session.ssh ? await remoteSideQuery(session.ssh, prompt) : await localSideQuery(prompt)
  if (outcome.authFailed) sideQueryAuthFailedAt.set(key, Date.now())
  else if (outcome.text !== undefined) sideQueryAuthFailedAt.delete(key)
  return outcome.text
}

async function localSideQuery(prompt: string): Promise<SideQueryOutcome> {
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), TITLE_GEN_TIMEOUT_MS)
  try {
    const response = query({
      prompt,
      options: {
        abortController,
        cwd: tmpdir(),
        model: TITLE_GEN_MODEL,
        maxTurns: 1,
        tools: [],
        allowedTools: [],
        persistSession: false,
        pathToClaudeCodeExecutable: packagedClaudeAgentSdkExecutable(),
        env: cleanEnv()
      }
    })
    const outcome: SideQueryOutcome = {}
    for await (const sdkMessage of response) {
      const message = asRecord(sdkMessage)
      if (message?.type === 'assistant' && message.error === 'authentication_failed') outcome.authFailed = true
      if (message?.type !== 'result') continue
      const result = stringValue(message.result)
      if (message.is_error === true || message.subtype !== 'success') {
        if (isAuthFailureOutput(result ?? '')) outcome.authFailed = true
      } else outcome.text = result
    }
    return outcome
  } finally {
    clearTimeout(timer)
  }
}

function remoteClaudeSideQueryCommand(): string {
  const inner = [
    REMOTE_FALLBACK_PATH,
    unsetClaudeAuthEnvCommand(),
    'cd "${TMPDIR:-/tmp}" || exit',
    'claude_bin=$(command -v claude 2>/dev/null || true)',
    'if [ -z "$claude_bin" ]; then echo "claude command not found on remote PATH" >&2; exit 127; fi',
    // 서버 Claude는 사용자 설정(MCP·스킬·플러그인)을 다 읽으면 한 줄 질문도 수십만 토큰이 된다. 도구·MCP·스킬을 끄고
    // 짧은 시스템 프롬프트만 둔다. --bare는 OAuth 로그인을 읽지 않으므로 쓰지 않는다.
    `exec "$claude_bin" -p --output-format json --no-session-persistence --model ${shq(TITLE_GEN_MODEL)} --tools '' --strict-mcp-config --disable-slash-commands --exclude-dynamic-system-prompt-sections --system-prompt ${shq(SIDE_QUERY_SYSTEM_PROMPT)}`
  ].join('; ')
  return `exec $SHELL -ilc ${shq(inner)}`
}

// 서버에서 한 번 묻고 JSON 결과 하나를 받는다. 질문은 표준 입력으로 넘겨 따옴표 처리를 피한다.
export function parseSideQueryOutput(stdout: string, stderr: string): SideQueryOutcome {
  const line = stdout.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'))
  if (line) {
    try {
      const parsed = asRecord(JSON.parse(line))
      const result = stringValue(parsed?.result)
      if (parsed?.is_error === true || (parsed?.subtype !== undefined && parsed.subtype !== 'success')) {
        return isAuthFailureOutput(result ?? '') ? { authFailed: true } : {}
      }
      return { text: result }
    } catch {
      /* 아래에서 출력 전체로 판단한다. */
    }
  }
  return isAuthFailureOutput(stdout + '\n' + stderr) ? { authFailed: true } : {}
}

function remoteSideQuery(ssh: AgentSshConn, prompt: string): Promise<SideQueryOutcome> {
  return new Promise((resolve) => {
    let proc: ChildProcessWithoutNullStreams
    try {
      proc = spawn(sshBin, [...sshArgs(ssh), remoteClaudeSideQueryCommand()], { windowsHide: true, env: cleanEnv() })
    } catch {
      resolve({})
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => proc.kill(), TITLE_GEN_TIMEOUT_MS)
    proc.stdout.on('data', (chunk: Buffer) => { if (stdout.length < 1_000_000) stdout += chunk.toString('utf8') })
    proc.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 100_000) stderr += chunk.toString('utf8') })
    proc.on('error', () => { clearTimeout(timer); resolve({}) })
    proc.on('close', () => { clearTimeout(timer); resolve(parseSideQueryOutput(stdout, stderr)) })
    proc.stdin.on('error', () => {})
    proc.stdin.end(prompt)
  })
}

async function generateSessionTitle(session: AgentSession): Promise<void> {
  const assistantText =
    session.assistantText.get(session.turnAssistantMessageId ?? '') ??
    session.assistantText.get(session.activeAssistantMessageId ?? '')
  const parts = [
    '아래 대화에 붙일 간결한 한국어 제목을 지어줘.',
    '- 8~20자, 명사형으로 끝맺기 (예: "대여금 준비서면 쟁점 정리", "임차권등기 신청서 초안 작성")',
    '- 대화의 핵심 목적·대상 문서·쟁점이 드러나게. 인사말이나 도구 이름은 제외.',
    '- 출력은 제목 한 줄만. 따옴표·마침표 없이.',
    '',
    `[작업 폴더] ${basename(session.cwd)}`,
    session.title ? `[탭 이름] ${clipForTitlePrompt(session.title, 80)}` : '',
    '',
    `[첫 요청] ${clipForTitlePrompt(session.firstUserText, 600)}`,
    session.lastUserText && session.lastUserText !== session.firstUserText
      ? `[최근 요청] ${clipForTitlePrompt(session.lastUserText, 400)}`
      : '',
    assistantText ? `[답변 발췌] ${clipForTitlePrompt(assistantText, 1200)}` : ''
  ].filter(Boolean)

  const title = sanitizeGeneratedTitle(await runSideQuery(session, parts.join('\n')))
  if (!title) return
  session.generatedTitle = title
  session.titleGeneratedAtTurn = session.turnCount ?? 1
  if (session.resumeSessionId) {
    await rememberSessionMeta({
      sessionId: session.resumeSessionId,
      provider: session.provider,
      cwd: session.cwd,
      generatedTitle: title,
      ssh: session.source === 'ssh' ? session.ssh : undefined
    })
  }
}

// 사건 대시보드용 "한 일/다음" 요약. 제목 생성과 같은 인프라를 쓰되,
// 연속 지시 중에는 디바운스로 미루고 사용자가 손을 뗀 뒤 1회만 생성한다.
// 탭이 닫힐 때는 타이머를 기다리지 않고 즉시 플러시한다.
const WORK_SUMMARY_DEBOUNCE_MS = 90_000

function sanitizeWorkSummary(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 2 || !/^한 일\s*[:：]/.test(lines[0])) return undefined
  const text = lines.join(' · ')
  return text.length > 150 ? undefined : text
}

function scheduleWorkSummary(session: AgentSession): void {
  if (session.provider !== 'claude') return
  if (session.source === 'ssh' && !session.ssh) return
  if (!session.firstUserText) return
  if (session.workSummaryTimer) clearTimeout(session.workSummaryTimer)
  session.workSummaryTimer = setTimeout(() => {
    session.workSummaryTimer = undefined
    flushWorkSummary(session)
  }, WORK_SUMMARY_DEBOUNCE_MS)
}

function flushWorkSummary(session: AgentSession): void {
  if (session.provider !== 'claude') return
  if (session.source === 'ssh' && !session.ssh) return
  const turns = session.turnCount ?? 0
  if (turns < 1 || !session.firstUserText || !session.resumeSessionId) return
  if (session.workSummaryRunning || session.workSummaryAtTurn === turns) return
  session.workSummaryRunning = true
  void generateWorkSummary(session, turns)
    .catch(() => {
      /* 요약은 부가 기능 — 실패해도 세션 제목만으로 대시보드가 동작한다. */
    })
    .finally(() => {
      session.workSummaryRunning = false
    })
}

async function generateWorkSummary(session: AgentSession, turns: number): Promise<void> {
  const assistantText =
    session.assistantText.get(session.turnAssistantMessageId ?? '') ??
    session.assistantText.get(session.activeAssistantMessageId ?? '')
  // 사람이 부서를 정하지 않은 세션이면 같은 호출에서 부서도 추천받는다(추가 호출 없음).
  // 부서 규칙 모듈은 요약을 만들 때만 읽는다.
  const { isHumanDepartment, parseDepartmentLine } = await import('../workLogData')
  const current = session.resumeSessionId
    ? await sessionDepartment(session.resumeSessionId, session.source === 'ssh' ? session.ssh : undefined).catch(() => ({}) as SessionDepartment)
    : {}
  const teams = isHumanDepartment(current.departmentSource) ? [] : await sessionTeams(session).catch(() => [])
  const parts = [
    '아래 법률사무 에이전트 대화의 진행 상황을 요약해줘.',
    teams.length ? '- 정확히 세 줄로만 출력:' : '- 정확히 두 줄로만 출력:',
    '한 일: <이번 세션에서 완료한 작업, 30자 내>',
    '다음: <남은 일이나 다음 단계, 없으면 "없음", 30자 내>',
    teams.length ? '부서: <아래 부서 목록 중 이 대화의 일에 맞는 부서 이름 하나, 맞는 부서가 없으면 "없음"> · <고른 이유, 20자 내>' : '',
    '- 명사형으로 간결하게. 따옴표·머리기호 없이.',
    '',
    `[작업 폴더] ${basename(session.cwd)}`,
    session.title ? `[탭 이름] ${clipForTitlePrompt(session.title, 80)}` : '',
    '',
    `[첫 요청] ${clipForTitlePrompt(session.firstUserText, 600)}`,
    session.lastUserText && session.lastUserText !== session.firstUserText
      ? `[최근 요청] ${clipForTitlePrompt(session.lastUserText, 400)}`
      : '',
    assistantText ? `[답변 발췌] ${clipForTitlePrompt(assistantText, 1200)}` : '',
    ...(teams.length ? ['', '[부서 목록]', ...teams.map((team) => `- ${team.name}: ${clipForTitlePrompt(team.description || '(설명 없음)', 160)}`)] : [])
  ].filter(Boolean)

  const raw = await runSideQuery(session, parts.join('\n'))
  const lines = (raw ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  const departmentLine = lines.find((l) => /^부서\s*[:：]/.test(l))
  const summary = sanitizeWorkSummary(lines.filter((l) => l !== departmentLine).join('\n'))
  if (!summary || !session.resumeSessionId) return
  const suggested = teams.length ? parseDepartmentLine(departmentLine, teams.map((team) => team.name)) : undefined
  session.workSummaryAtTurn = turns
  await rememberSessionMeta({
    sessionId: session.resumeSessionId,
    provider: session.provider,
    cwd: session.cwd,
    workSummary: summary,
    workSummaryAt: Date.now(),
    workSummaryAtTurn: turns,
    ...(suggested ?? {}),
    ssh: session.source === 'ssh' ? session.ssh : undefined
  })
}

// 이 세션이 쓰는 사무소의 부서: 로컬 대화는 이 컴퓨터, SSH 대화는 그 서버의 부서. 잠시 캐시한다.
const SESSION_TEAMS_TTL_MS = 5 * 60_000
type CachedDepartmentTeam = import('../../shared/workBoard').BoardTeam
const sessionTeamsCache = new Map<string, { at: number; teams: CachedDepartmentTeam[] }>()

export function clearSessionDepartmentsCache(): void {
  sessionTeamsCache.clear()
}

async function sessionTeams(session: AgentSession): Promise<CachedDepartmentTeam[]> {
  const key = sideQueryKey(session)
  const cached = sessionTeamsCache.get(key)
  if (cached && Date.now() - cached.at < SESSION_TEAMS_TTL_MS) return cached.teams
  let workspace = session.cwd
  if (session.source === 'ssh') {
    const ssh = session.ssh
    if (!ssh) return []
    const { getSettings } = await import('../settings')
    const profile = (await getSettings()).sshProfiles?.find(
      (p) => p.host === ssh.host && p.user === ssh.user && (p.port ?? 22) === (ssh.port ?? 22)
    )
    if (!profile) return []
    workspace = `ssh://${profile.id}/`
  }
  const { Departments } = await import('../departments')
  const teams = await (await Departments.forWorkspace(workspace)).teams()
  sessionTeamsCache.set(key, { at: Date.now(), teams })
  return teams
}

function isDepartmentReadOnlyToolAllowed(
  tools: AgentSession['activeDepartmentTools'],
  toolName: string
): boolean {
  if (!tools) return false
  if ((tools['korean-law'] ?? 'allow') === 'allow' && /^mcp__(?:plugin_korean[-_]law_)?korean[-_]law__/i.test(toolName)) return true
  if ((tools['legal-books'] ?? 'allow') === 'allow' && /^(?:mcp__[^_]+__)?legal_books_search$/i.test(toolName)) return true
  if ((tools.lbox ?? 'allow') === 'allow' && /^(?:mcp__[^_]+__)?lbox_(?:search|fetch)$/i.test(toolName)) return true
  return false
}

async function resolveActiveSessionDepartment(session: AgentSession): Promise<CachedDepartmentTeam | undefined> {
  const current = session.pendingDepartment ?? (session.resumeSessionId
    ? await sessionDepartment(session.resumeSessionId, session.source === 'ssh' ? session.ssh : undefined).catch(() => ({}) as SessionDepartment)
    : undefined)
  if (!current || (current.departmentSource !== 'direct' && current.departmentSource !== 'confirmed') || !current.department) {
    return undefined
  }
  const teams = await sessionTeams(session).catch(() => [])
  return teams.find((team) => team.name === current.department)
}

async function activeSessionDepartmentContext(session: AgentSession): Promise<{ prompt?: string; tools?: CachedDepartmentTeam['tools'] }> {
  const team = await resolveActiveSessionDepartment(session)
  if (!team) return {}
  const { boardDepartmentTools, departmentAllowsTool, effectiveDepartmentPermission } = await import('../../shared/workBoard')
  const permission = effectiveDepartmentPermission(team)
  const effectiveTools: NonNullable<CachedDepartmentTeam['tools']> = {
    'korean-law': departmentAllowsTool(team, 'korean-law'),
    'legal-books': departmentAllowsTool(team, 'legal-books'),
    lbox: departmentAllowsTool(team, 'lbox')
  }
  const allowedReadTools = boardDepartmentTools
    .filter((tool) => tool.readOnly && effectiveTools[tool.key] === 'allow')
    .map((tool) => tool.label)
  const lines = [
    `<legal-terminal-department name="${team.name.replace(/"/g, '&quot;')}">`,
    `현재 대화는 「${team.name}」 부서 기준으로 수행됩니다.`
  ]
  if (team.description) lines.push(`부서 업무 범위: ${team.description}`)
  if (permission === 'readonly') {
    lines.push('실행 권한: 읽기 · 초안만 (기존 파일 수정 및 외부 명령 실행을 피하고 조회·초안 중심으로 응답하세요.)')
  }
  if (team.rules?.trim()) lines.push('', '## 부서 규칙 (반드시 준수)', team.rules.trim())
  if (allowedReadTools.length) {
    lines.push('', `사용 가능한 조회 도구: ${allowedReadTools.join(', ')} — 법령·판례 등 근거는 확인한 출처와 함께 인용하세요.`)
  }
  lines.push('</legal-terminal-department>')
  return { prompt: lines.join('\n'), tools: effectiveTools }
}

// 입력창의 부서 선택: 이 세션이 쓰는 사무소의 부서 목록과 지금 적용 중인 부서.
async function listSessionDepartments(sessionId: string): Promise<{
  ok: boolean
  teams?: {
    name: string
    color: string
    description?: string
    mode?: 'single' | 'team'
    hasRules?: boolean
    allowedTools?: string[]
    defaultModel?: string
  }[]
  current?: SessionDepartment
  error?: string
}> {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: '세션을 찾을 수 없습니다.' }
  try {
    const { boardDepartmentTools, effectiveDepartmentMode } = await import('../../shared/workBoard')
    const fullTeams = await sessionTeams(session)
    const teams = fullTeams.map((team) => ({
      name: team.name,
      color: team.color,
      description: team.description,
      mode: effectiveDepartmentMode(team),
      hasRules: Boolean(team.rules?.trim()),
      allowedTools: boardDepartmentTools.filter((tool) => team.tools?.[tool.key] === 'allow').map((tool) => tool.label),
      ...(team.defaultModel ? { defaultModel: team.defaultModel } : {})
    }))
    const current = session.pendingDepartment ?? (session.resumeSessionId
      ? await sessionDepartment(session.resumeSessionId, session.source === 'ssh' ? session.ssh : undefined)
      : {})
    return { ok: true, teams, current }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// 입력창에서 부서를 고르면 작업일지 분류와 함께 다음 턴부터 부서 규칙·허용 도구 정책이 대화에 적용된다.
async function setSessionDepartmentFromComposer(sessionId: string, department?: string): Promise<{ ok: boolean; error?: string }> {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: '세션을 찾을 수 없습니다.' }
  const choice: SessionDepartment = department?.trim()
    ? { department: department.trim(), departmentSource: 'direct' }
    : { departmentSource: 'none', departmentReason: '직접 지정' }
  session.pendingDepartment = choice
  const activeTeam = await resolveActiveSessionDepartment(session).catch(() => undefined)
  session.activeDepartmentTools = activeTeam?.tools
  return flushPendingDepartment(session)
}

async function flushPendingDepartment(session: AgentSession): Promise<{ ok: boolean; error?: string }> {
  const choice = session.pendingDepartment
  if (!choice || !session.resumeSessionId) return { ok: true }
  const saved = await rememberSessionMeta({
    sessionId: session.resumeSessionId,
    provider: session.provider,
    cwd: session.cwd,
    ...choice,
    ssh: session.source === 'ssh' ? session.ssh : undefined
  })
  if (saved.ok && session.pendingDepartment === choice) session.pendingDepartment = undefined
  return saved
}

function handleSdkMessage(session: AgentSession, sdkMessage: unknown): void {
  emit(session, { type: 'raw', sessionId: session.id, message: sdkMessage })
  const message = asRecord(sdkMessage)
  if (!message) return
  if (message.type === 'assistant' || message.type === 'user' || message.type === 'stream_event' ||
    (message.type === 'result' && message.subtype === 'success' && message.is_error !== true)) {
    session.claudeFreshConversation = false
  }

  const authError = message.type === 'assistant' || message.type === 'auth_status'
    ? stringValue(message.error)
    : message.type === 'result' && (message.is_error === true || message.subtype !== 'success')
      ? [stringValue(message.result), ...(Array.isArray(message.errors) ? message.errors.filter(line => typeof line === 'string') : [])].filter(Boolean).join('\n')
      : undefined
  if (authError && isAuthFailureOutput(authError)) emitAuthStatus(session, 'unauthenticated', authError)

  const parentToolId = stringValue(message.parent_tool_use_id)
  if (parentToolId && message.type === 'stream_event') return

  if (message.type === 'system') handleSystemMessage(session, message)
  else if (message.type === 'assistant') handleAssistantMessage(session, message)
  else if (message.type === 'user') handleUserMessage(session, message)
  else if (message.type === 'stream_event') handleStreamEvent(session, message)
  else if (message.type === 'result') handleResultMessage(session, message)
  else if (message.type === 'tool_progress') {
    emit(session, {
      type: 'process:event', sessionId: session.id,
      processId: stringValue(message.tool_use_id) ?? stringValue(message.uuid) ?? randomUUID(),
      title: `도구 · ${stringValue(message.tool_name) ?? 'tool'}`,
      toolName: stringValue(message.tool_name),
      elapsedMs: (numberValue(message.elapsed_time_seconds) ?? 0) * 1000,
      status: 'running'
    })
  } else if (message.type === 'tool_use_summary') {
    emitProcessEvent(session, stringValue(message.uuid) ?? randomUUID(), '도구 요약', stringValue(message.summary), 'done')
  } else if (message.type === 'auth_status') {
    const output = Array.isArray(message.output) ? message.output.filter((line) => typeof line === 'string').join('\n') : ''
    emitProcessEvent(
      session,
      stringValue(message.uuid) ?? randomUUID(),
      'Claude 인증',
      stringValue(message.error) ?? output,
      message.isAuthenticating ? 'running' : 'done'
    )
  } else if (message.type === 'rate_limit_event') {
    const info = asRecord(message.rate_limit_info)
    const rateLimit = rememberRateLimitUsage(session, info)
    emitProcessEvent(
      session,
      stringValue(message.uuid) ?? randomUUID(),
      'Rate limit',
      stringValue(info?.status),
      rateLimit?.status
    )
  } else if (message.type === 'prompt_suggestion') {
    emitProcessEvent(session, stringValue(message.uuid) ?? randomUUID(), '다음 프롬프트 제안', stringValue(message.suggestion))
  }
}

function codexApprovalPolicy(mode: AgentPermissionMode): string {
  return mode === 'bypassPermissions' || mode === 'dontAsk' ? 'never' : 'on-request'
}

function codexSandboxMode(mode: AgentPermissionMode): string {
  return mode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write'
}

function codexSandboxPolicy(mode: AgentPermissionMode, cwd: string): Record<string, unknown> {
  if (mode === 'bypassPermissions') return { type: 'dangerFullAccess' }
  return {
    type: 'workspaceWrite',
    writableRoots: [cwd],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  }
}

function codexSend(session: AgentSession, message: Record<string, unknown>): void {
  const proc = session.codexProcess
  if (!proc || proc.stdin.destroyed || proc.stdin.writableEnded) {
    throw new Error('Codex app-server가 실행 중이 아닙니다.')
  }
  proc.stdin.write(`${JSON.stringify(message)}\n`)
}

function codexNotify(session: AgentSession, method: string, params?: unknown): void {
  codexSend(session, params === undefined ? { method } : { method, params })
}

function codexRequest(
  session: AgentSession,
  method: string,
  params?: unknown,
  timeoutMs?: number
): Promise<unknown> {
  const id = (session.codexRequestSeq ?? 0) + 1
  session.codexRequestSeq = id
  if (!session.codexPending) session.codexPending = new Map()
  return new Promise((resolve, reject) => {
    let settled = false
    const timer =
      typeof timeoutMs === 'number' && timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            session.codexPending?.delete(id)
            if (!session.running && session.codexProcess && !session.codexExecutionProtected) {
              const hung = session.codexProcess
              session.codexProcess = undefined
              session.codexInitialized = false
              session.codexThreadReady = false
              hung.kill()
            }
            reject(new Error(`Codex 요청(${method}) 시간이 초과되었습니다.`))
          }, timeoutMs)
        : undefined
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
    }
    session.codexPending!.set(id, {
      resolve: (value) => done(() => resolve(value)),
      reject: (error) => done(() => reject(error)),
      method
    })
    try {
      codexSend(session, params === undefined ? { id, method } : { id, method, params })
    } catch (error) {
      session.codexPending!.delete(id)
      done(() => reject(error instanceof Error ? error : new Error(String(error))))
    }
  })
}

function codexRespond(session: AgentSession, id: unknown, result: unknown): void {
  if (typeof id !== 'number' && typeof id !== 'string') return
  codexSend(session, { id, result })
}

function codexRespondError(session: AgentSession, id: unknown, message: string): void {
  if (typeof id !== 'number' && typeof id !== 'string') return
  codexSend(session, { id, error: { code: -32000, message } })
}

function rejectCodexPending(session: AgentSession, error: Error): void {
  for (const pending of session.codexPending?.values() ?? []) pending.reject(error)
  session.codexPending?.clear()
  session.codexTurnWaiter?.reject(error)
  session.codexTurnWaiter = undefined
}

function codexMaybeModel(session: AgentSession, includeEffort = false): Record<string, unknown> {
  return {
    ...(session.model ? { model: session.model } : {}),
    ...(includeEffort && session.reasoningEffort ? { effort: session.reasoningEffort } : {})
  }
}

function startCodexProcess(
  session: AgentSession,
  protectExecution = false,
  restoring?: RemoteAgentRunInfo,
  direct = false
): void {
  if (projectWorkspaceUpdating(session)) throw new Error(PROJECT_WORKSPACE_UPDATING)
  if (session.codexProcess) {
    if (protectExecution && !session.codexExecutionProtected) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
    return
  }
  const localEnv = { ...cleanEnv(), ...(session.managedMcp ? { [MANAGED_MCP_ENV]: session.managedMcp.token } : {}), ...(session.projectMcp ? { [PROJECT_MCP_ENV]: projectMcpToken(session.projectMcp) } : {}) }
  const localSpec =
    session.source === 'ssh' && session.ssh
      ? undefined
      : localCodexSpawnSpec(['app-server'], {
          env: localEnv,
          executionArgs: protectExecution && process.platform !== 'win32' ? agentExecutionArgs(session) : undefined
        })
  const proc: AgentProcess =
    session.source === 'ssh' && session.ssh
      ? protectExecution && session.remoteRunMetadata
        ? new RemoteAgentTransport({ ...remoteOptions(session),
            ...(restoring ? { runId: restoring.runId } : { command: remoteCodexCommand(session, true), metadata: session.remoteRunMetadata }) })
        : spawn(sshBin, [...sshArgs(session.ssh, { usage: 'interactive' }), remoteCodexCommand(session, protectExecution, direct)], {
          windowsHide: true,
          env: cleanEnv()
        })
      : spawn(localSpec!.command, localSpec!.args, {
          cwd: session.cwd,
          windowsHide: true,
          ...(localSpec!.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          env: localEnv
        })
  session.codexProcess = proc
  session.codexInitialized = false
  session.codexExecutionProtected = protectExecution
  session.codexThreadReady = false
  if (durableProcess(proc)) watchRemoteConnection(session, proc)
  // Native stdin emits asynchronous write errors separately from the child.
  // RemoteAgentTransport handles its own SSH pipes and can reconnect.
  if ('on' in proc.stdin) {
    proc.stdin.on('error', (error) => {
      if (session.codexProcess !== proc || proc.exitCode != null || proc.signalCode != null) return
      rejectCodexPending(session, new Error('Codex 입력 연결이 끊겼습니다. 다시 시도해 주세요.', { cause: error }))
      if (!proc.killed) proc.kill()
    })
  }
  proc.once('detached', () => {
    if (session.detached) rejectCodexPending(session, new Error('원격 실행 연결을 분리했습니다.'))
  })
  if ((session.projectMcp || session.managedMcp) && session.source === 'ssh' && !restoring) {
    for (const token of [...(session.projectMcp ? [projectMcpToken(session.projectMcp)] : []), ...(session.managedMcp ? [session.managedMcp.token] : [])]) proc.stdin.write(`${token}\n`)
    if (session.managedMcp && session.ssh?.remoteControl) emitProcessEvent(session, 'managed-mcp-transport', '할일 전용 연결', '앱 계정 보호를 위해 이 할일 Agent는 전용 원격 연결을 사용합니다.', 'completed')
  }
  session.codexPending = new Map()
  if (restoring) {
    session.codexRequestSeq = restoring.lastRequestId
    session.codexThreadId = restoring.sessionId ?? session.codexThreadId
    session.codexInitialized = true
    session.codexThreadReady = Boolean(session.codexThreadId)
  }
  session.codexStdoutBuffer = ''
  let stderr = ''

  proc.stdout.on('data', (chunk: Buffer) => {
    if (session.codexProcess !== proc) return
    session.codexStdoutBuffer = `${session.codexStdoutBuffer ?? ''}${chunk.toString('utf8')}`
    const lines = session.codexStdoutBuffer.split(/\r?\n/)
    session.codexStdoutBuffer = lines.pop() ?? ''
    for (const line of lines) handleCodexJsonLine(session, line)
  })
  proc.stderr.on('data', (chunk: Buffer) => {
    if (session.codexProcess !== proc) return
    const text = cleanProcessText(chunk.toString('utf8')).trim()
    stderr = (stderr + '\n' + text).slice(-8000)
    if (!text) return
    if (isAuthFailureOutput(text)) emitAuthStatus(session, 'unauthenticated', text)
    emitProcessEvent(session, `codex-stderr-${Date.now()}`, 'Codex', text, 'running')
  })
  proc.on('error', (error) => {
    if (session.codexProcess !== proc) return
    rejectCodexPending(session, error)
    emit(session, { type: 'error', sessionId: session.id, message: error.message, recoverable: true })
    emit(session, { type: 'status', sessionId: session.id, status: 'error' })
  })
  proc.on('close', (code, signal) => {
    if (session.codexProcess !== proc) return
    session.codexProcess = undefined
    session.codexInitialized = false
    const unfinishedWork = Boolean(session.codexActiveWork?.size)
    if (unfinishedWork) {
      session.codexActiveWork?.clear()
      emitInterrupted(session, '실행 연결이 종료되어 남은 작업 결과를 확인하지 못했습니다.')
      emit(session, { type: 'status', sessionId: session.id, status: 'error' })
    }
    rejectCodexPending(
      session,
      new Error(
        stderr.includes(AGENT_BUSY_MESSAGE)
          ? AGENT_BUSY_MESSAGE
          : isCodexCliNotFound(code, stderr)
            ? 'Codex CLI를 찾을 수 없습니다.'
            : `Codex app-server 종료: code=${code ?? 'unknown'}${signal ? ` signal=${signal}` : ''}${stderr.trim() ? `\n${stderr.trim()}` : ''}`
      )
    )
  })
}

async function stopCodexProcess(session: AgentSession, proc = session.codexProcess): Promise<void> {
  if (!proc || (session.detached && durableProcess(proc)) || ((proc.exitCode != null || proc.signalCode != null) && session.codexProcess !== proc)) return
  await new Promise<void>((resolve) => {
    const timer = session.source === 'ssh' ? setTimeout(() => proc.kill(), 3000) : undefined
    proc.once('close', () => { clearTimeout(timer); resolve() })
    if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end()
  })
}

async function ensureCodexThread(session: AgentSession, protectExecution = false, execution?: { process?: AgentProcess }): Promise<string> {
  assertManagedAccount(session)
  while (protectExecution && session.codexProcess && !session.codexExecutionProtected) await stopCodexProcess(session)
  if (execution && session.codexExecutionProtected) execution.process = session.codexProcess
  if (session.codexThreadId && session.codexProcess && session.codexThreadReady && (!(session.managedMcp || session.projectMcp) || session.codexMcpMode === session.permissionMode)) return session.codexThreadId
  startCodexProcess(session, protectExecution)
  const proc = session.codexProcess
  if (execution) execution.process = proc
  await ensureCodexInitialized(session)
  if (session.codexProcess !== proc) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
  const managedConfig = codexSessionConfig(session)
  if (managedConfig && session.managedMcp) {
    const current = asRecord(await codexRequest(session, 'config/read', { includeLayers: false }))
    const configuredServers = asRecord(asRecord(current?.config)?.mcp_servers)
    for (const name of Object.keys(configuredServers ?? {})) {
      if (name === MANAGED_MCP || (session.projectMcp && name === PROJECT_MCP)) continue
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('기존 MCP 설정 이름을 안전하게 분리할 수 없습니다. 전용 MCP 연결을 시작하지 않았습니다.')
      managedConfig[`mcp_servers.${name}.enabled`] = false
    }
    assertManagedAccount(session)
  }
  if (session.codexProcess !== proc) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
  const result = asRecord(
    await codexRequest(session, session.codexThreadId ? 'thread/resume' : 'thread/start', {
      ...(session.codexThreadId ? { threadId: session.codexThreadId } : {}),
      ...(managedConfig ? { config: managedConfig } : {}),
      cwd: session.cwd,
      ...codexMaybeModel(session),
      approvalPolicy: codexApprovalPolicy(session.permissionMode),
      sandbox: codexSandboxMode(session.permissionMode),
      threadSource: 'user'
    })
  )
  const thread = asRecord(result?.thread)
  if (session.codexProcess !== proc) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
  const threadId = stringValue(thread?.id) ?? stringValue(result?.threadId)
  if (!threadId) throw new Error('Codex thread를 시작하지 못했습니다.')
  session.codexThreadId = threadId
  session.resumeSessionId = threadId
  // The first prompt was dispatched before Codex assigned its durable thread ID.
  if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session)
  session.freshSession = undefined
  session.codexThreadReady = true
  session.codexMcpMode = session.permissionMode
  if (session.managedMcp) session.managedMcpReady = true
  if (session.projectMcp) session.projectMcpReady = true
  assertManagedAccount(session)
  emit(session, {
    type: 'session:init',
    sessionId: session.id,
    title: session.title,
    cwd: session.cwd,
    provider: session.provider,
    source: session.source
  })
  return threadId
}

async function ensureCodexInitialized(
  session: AgentSession,
  options?: { direct?: boolean; timeoutMs?: number }
): Promise<void> {
  if (session.codexInitialized && session.codexProcess) return
  startCodexProcess(session, false, undefined, Boolean(options?.direct))
  const proc = session.codexProcess
  try {
    await codexRequest(
      session,
      'initialize',
      {
        clientInfo: {
          name: 'legal_terminal',
          title: 'Legal Terminal',
          version: process.env.npm_package_version ?? 'dev'
        },
        capabilities: { experimentalApi: true }
      },
      options?.timeoutMs
    )
  } catch (error) {
    if (session.codexProcess === proc && !session.running) {
      session.codexProcess = undefined
      session.codexInitialized = false
      session.codexThreadReady = false
      proc?.kill()
    }
    throw error
  }
  if (session.codexProcess !== proc) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
  codexNotify(session, 'initialized')
  session.codexInitialized = true
}

function codexRequestDecision(
  requestMethod: string,
  allowed: boolean,
  remember?: boolean
): Record<string, unknown> {
  if (requestMethod === 'item/commandExecution/requestApproval') {
    return { decision: allowed ? (remember ? 'acceptForSession' : 'accept') : 'decline' }
  }
  if (requestMethod === 'item/fileChange/requestApproval') {
    return { decision: allowed ? (remember ? 'acceptForSession' : 'accept') : 'decline' }
  }
  if (requestMethod === 'applyPatchApproval' || requestMethod === 'execCommandApproval') {
    return { decision: allowed ? (remember ? 'approved_for_session' : 'approved') : 'denied' }
  }
  return { decision: allowed ? 'accept' : 'decline' }
}

function handleCodexApprovalRequest(
  session: AgentSession,
  id: unknown,
  method: string,
  params: Record<string, unknown>
): void {
  const requestId = String(id ?? randomUUID())
  const itemId = stringValue(params.itemId) ?? requestId
  const isFileChange = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
  const toolName = isFileChange ? 'Write' : 'Shell'
  const input = {
    command: stringValue(params.command),
    cwd: stringValue(params.cwd),
    reason: stringValue(params.reason),
    grantRoot: stringValue(params.grantRoot),
    permissions: params.permissions
  }
  const compareNote =
    isFileChange && session.compareMode
      ? `비교 모드: 원본 대신 _${(session.compareMode.versionSuffix || compareVersionSuffix(session.compareMode.provider)).trim().toLowerCase()} 버전 파일에 반영되는지 확인해 주세요.`
      : undefined
  const description = [stringValue(params.reason), compareNote].filter(Boolean).join('\n') || undefined
  const request: AgentPermissionRequest = {
    requestId,
    sessionId: session.id,
    toolUseId: itemId,
    toolName,
    input,
    inputPreview: safeJsonPreview(input),
    title: isFileChange ? '파일 변경 승인' : '명령 실행 승인',
    description
  }
  emit(session, { type: 'permission:request', request })
  emit(session, { type: 'status', sessionId: session.id, status: 'waiting_permission' })

  let settled = false
  let pending: PendingPermission
  const timer = responseTimer(session, () => pending.finish(codexRequestDecision(method, false), 'reject'), PERMISSION_TIMEOUT_MS)
  pending = {
    sessionId: session.id,
    toolUseId: itemId,
    input,
    timer,
    finish: (value, decision, emitWorking = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      session.pendingPermissions.delete(requestId)
      const allowed = decision === 'allow'
      const remember = stringValue(asRecord(value)?.decisionClassification) === 'user_permanent'
      const result =
        method === 'item/permissions/requestApproval'
          ? {
              permissions: allowed ? (asRecord(params.permissions) ?? {}) : {},
              scope: allowed && remember ? 'session' : 'turn'
            }
          : codexRequestDecision(method, allowed, remember)
      try {
        codexRespond(session, id, result)
      } catch (error) {
        emit(session, {
          type: 'error',
          sessionId: session.id,
          message: error instanceof Error ? error.message : String(error),
          recoverable: true
        })
      }
      emit(session, { type: 'permission:resolved', sessionId: session.id, requestId, decision })
      if (emitWorking) emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    }
  }
  session.pendingPermissions.set(requestId, pending)
}

function buildCodexDialogResult(dialog: AgentDialogRequest, answer: AgentDialogAnswer): Record<string, unknown> {
  if (answer.cancelled) return { answers: {} }
  const answers: Record<string, { answers: string[] }> = {}
  for (const question of dialog.questions) {
    const value = answer.answers?.[question.question]
    if (!value) continue
    answers[question.id] = {
      answers: value.split(',').map((part) => part.trim()).filter(Boolean)
    }
  }
  const response = answer.response?.trim()
  const firstQuestion = dialog.questions[0]
  if (response && firstQuestion) {
    const selected = answers[firstQuestion.id] ?? { answers: [] }
    selected.answers.push(response)
    answers[firstQuestion.id] = selected
  }
  return { answers }
}

function handleCodexUserInputRequest(session: AgentSession, id: unknown, params: Record<string, unknown>): void {
  const dialogId = String(id ?? randomUUID())
  const questions = unknownArray(params.questions)
    .map((value, index): AgentDialogQuestion | undefined => {
      const question = asRecord(value)
      const text = stringValue(question?.question)
      if (!question || !text) return undefined
      const options = unknownArray(question.options).map((optionValue, optionIndex) => {
        const option = asRecord(optionValue)
        return {
          id: `${index}-${optionIndex}`,
          label: stringValue(option?.label) ?? '',
          description: stringValue(option?.description)
        }
      }).filter((option) => option.label)
      return {
        id: stringValue(question.id) ?? `q-${index}`,
        question: text,
        header: stringValue(question.header),
        options,
        multiSelect: false
      }
    })
    .filter((question): question is AgentDialogQuestion => Boolean(question))
  const dialog = emitDialogRequest(session, {
    dialogId,
    dialogKind: 'codex.requestUserInput',
    title: questions[0]?.header ?? 'Codex 질문',
    questions,
    payloadPreview: safeJsonPreview(params),
    blocking: true
  })
  let pending: PendingDialog
  const timer = responseTimer(session, () => {
    pending.finish({ answers: {} }, { sessionId: session.id, dialogId, cancelled: true })
  }, Math.max(60_000, numberValue(params.autoResolutionMs) ?? USER_DIALOG_TIMEOUT_MS))
  let settled = false
  pending = {
    sessionId: session.id,
    kind: 'codex-user-input',
    timer,
    finish: (value, answer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      session.pendingDialogs.delete(dialogId)
      try {
        codexRespond(session, id, value)
      } catch (error) {
        emit(session, {
          type: 'error',
          sessionId: session.id,
          message: error instanceof Error ? error.message : String(error),
          recoverable: true
        })
      }
      emit(session, {
        type: 'dialog:resolved',
        sessionId: session.id,
        dialogId,
        answers: answer?.answers,
        response: answer?.response,
        cancelled: answer?.cancelled
      })
      emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    }
  }
  session.dialogs.set(dialogId, dialog)
  session.pendingDialogs.set(dialogId, pending)
}

function handleManagedCodexMcpApproval(session: AgentSession, id: unknown, params: Record<string, unknown>): void {
  const approval = managedMcpApproval(params, session.codexThreadId)
  const running = session.running
  if (!approval || !running || running.signal.aborted || session.managedAccountInvalid || session.managedMcp?.epoch !== agentMcpAccountEpoch()) {
    codexRespond(session, id, { action: 'decline' })
    return
  }
  void requestPermission(session, approval.name, approval.input, {
    signal: running.signal, toolUseID: String(id), title: approval.title, description: approval.description
  }).then((result) => {
    const allowed = result.behavior === 'allow' && session.running === running && !running.signal.aborted &&
      !session.managedAccountInvalid && session.managedMcp?.epoch === agentMcpAccountEpoch() &&
      params.threadId === session.codexThreadId && managedToolDecision(approval.name, session.permissionMode) !== 'deny'
    // Native empty-form approval accepts {}; never persist a broad server/tool grant.
    codexRespond(session, id, allowed ? { action: 'accept', content: {} } : { action: 'decline' })
  }).catch((error) => {
    emit(session, { type: 'error', sessionId: session.id, message: String(error), recoverable: true })
  })
}

function handleCodexServerRequest(session: AgentSession, message: Record<string, unknown>): void {
  if (session.detached || session.running?.signal.aborted) return
  const method = stringValue(message.method)
  const params = asRecord(message.params) ?? {}
  if (!method) return
  if (method === 'mcpServer/elicitation/request' && session.workspaceContext?.todoManagement) {
    handleManagedCodexMcpApproval(session, message.id, params)
    return
  }
  if (
    method === 'item/commandExecution/requestApproval' ||
    method === 'item/fileChange/requestApproval' ||
    method === 'item/permissions/requestApproval' ||
    method === 'applyPatchApproval' ||
    method === 'execCommandApproval'
  ) {
    handleCodexApprovalRequest(session, message.id, method, params)
    return
  }
  if (method === 'item/tool/requestUserInput') {
    handleCodexUserInputRequest(session, message.id, params)
    return
  }
  codexRespondError(session, message.id, `${method} 요청은 아직 지원하지 않습니다.`)
}

function codexFileChanges(item: Record<string, unknown>, itemId: string) {
  return unknownArray(item.changes).flatMap((value) => {
    const change = asRecord(value)
    const path = stringValue(change?.path)
    if (!path) return []
    const kind = asRecord(change?.kind)
    const diff = stringValue(change?.diff)
    const filePath = stringValue(kind?.move_path) || path
    return [{
      proposalId: `${itemId}:${path}`,
      filePath,
      // Codex sends full content for add/delete, and a unified diff for update.
      oldString: kind?.type === 'delete' ? diff : undefined,
      newString: kind?.type === 'add' ? diff : undefined,
      gitDiff: { filename: filePath, diff, kind }
    }]
  })
}

function setCodexWork(session: AgentSession, id: string, status: ReturnType<typeof codexWorkStepStatus>): void {
  if (!session.codexActiveWork) session.codexActiveWork = new Set()
  if (status === 'running') {
    session.codexActiveWork.add(id)
    emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    return
  }
  const removed = session.codexActiveWork.delete(id)
  if (removed && session.codexActiveWork.size === 0 && session.codexTurnWaiter?.completed) {
    session.codexTurnWaiter.resolve()
  }
  if (removed && session.codexActiveWork.size === 0 && !session.codexTurnWaiter) {
    emit(session, { type: 'status', sessionId: session.id, status: status === 'error' ? 'error' : 'done' })
  }
}

function handleCodexCollabItem(session: AgentSession, item: Record<string, unknown>): boolean {
  if (stringValue(item.type) !== 'collabAgentToolCall') return false
  const tool = stringValue(item.tool)
  const itemStatus = stringValue(item.status)
  const states = asRecord(item.agentsStates) ?? {}
  const agentIds = new Set([...stringArrayValue(item.receiverThreadIds), ...Object.keys(states)])
  for (const agentId of agentIds) {
    const state = asRecord(states[agentId])
    const agentStatus = stringValue(state?.status)
    const status = agentStatus
      ? codexWorkStepStatus(agentStatus)
      : itemStatus === 'failed'
        ? 'error'
        : itemStatus === 'inProgress' || tool === 'spawnAgent' || tool === 'sendInput' || tool === 'resumeAgent'
          ? 'running'
          : 'done'
    setCodexWork(session, `agent:${agentId}`, status)
    emitProcessEvent(
      session,
      `codex-agent:${agentId}`,
      '도구 · Agent',
      stringValue(state?.message) ?? (tool === 'spawnAgent' ? stringValue(item.prompt) : undefined),
      status
    )
  }
  return true
}

function handleCodexSubAgentActivity(session: AgentSession, item: Record<string, unknown>): boolean {
  if (stringValue(item.type) !== 'subAgentActivity') return false
  const kind = stringValue(item.kind)
  if (kind !== 'started' && kind !== 'interrupted' && kind !== 'completed') return true
  const agentId = stringValue(item.agentThreadId)
  if (!agentId) return true
  const status = kind === 'started' ? 'running' : kind === 'completed' ? 'done' : 'cancelled'
  setCodexWork(session, `agent:${agentId}`, status)
  emitProcessEvent(session, `codex-agent:${agentId}`, '도구 · Agent', stringValue(item.agentPath), status)
  return true
}

function base64Text(value: unknown): string | undefined {
  const text = stringValue(value)
  if (!text) return undefined
  try {
    return Buffer.from(text, 'base64').toString('utf8')
  } catch {
    return undefined
  }
}

function handleCodexItemStarted(session: AgentSession, item: Record<string, unknown>): void {
  if (handleCodexCollabItem(session, item) || handleCodexSubAgentActivity(session, item)) return
  const itemId = stringValue(item.id) ?? randomUUID()
  const type = stringValue(item.type)
  if (type === 'agentMessage') {
    startAssistant(session, itemId)
    const text = stringValue(item.text)
    if (text) reconcileAssistantSnapshot(session, itemId, text)
    return
  }
  if (type === 'commandExecution') {
    setCodexWork(session, `item:${itemId}`, 'running')
    session.startedTools.add(itemId)
    emit(session, {
      type: 'tool:start',
      sessionId: session.id,
      toolId: itemId,
      name: 'Shell',
      label: 'Shell',
      inputPreview: [stringValue(item.command), stringValue(item.cwd)].filter(Boolean).join('\n')
    })
    return
  }
  if (type === 'fileChange') {
    for (const change of codexFileChanges(item, itemId)) {
      emit(session, {
        type: 'diff:proposed',
        proposal: { ...change, sessionId: session.id, toolUseId: itemId }
      })
    }
    return
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    setCodexWork(session, `item:${itemId}`, 'running')
    const name = stringValue(item.server) === MANAGED_MCP ? `mcp__${MANAGED_MCP}__${stringValue(item.tool) ?? ''}` : [stringValue(item.server), stringValue(item.tool)].filter(Boolean).join('.') || type
    emit(session, { type: 'tool:start', sessionId: session.id, toolId: itemId, name, label: name, inputPreview: safeJsonPreview(item.arguments) })
  }
}

function handleCodexItemCompleted(session: AgentSession, item: Record<string, unknown>): void {
  if (handleCodexCollabItem(session, item) || handleCodexSubAgentActivity(session, item)) return
  const itemId = stringValue(item.id) ?? randomUUID()
  const type = stringValue(item.type)
  if (type === 'agentMessage') {
    const text = stringValue(item.text)
    if (text) reconcileAssistantSnapshot(session, itemId, text)
    completeAssistant(session, itemId)
    return
  }
  if (type === 'commandExecution') {
    const status = stringValue(item.status)
    const workStatus = codexWorkStepStatus(status)
    setCodexWork(session, `item:${itemId}`, workStatus)
    if (workStatus === 'running') {
      emitProcessEvent(session, itemId, '도구 · Shell', stringValue(item.aggregatedOutput), 'running')
      return
    }
    emit(session, {
      type: 'tool:done',
      sessionId: session.id,
      toolId: itemId,
      outputPreview: stringValue(item.aggregatedOutput),
      elapsedMs: numberValue(item.durationMs),
      isError: status === 'failed' || status === 'declined'
    })
    return
  }
  if (type === 'fileChange') {
    if (item.status !== 'completed') return
    for (const change of codexFileChanges(item, itemId)) {
      emit(session, { type: 'diff:applied', sessionId: session.id, ...change })
    }
    return
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const workStatus = codexWorkStepStatus(item.status)
    setCodexWork(session, `item:${itemId}`, workStatus)
    if (workStatus === 'running') {
      emitProcessEvent(session, itemId, `도구 · ${stringValue(item.tool) ?? type}`, undefined, 'running')
      return
    }
    emit(session, {
      type: 'tool:done',
      sessionId: session.id,
      toolId: itemId,
      outputPreview: safeJsonPreview(item.result ?? item.contentItems ?? item.error),
      elapsedMs: numberValue(item.durationMs),
      isError: workStatus === 'error' || item.success === false || Boolean(item.error) || asRecord(item.result)?.isError === true
    })
  }
}

function handleCodexNotification(session: AgentSession, message: Record<string, unknown>): void {
  const method = stringValue(message.method)
  const params = asRecord(message.params)
  if (!method || !params) return
  if (session.running?.signal.aborted && method !== 'turn/completed') return
  // thread/start and thread/resume responses own the parent ID; notifications also include children.
  if (method === 'thread/started') return
  const threadId = stringValue(params.threadId)
  if (threadId && threadId !== session.codexThreadId) return
  const turnId = stringValue(params.turnId)
  const itemType = stringValue(asRecord(params.item)?.type)
  if (turnId && turnId !== session.codexTurnWaiter?.turnId && method.startsWith('item/') &&
    itemType !== 'collabAgentToolCall' && itemType !== 'subAgentActivity') return
  if (turnId && session.codexTurnWaiter && turnId !== session.codexTurnWaiter.turnId && method === 'thread/tokenUsage/updated') return
  if (method === 'thread/settings/updated') {
    const settings = asRecord(params.threadSettings)
    const model = stringValue(settings?.model)
    const effort = stringValue(settings?.effort)
    if (model && session.model) session.model = model
    if (session.reasoningEffort || effort) session.reasoningEffort = effort
    return
  }
  if (method === 'thread/tokenUsage/updated') {
    rememberCodexTokenUsage(session, params)
    return
  }
  if (method === 'account/rateLimits/updated') {
    rememberCodexRateLimits(session, params.rateLimits)
    return
  }
  if (method === 'turn/started') {
    const turnId = stringValue(asRecord(params.turn)?.id)
    const waiter = session.codexTurnWaiter
    if (!waiter || !turnId || (waiter.turnId && waiter.turnId !== turnId)) return
    waiter.turnId = turnId
    emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    return
  }
  if (method === 'item/agentMessage/delta') {
    appendAssistantText(session, stringValue(params.itemId) ?? activeAssistantOutputId(session), stringValue(params.delta) ?? '')
    return
  }
  if (method === 'item/started') {
    const item = asRecord(params.item)
    if (item) handleCodexItemStarted(session, item)
    return
  }
  if (method === 'item/completed') {
    const item = asRecord(params.item)
    if (item) handleCodexItemCompleted(session, item)
    return
  }
  if (method === 'item/commandExecution/outputDelta') {
    emitProcessEvent(
      session,
      stringValue(params.itemId) ?? randomUUID(),
      '명령 출력',
      stringValue(params.delta),
      'running'
    )
    return
  }
  if (method === 'command/exec/outputDelta') {
    emitProcessEvent(
      session,
      stringValue(params.processId) ?? randomUUID(),
      `명령 출력${stringValue(params.stream) ? ` · ${stringValue(params.stream)}` : ''}`,
      base64Text(params.deltaBase64),
      'running'
    )
    return
  }
  if (method === 'process/outputDelta') {
    emitProcessEvent(
      session,
      stringValue(params.processHandle) ?? randomUUID(),
      `프로세스 출력${stringValue(params.stream) ? ` · ${stringValue(params.stream)}` : ''}`,
      base64Text(params.deltaBase64),
      'running'
    )
    return
  }
  if (method === 'process/exited') {
    const processId = stringValue(params.processHandle) ?? randomUUID()
    const exitCode = numberValue(params.exitCode)
    const text = [stringValue(params.stdout), stringValue(params.stderr)].filter(Boolean).join('\n')
    emitProcessEvent(session, processId, '프로세스 종료', text || `exit ${exitCode ?? 'unknown'}`, exitCode ? 'error' : 'done')
    return
  }
  if (method === 'turn/completed') {
    const turn = asRecord(params.turn)
    const waiter = session.codexTurnWaiter
    if (!waiter || !waiter.turnId || waiter.turnId !== stringValue(turn?.id)) return
    const status = stringValue(turn?.status)
    for (const item of unknownArray(turn?.items)) {
      const record = asRecord(item)
      if (record && ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(stringValue(record.type) ?? '')) {
        handleCodexItemCompleted(session, record)
      }
    }
    // Turn-scoped calls cannot keep a finished turn running. Child agents have
    // their own lifecycle and remain tracked until their completion arrives.
    for (const id of session.codexActiveWork ?? []) {
      if (!id.startsWith('item:')) continue
      session.codexActiveWork?.delete(id)
      emitProcessEvent(session, id.slice(5), '도구', '실행이 종료되어 도구 결과를 확인하지 못했습니다.',
        status === 'interrupted' ? 'cancelled' : 'error')
    }
    if (session.turnAssistantMessageId) completeAssistant(session, session.turnAssistantMessageId)
    emit(session, {
      type: 'status',
      sessionId: session.id,
      status: codexTurnRunStatus(status, session.codexActiveWork?.size ?? 0)
    })
    waiter.completed = true
    if (status === 'failed') {
      const error = asRecord(turn?.error)
      const message = stringValue(error?.message) ?? 'Codex 작업이 실패했습니다.'
      emit(session, { type: 'error', sessionId: session.id, message, recoverable: true })
      waiter?.reject(new Error(message))
    } else if (!session.codexActiveWork?.size) {
      waiter?.resolve()
    }
  }
}

function handleCodexJsonLine(session: AgentSession, line: string): void {
  if (!line.trim()) return
  let message: Record<string, unknown> | null = null
  try {
    message = asRecord(JSON.parse(line) as unknown)
  } catch {
    emit(session, { type: 'raw', sessionId: session.id, message: { source: 'codex-stdout', line } })
    return
  }
  if (!message) return
  if (session.remoteReplay) {
    const threadId = stringValue(asRecord(asRecord(message.result)?.thread)?.id)
    if (threadId) {
      session.codexThreadId = threadId
      session.resumeSessionId = threadId
      if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session)
      session.codexThreadReady = true
      emit(session, { type: 'session:init', sessionId: session.id, cwd: session.cwd, provider: session.provider, source: session.source })
    }
  }
  // Configuration responses can contain unrelated users' saved credentials; never forward them.
  if (session.codexPending?.get(Number(message.id))?.method !== 'config/read') emit(session, { type: 'raw', sessionId: session.id, message })
  if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
    const id = numberValue(message.id)
    if (id === undefined) return
    const pending = session.codexPending?.get(id)
    if (!pending) return
    session.codexPending?.delete(id)
    const error = asRecord(message.error)
    if (error) pending.reject(new Error(stringValue(error.message) ?? 'Codex 요청 실패'))
    else pending.resolve(message.result)
    return
  }
  if (message.id !== undefined && message.method) {
    handleCodexServerRequest(session, message)
    return
  }
  handleCodexNotification(session, message)
}

async function runCodexAgentMessage(
  session: AgentSession,
  prompt: string,
  abortController: AbortController,
  command?: '/compact' | '/review',
  execution?: { process?: AgentProcess }
): Promise<void> {
  const threadId = await ensureCodexThread(session, true, execution)
  if (abortController.signal.aborted || session.running !== abortController) return
  if (execution?.process && execution.process !== session.codexProcess) throw new Error('실행 연결이 변경되었습니다. 다시 보내 주세요.')
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let interruptRequested = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      abortController.signal.removeEventListener('abort', abort)
      if (session.codexTurnWaiter === waiter) session.codexTurnWaiter = undefined
      if (error) reject(error)
      else resolve()
    }
    const abort = (): void => {
      // Keep the waiter until turn/completed so steering cannot overlap the old turn.
      if (waiter.turnId && !interruptRequested) {
        interruptRequested = true
        void codexRequest(session, 'turn/interrupt', { threadId, turnId: waiter.turnId })
          .catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
      }
    }
    const waiter: CodexTurnWaiter = {
      resolve: () => finish(),
      reject: (error) => finish(error)
    }
    session.codexTurnWaiter = waiter
    abortController.signal.addEventListener('abort', abort, { once: true })
    void codexRequest(session, command === '/compact' ? 'thread/compact/start' : command === '/review' ? 'review/start' : 'turn/start', {
      threadId,
      ...(command === '/review' ? { target: { type: 'uncommittedChanges' }, delivery: 'inline' } : command === '/compact' ? {} : {
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        cwd: session.cwd,
        ...codexMaybeModel(session, true),
        approvalPolicy: codexApprovalPolicy(session.permissionMode),
        sandboxPolicy: codexSandboxPolicy(session.permissionMode, session.cwd)
      })
    }).then((result) => {
      if (settled) return
      waiter.turnId ??= stringValue(asRecord(asRecord(result)?.turn)?.id)
      if (abortController.signal.aborted) abort()
    }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

async function restoreRemoteCodexMessage(session: AgentSession, abortController: AbortController, info: RemoteAgentRunInfo): Promise<void> {
  let replayed = false
  let outcome: Error | true | undefined
  let complete!: () => void
  let fail!: (error: Error) => void
  const done = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject })
  const settle = (): void => {
    if (!replayed || !outcome) return
    if (outcome instanceof Error) fail(outcome)
    else complete()
  }
  const waiter: CodexTurnWaiter = {
    resolve: () => { outcome = true; settle() },
    reject: (error) => { outcome = error; settle() }
  }
  session.codexTurnWaiter = waiter
  startCodexProcess(session, true, info)
  const proc = session.codexProcess!
  const abort = (): void => { proc.kill() }
  abortController.signal.addEventListener('abort', abort, { once: true })
  if (abortController.signal.aborted) abort()
  proc.once('replayComplete', () => {
    replayed = true
    session.remoteReplay = false
    if (!info.hasTurnInput) {
      outcome = new Error('연결이 끊기기 전에 작업 전송이 완료되지 않았습니다. 지시를 다시 보내 주세요.')
      proc.kill()
    }
    if (!info.running && !outcome) outcome = new Error('원격 실행이 종료되었습니다. 마지막 작업 결과를 확인해 주세요.')
    settle()
    if (!outcome) emitCurrentSessionStatus(session)
  })
  proc.once('close', () => { replayed = true; outcome ??= new Error('원격 실행이 종료되었습니다.'); settle() })
  proc.once('detached', () => { if (session.detached) { replayed = true; outcome = true; settle() } })
  try {
    await done
  } finally {
    abortController.signal.removeEventListener('abort', abort)
    if (session.codexTurnWaiter === waiter) session.codexTurnWaiter = undefined
    await stopCodexProcess(session, proc)
  }
}

function handleRemoteJsonLine(session: AgentSession, line: string): Record<string, unknown> | null {
  if (!line.trim()) return null
  try {
    const message = JSON.parse(line) as unknown
    if (handleRemoteControlRequest(session, message)) return null
    handleSdkMessage(session, message)
    return asRecord(message)
  } catch {
    emit(session, {
      type: 'raw',
      sessionId: session.id,
      message: { source: 'ssh-stdout', line }
    })
    return null
  }
}

function remotePromptLine(prompt: string, messageId?: string): string {
  return JSON.stringify({
    type: 'user',
    ...(messageId ? { uuid: messageId } : {}),
    session_id: '',
    message: {
      role: 'user',
      content: [{ type: 'text', text: prompt }]
    },
    parent_tool_use_id: null
  })
}

function spawnClaudeInitProbe(session: AgentSession): ChildProcessWithoutNullStreams {
  const effort = claudeEffort(session.reasoningEffort)
  const model = claudeModel(session)
  if (session.source === 'ssh' && session.ssh) {
    return spawn(sshBin, [...sshArgs(session.ssh), remoteClaudeSlashProbeCommand(session)], {
      windowsHide: true,
      env: cleanEnv()
    })
  }
  return spawn(
    packagedClaudeAgentSdkExecutable() ?? CLAUDE_AGENT_SDK_BINARY_BY_PLATFORM[process.platform] ?? 'claude',
    [
      '--verbose',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--permission-mode',
      'dontAsk',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : [])
    ],
    {
      cwd: session.cwd,
      windowsHide: true,
      env: cleanEnv()
    }
  )
}

function readClaudeProbeMessage(
  session: AgentSession,
  abortController: AbortController,
  inputLine: string,
  accept: (message: Record<string, unknown>) => Record<string, unknown> | undefined,
  timeoutMs = 15_000
): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    let proc: ChildProcessWithoutNullStreams | undefined
    let stdoutBuffer = ''
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const stop = (): void => {
      if (!proc || proc.killed) return
      try {
        proc.kill()
      } catch {
        /* already exited */
      }
    }
    const settle = (message?: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      abortController.signal.removeEventListener('abort', stop)
      stop()
      resolve(message)
    }
    const handleLine = (line: string): void => {
      if (!line.trim()) return
      try {
        const message = asRecord(JSON.parse(line) as unknown)
        const accepted = message ? accept(message) : undefined
        if (accepted) settle(accepted)
      } catch {
        /* Ignore non-JSON startup noise. */
      }
    }

    try {
      proc = spawnClaudeInitProbe(session)
    } catch {
      settle()
      return
    }

    abortController.signal.addEventListener('abort', stop, { once: true })
    timer = setTimeout(() => settle(), timeoutMs)
    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8')
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    })
    proc.stderr.on('data', () => {
      /* Discovery is best-effort; real agent runs surface stderr. */
    })
    proc.on('error', () => settle())
    proc.on('close', () => {
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer)
      settle()
    })
    proc.stdin.on('error', () => {
      /* The process close handler settles discovery. */
    })
    proc.stdin.write(`${inputLine}\n`)
  })
}

function readClaudeInitMessage(
  session: AgentSession,
  abortController: AbortController,
  timeoutMs = 15_000
): Promise<Record<string, unknown> | undefined> {
  return readClaudeProbeMessage(
    session,
    abortController,
    remotePromptLine(' '),
    (message) => message.type === 'system' && message.subtype === 'init' ? message : undefined,
    timeoutMs
  )
}

function readClaudeControlInit(
  session: AgentSession,
  abortController: AbortController
): Promise<Record<string, unknown> | undefined> {
  const requestId = randomUUID()
  return readClaudeProbeMessage(
    session,
    abortController,
    JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }),
    (message) => {
      if (message.type !== 'control_response') return undefined
      const response = asRecord(message.response)
      if (response?.subtype !== 'success' || response.request_id !== requestId) return undefined
      return asRecord(response.response) ?? undefined
    }
  )
}

function writeRemoteControlResponse(
  session: AgentSession,
  requestId: string,
  response: unknown
): boolean {
  const proc = session.remoteProcess
  if (!proc || proc.stdin.destroyed || proc.stdin.writableEnded) return false
  try {
    proc.stdin.write(
      `${JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response
        }
      })}\n`
    )
    return true
  } catch {
    return false
  }
}

function writeRemoteControlError(session: AgentSession, requestId: string, message: string): void {
  const proc = session.remoteProcess
  if (!proc || proc.stdin.destroyed || proc.stdin.writableEnded) return
  try {
    proc.stdin.write(
      `${JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: message
        }
      })}\n`
    )
  } catch {
    /* The process close path reports the failure to the UI. */
  }
}

function handleRemotePermissionRequest(
  session: AgentSession,
  requestId: string,
  request: Record<string, unknown>
): boolean {
  const toolName = stringValue(request.tool_name)
  if (!toolName) {
    const message = '원격 Claude 권한 요청에 도구 이름이 없습니다.'
    writeRemoteControlError(session, requestId, message)
    emit(session, { type: 'error', sessionId: session.id, message, recoverable: true })
    return true
  }
  const input = asRecord(request.input) ?? {}
  if (projectToolName(toolName) && (!session.projectMcp || projectSessionError(session) || session.projectConnectionLost || projectToolDecision(toolName, session.permissionMode) === 'deny')) {
    writeRemoteControlResponse(session, requestId, { behavior: 'deny', message: '이 프로젝트 연결에서 허용되지 않은 작업입니다.' })
    return true
  }
  if (managedToolName(toolName) && (session.managedAccountInvalid || session.managedMcp?.epoch !== agentMcpAccountEpoch() || managedToolDecision(toolName, session.permissionMode) === 'deny')) {
    writeRemoteControlResponse(session, requestId, { behavior: 'deny', message: '이 할일 연결에서 허용되지 않은 작업입니다.' })
    return true
  }
  const toolUseId = stringValue(request.tool_use_id) ?? requestId
  const suggestions = Array.isArray(request.permission_suggestions)
    ? (request.permission_suggestions as PermissionUpdate[])
    : undefined

  if (isAskUserQuestionTool(toolName)) {
    const handled = awaitQuestionPermissionAnswer(session, toolName, input, toolUseId, (result) => {
      writeRemoteControlResponse(session, requestId, result)
    })
    if (!handled) {
      writeRemoteControlResponse(session, requestId, {
        behavior: 'allow',
        updatedInput: input,
        toolUseID: toolUseId
      })
    }
    return true
  }

  const preparedCompare = prepareCompareToolInput(session, toolName, input)
  if (preparedCompare.redirected && preparedCompare.needsCopyFromOriginal) {
    writeRemoteControlResponse(session, requestId, {
      behavior: 'deny',
      message: `비교 모드에서는 원본 파일(${preparedCompare.originalPath})을 직접 수정할 수 없습니다. 먼저 원본을 ${preparedCompare.targetPath}로 복사한 뒤 ${preparedCompare.targetPath}만 수정해 주세요.`,
      toolUseID: toolUseId
    })
    return true
  }
  const effectiveInput = preparedCompare.input
  const effectiveDescription = [stringValue(request.description), preparedCompare.note].filter(Boolean).join('\n') || undefined

  if (shouldAutoAllow(session, toolName)) {
    writeRemoteControlResponse(session, requestId, {
      behavior: 'allow',
      updatedInput: effectiveInput,
      toolUseID: toolUseId
    })
    return true
  }

  const permission: AgentPermissionRequest = {
    requestId,
    sessionId: session.id,
    toolUseId,
    toolName,
    input: effectiveInput,
    inputPreview: safeJsonPreview(effectiveInput),
    title: stringValue(request.title),
    displayName: stringValue(request.display_name),
    description: effectiveDescription,
    blockedPath: stringValue(request.blocked_path),
    decisionReason: stringValue(request.decision_reason)
  }

  emit(session, { type: 'permission:request', request: permission })
  emit(session, { type: 'status', sessionId: session.id, status: 'waiting_permission' })

  let settled = false
  let pending: PendingPermission
  const timer = responseTimer(session, () => {
    pending.finish(
      {
        behavior: 'deny',
        message: '권한 요청 시간이 초과되었습니다.',
        toolUseID: toolUseId,
        decisionClassification: 'user_reject'
      },
      'reject'
    )
  }, PERMISSION_TIMEOUT_MS)
  pending = {
    sessionId: session.id,
    toolUseId,
    input: effectiveInput,
    suggestions,
    timer,
    finish: (value, decision, emitWorking = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      session.pendingPermissions.delete(requestId)
      const wrote = writeRemoteControlResponse(session, requestId, {
        ...value,
        toolUseID: toolUseId
      } as PermissionResult)
      if (!wrote && session.remoteProcess) {
        emit(session, {
          type: 'error',
          sessionId: session.id,
          message: '원격 Claude 권한 응답을 전달할 수 없습니다.',
          recoverable: true
        })
      }
      emit(session, { type: 'permission:resolved', sessionId: session.id, requestId, decision })
      if (emitWorking) emit(session, { type: 'status', sessionId: session.id, status: 'working' })
    }
  }
  session.pendingPermissions.set(requestId, pending)
  return true
}

function handleRemoteControlRequest(session: AgentSession, messageValue: unknown): boolean {
  const record = asRecord(messageValue)
  if (record?.type !== 'control_request') return false
  const requestId = stringValue(record.request_id)
  const request = asRecord(record.request)
  if (!requestId || !request) return true
  if (request.subtype === 'can_use_tool') return handleRemotePermissionRequest(session, requestId, request)
  if (request.subtype === 'request_user_dialog') {
    const dialogKind = stringValue(request.dialog_kind)
    const payload = asRecord(request.payload)
    const signal = session.running?.signal
    if (!dialogKind || !payload || !signal) {
      writeRemoteControlResponse(session, requestId, { behavior: 'cancelled' })
      return true
    }
    void requestUserDialog(
      session,
      { dialogKind, payload, toolUseID: stringValue(request.tool_use_id) },
      signal
    ).then((result) => writeRemoteControlResponse(session, requestId, result))
    return true
  }
  const errorMessage = `지원하지 않는 원격 control request: ${String(request.subtype ?? 'unknown')}`
  writeRemoteControlError(session, requestId, errorMessage)
  emit(session, {
    type: 'error',
    sessionId: session.id,
    message: errorMessage,
    recoverable: true
  })
  return true
}

function isMissingClaudeSessionError(message: string): boolean {
  return /^(?:Error: )?No conversation found with session ID:\s*\S+\s*$/im.test(message)
}

async function runAntigravityMessage(
  session: AgentSession, prompt: string, running: AbortController, model: string | undefined, restoring?: RemoteAgentRunInfo
): Promise<void> {
  const sessionId = session.id
  const assistantMessageId = session.turnAssistantMessageId!
  const launch = { ...session, model }
  const lastToolSignatures = new Map<string, string>()
  let pendingDeltaParts: string[] = []
  const pendingTools = new Map<string, { title: string; text?: string; status: string }>()
  let flushTimer: ReturnType<typeof setTimeout> | undefined

  const emitToolIfChanged = (processId: string, title: string, text: string | undefined, status: string): void => {
    const signature = `${title}\0${text ?? ''}\0${status}`
    if (lastToolSignatures.get(processId) === signature) return
    lastToolSignatures.set(processId, signature)
    emitProcessEvent(session, processId, title, text, status)
  }

  const flushPending = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    if (pendingTools.size > 0) {
      for (const [processId, tool] of pendingTools) {
        emitToolIfChanged(processId, tool.title, tool.text, tool.status)
      }
      pendingTools.clear()
    }
    if (pendingDeltaParts.length > 0) {
      const joined = pendingDeltaParts.join('')
      pendingDeltaParts = []
      if (joined) appendAssistantText(session, assistantMessageId, joined)
    }
  }

  const scheduleReplayFlush = (): void => {
    if (flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      if (running.signal.aborted || session.detached || session.running !== running) return
      flushPending()
    }, 60)
    flushTimer.unref?.()
  }

  const onEvent = (message: Record<string, unknown>): void => {
    if (running.signal.aborted || session.detached || session.running !== running) return
    if (message.event === 'init') {
      session.resumeSessionId = stringValue(message.conversation_id) ?? session.resumeSessionId
      if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session)
      emit(session, { type: 'session:init', sessionId, cwd: session.cwd, provider: session.provider, source: session.source })
    } else if (message.event === 'step_update') {
      const step = asRecord(message.step_update)
      if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        if (!step.text_delta) return
        if (session.remoteReplay) {
          pendingDeltaParts.push(step.text_delta)
          scheduleReplayFlush()
        } else {
          appendAssistantText(session, assistantMessageId, step.text_delta)
        }
      } else if (step?.step_type === 'tool') {
        const tool = asRecord(step.tool_info)
        const processId = `${assistantMessageId}-${step.step_index}`
        const title = stringValue(step.tool_name) ?? 'Antigravity 도구'
        const text = stringValue(asRecord(tool?.error)?.message)
        const status = tool?.error ? 'error' : step.state === 'DONE' ? 'completed' : 'running'
        if (session.remoteReplay) {
          pendingTools.set(processId, { title, text, status })
          scheduleReplayFlush()
        } else {
          emitToolIfChanged(processId, title, text, status)
        }
      }
    } else if (message.event === 'result') {
      flushPending()
      if (!session.remoteReplay && !session.remoteHistoricalRestore) refreshAntigravityQuota(session)
      const result = asRecord(message.result)
      if (result?.status === 'SUCCESS' && typeof result.response === 'string') {
        reconcileAssistantSnapshot(session, assistantMessageId, result.response)
      }
    }
  }
  try {
    if (session.source === 'ssh') {
      const proc = new RemoteAgentTransport({ ...remoteOptions(session), ...(restoring ? { runId: restoring.runId }
        : { command: remoteAntigravityCommand(launch), metadata: session.remoteRunMetadata }) })
      session.remoteProcess = proc
      watchRemoteConnection(session, proc)
      proc.once('replayComplete', () => {
        flushPending()
        session.remoteReplay = false
        if (restoring?.running && !restoring.hasTurnInput) {
          emitProcessEvent(session, 'remote-connection', '원격 연결됨', '첫 요청을 전송하는 중입니다. 응답 없이 계속 대기하면 작업을 중지한 뒤 다시 보내 주세요.', 'completed')
        }
        if (restoring?.running && session.lastStatus !== 'error') emitCurrentSessionStatus(session)
      })
      try {
        await runRemoteAntigravityTurn(proc, restoring ? undefined : prompt, running.signal, onEvent)
      } finally {
        if (session.remoteProcess === proc) session.remoteProcess = undefined
      }
    } else {
      await runAntigravityTurn(launch, prompt, cleanEnv(), running.signal, onEvent)
    }
  } finally {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    if (!running.signal.aborted && !session.detached && session.running === running) {
      flushPending()
    } else {
      pendingDeltaParts = []
      pendingTools.clear()
    }
  }
  if (running.signal.aborted || session.detached || session.running !== running) return
  completeAssistant(session, assistantMessageId)
  if (!session.remoteHistoricalRestore) {
    session.turnCount = (session.turnCount ?? 0) + 1
  }
  emit(session, { type: 'status', sessionId, status: 'done' })
  emit(session, { type: 'status', sessionId, status: 'idle' })
}

function runRemoteAgentMessage(
  session: AgentSession,
  prompt: string,
  abortController: AbortController,
  restoring?: RemoteAgentRunInfo,
  allowFreshRetry = true
): Promise<void> {
  const ssh = session.ssh
  if (!ssh) throw new Error('원격 Agent 세션에 SSH 연결 정보가 없습니다.')

  return new Promise((resolve, reject) => {
    const servers = claudeSessionServers(session)
    const label = Object.keys(servers).map(name => name === PROJECT_MCP ? '프로젝트' : 'JuriSupport').join(' · ')
    const proc = new RemoteAgentTransport({ ...remoteOptions(session),
      ...(restoring ? { runId: restoring.runId } : { command: remoteClaudeCommand(session), metadata: session.remoteRunMetadata }) })
    session.remoteProcess = proc
    watchRemoteConnection(session, proc)

    let stdoutBuffer = ''
    let stderrBuffer = ''
    let sawJson = false
    let missingSessionResult: string | undefined
    let processFailed = false
    let contextRequestId: string | undefined
    let contextTimer: ReturnType<typeof setTimeout> | undefined
    let sawResult = false
    let mcpRequestId: string | undefined
    let mcpStage: 'initialize' | 'mcp_set_servers' | 'mcp_status' = 'initialize'
    let mcpTimer: NodeJS.Timeout | undefined
    const mcpRequest = (): void => {
      mcpRequestId = randomUUID()
      proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: mcpRequestId, request: { subtype: mcpStage, ...(mcpStage === 'initialize' ? { supportedDialogKinds: CLAUDE_DIALOG_KINDS, agentProgressSummaries: true } : {}), ...(mcpStage === 'mcp_set_servers' ? { servers } : {}) } }) + '\n')
    }
    const handleMcpBootstrap = (message: Record<string, unknown> | null): void => {
      if (!mcpRequestId || message?.type !== 'control_response') return
      const response = asRecord(message.response)
      if (response?.request_id !== mcpRequestId) return
      try {
        assertManagedAccount(session)
        if (response.subtype !== 'success') throw new Error(`${label} 연결 제어 요청이 거절되었습니다.`)
        const body = asRecord(response.response)
        if (mcpStage === 'initialize') { mcpStage = 'mcp_set_servers'; mcpRequest(); return }
        if (mcpStage === 'mcp_set_servers') {
          if (Object.keys(asRecord(body?.errors) ?? {}).length) throw new Error(`${label} 도구 연결에 실패했습니다.`)
          mcpStage = 'mcp_status'; mcpRequest(); return
        }
        const statuses = mcpStatusesFromUnknown(body?.mcpServers)
        if (Object.keys(servers).some(name => !statuses.some(server => server.name === name && server.status === 'connected'))) throw new Error(`원격 ${label} 도구 연결을 확인할 수 없습니다.`)
        mcpRequestId = undefined
        if (session.projectMcp) session.projectMcpReady = true
        if (session.managedMcp) session.managedMcpReady = true
        if (mcpTimer) clearTimeout(mcpTimer)
        proc.stdin.write(`${remotePromptLine(prompt, session.turnUserMessageId)}\n`)
      } catch (error) {
        processFailed = true
        emit(session, { type: 'error', sessionId: session.id, message: String(error), recoverable: true })
        emit(session, { type: 'status', sessionId: session.id, status: 'error' })
        proc.kill()
      }
    }

    const endRemoteInput = (): void => {
      if (contextTimer) clearTimeout(contextTimer)
      contextTimer = undefined
      if (proc.stdin.destroyed || proc.stdin.writableEnded) return
      try {
        proc.stdin.end()
      } catch {
        /* The process close handler reports any resulting failure. */
      }
    }

    const requestContextUsage = (): void => {
      if (contextRequestId || proc.stdin.destroyed || proc.stdin.writableEnded) {
        endRemoteInput()
        return
      }
      contextRequestId = randomUUID()
      try {
        proc.stdin.write(
          `${JSON.stringify({
            type: 'control_request',
            request_id: contextRequestId,
            request: { subtype: 'get_context_usage' }
          })}\n`
        )
        contextTimer = setTimeout(endRemoteInput, REMOTE_CONTEXT_USAGE_TIMEOUT_MS)
      } catch {
        endRemoteInput()
      }
    }

    const handleRemoteUsageMessage = (message: Record<string, unknown> | null): void => {
      if (message?.type === 'result') sawResult = true
      else if ((message?.type === 'assistant' || message?.type === 'stream_event') && !message.parent_tool_use_id) sawResult = false
      if (sawResult && !session.remoteReplay && !contextRequestId && !hasRunningClaudeTasks(session)) {
        requestContextUsage()
        return
      }
      if (message?.type !== 'control_response' || !contextRequestId) return
      const response = asRecord(message.response)
      if (response?.request_id !== contextRequestId) return
      if (response.subtype === 'success') rememberContextUsage(session, response.response)
      endRemoteInput()
    }
    proc.once('replayComplete', () => {
      session.remoteReplay = false
      if (restoring && !restoring.hasTurnInput) {
        emit(session, { type: 'error', sessionId: session.id, message: '연결이 끊기기 전에 작업 전송이 완료되지 않았습니다. 지시를 다시 보내 주세요.', recoverable: true })
        proc.kill()
        return
      }
      if (sawResult && !hasRunningClaudeTasks(session) && restoring?.running !== false) requestContextUsage()
      if (session.lastStatus !== 'error') emitCurrentSessionStatus(session)
    })

    const stopRemote = (): void => {
      if (proc.killed) return
      proc.kill()
    }
    abortController.signal.addEventListener('abort', stopRemote, { once: true })
    if (abortController.signal.aborted) stopRemote()
    proc.once('detached', () => {
      if (!session.detached) return
      clearTimeout(contextTimer)
      clearTimeout(mcpTimer)
      abortController.signal.removeEventListener('abort', stopRemote)
      resolve()
    })

    const handleLine = (line: string, closed = false): void => {
      // Startup failures can arrive in both result JSON and stderr; report them once on close.
      try {
        const message = asRecord(JSON.parse(line))
        if (message?.type === 'result' && (message.is_error === true || message.subtype !== 'success')) {
          const error = [stringValue(message.result), ...stringArrayValue(message.errors)].filter(Boolean).join('\n')
          if (isMissingClaudeSessionError(error)) {
            missingSessionResult = error
            endRemoteInput()
            return
          }
        }
      } catch {
        /* Non-JSON output is handled by the normal stream parser. */
      }
      const message = handleRemoteJsonLine(session, line)
      if (line.trim() && message?.type !== 'control_response') sawJson = true
      if (closed) {
        if (message?.type === 'result') endRemoteInput()
      } else {
        handleMcpBootstrap(message)
        handleRemoteUsageMessage(message)
      }
    }

    proc.stdout.on('data', (chunk: Buffer) => {
      if (abortController.signal.aborted || session.running !== abortController) return
      stdoutBuffer += chunk.toString('utf8')
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        if (abortController.signal.aborted || session.running !== abortController) return
        handleLine(line)
      }
    })

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer = (stderrBuffer + chunk.toString('utf8')).slice(-8000)
    })

    proc.on('error', (error) => {
      processFailed = true
      if (abortController.signal.aborted) return
      rejectPendingPermissions(session, '원격 Claude 프로세스 오류로 권한 요청이 취소되었습니다.')
      emit(session, {
        type: 'error',
        sessionId: session.id,
        message: error.message,
        recoverable: true
      })
      emit(session, { type: 'status', sessionId: session.id, status: 'error' })
      resolve()
    })

    proc.on('close', (code, signal) => {
      if (mcpTimer) clearTimeout(mcpTimer)
      if (contextTimer) clearTimeout(contextTimer)
      if (session.remoteProcess === proc) session.remoteProcess = undefined
      abortController.signal.removeEventListener('abort', stopRemote)
      if (abortController.signal.aborted || session.running !== abortController || session.detached || processFailed) {
        resolve()
        return
      }
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer, true)
        stdoutBuffer = ''
      }
      rejectPendingPermissions(session, '원격 Claude 프로세스가 종료되었습니다.')
      const failure = missingSessionResult ?? stderrBuffer.trim()
      if (!restoring && allowFreshRetry && session.claudeFreshConversation &&
        session.assistantMessages.size === 0 && session.startedTools.size === 0 &&
        !sawJson && !signal && isMissingClaudeSessionError(failure)) {
        // An init ID can outlive a first run that stopped before Claude saved its transcript.
        session.resumeSessionId = undefined
        session.freshSession = true
        emitProcessEvent(session, 'claude-session-recovery', '새 대화 다시 시작',
          '첫 대화 기록이 저장되지 않아 같은 요청으로 다시 시작합니다.', 'completed')
        void runRemoteAgentMessage(session, prompt, abortController, undefined, false).then(resolve, reject)
        return
      }
      if (code !== 0 || signal || missingSessionResult) {
        emit(session, {
          type: 'error',
          sessionId: session.id,
          message:
            failure ||
            `원격 Claude 종료: code=${code}${signal ? ` signal=${signal}` : ''}`,
          recoverable: true
        })
        emit(session, { type: 'status', sessionId: session.id, status: 'error' })
        resolve()
        return
      }
      if (!sawJson && stderrBuffer.trim()) {
        emit(session, {
          type: 'error',
          sessionId: session.id,
          message: stderrBuffer.trim(),
          recoverable: true
        })
        emit(session, { type: 'status', sessionId: session.id, status: 'error' })
        resolve()
        return
      }
      if (!hasRunningClaudeTasks(session) && session.lastStatus !== 'error') emit(session, { type: 'status', sessionId: session.id, status: 'idle' })
      resolve()
    })

    if (restoring) return
    if (Object.keys(servers).length) {
      mcpTimer = setTimeout(() => { emit(session, { type: 'error', sessionId: session.id, message: `원격 ${label} 도구 연결 시간이 초과되었습니다.`, recoverable: true }); emit(session, { type: 'status', sessionId: session.id, status: 'error' }); proc.kill() }, MCP_STATUS_TIMEOUT_MS)
      mcpRequest()
    } else {
      proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'initialize', supportedDialogKinds: CLAUDE_DIALOG_KINDS, agentProgressSummaries: true } }) + '\n')
      proc.stdin.write(`${remotePromptLine(prompt, session.turnUserMessageId)}\n`)
    }
  })
}

export function startAgentAuthLogin(sessionId: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (projectWorkspaceUpdating(session)) return { ok: false, error: PROJECT_WORKSPACE_UPDATING }
  if (session.provider === 'antigravity') return { ok: false, error: session.source === 'ssh' ? ANTIGRAVITY_REMOTE_LOGIN_MESSAGE : ANTIGRAVITY_LOGIN_MESSAGE }
  if (session.running) return { ok: false, error: 'Agent 작업 실행 중에는 로그인할 수 없습니다.' }
  const label = session.provider === 'codex' ? 'Codex' : 'Claude'
  if (session.authProcess) return { ok: false, error: `이미 ${label} 로그인 절차가 실행 중입니다.` }
  let proc: ChildProcessWithoutNullStreams
  try {
    if (session.provider === 'codex') {
      const env = cleanEnv()
      const localSpec = session.source === 'ssh' && session.ssh ? undefined : localCodexLoginSpawnSpec({ env })
      proc =
        session.source === 'ssh' && session.ssh
          ? spawn(sshBin, [...sshArgs(session.ssh, { batchMode: false, tty: true }), remoteCodexAuthCommand()], {
              windowsHide: true,
              env
            })
          : spawn(localSpec!.command, localSpec!.args, {
              cwd: session.cwd,
              windowsHide: true,
              ...(localSpec!.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
              env
            })
    } else if (session.source === 'ssh' && session.ssh) {
      proc = spawn(
        sshBin,
        [
          // Closing a shared connection must not interrupt a pending browser login.
          ...(process.platform === 'win32' ? [] : ['-S', 'none']),
          ...sshArgs(session.ssh, { batchMode: false, tty: true }),
          remoteClaudeAuthCommand()
        ],
        {
          windowsHide: true,
          env: cleanEnv()
        }
      )
    } else {
      proc = spawn(localClaudeAuthExecutable(), ['auth', 'login', '--claudeai'], {
        cwd: session.cwd,
        windowsHide: true,
        env: cleanEnv()
      })
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? sshErrorMessage(error) : String(error) }
  }

  if (session.provider === 'claude') {
    session.claudeUsageProbe?.kill()
    session.claudeUsageProbe = undefined
    session.claudeUsageProbeLastAt = undefined
    if (session.rateLimitUsages?.size) {
      session.rateLimitUsages.clear()
      session.rateLimitUsage = undefined
      emitUsageUpdate(session)
    }
  }
  session.authProcess = proc
  session.authRemotePid = undefined
  session.authStdoutBuffer = undefined
  session.authUrlBuffers = { stdout: '', stderr: '' }
  session.authUrlFound = false
  emit(session, { type: 'auth:started', sessionId: session.id, source: session.source })
  emit(session, { type: 'status', sessionId: session.id, status: 'waiting_user' })

  proc.stdout.on('data', (chunk: Buffer) => {
    if (session.authProcess === proc) emitAuthOutput(session, chunk, 'stdout')
  })
  proc.stderr.on('data', (chunk: Buffer) => {
    if (session.authProcess === proc) emitAuthOutput(session, chunk, 'stderr')
  })
  proc.stdin.on('error', () => {
    /* SSH or the auth CLI may close stdin after browser-based auth completes. */
  })
  proc.on('error', (error) => {
    if (session.authProcess !== proc) return
    if (session.authProcess === proc) session.authProcess = undefined
    stopClaudeAuthCallbackForward(session)
    const message = sshErrorMessage(error)
    emit(session, {
      type: 'auth:done',
      sessionId: session.id,
      ok: false,
      exitCode: null,
      message
    })
    emit(session, { type: 'status', sessionId: session.id, status: 'error' })
    refreshAgentAuthStatus(session)
  })
  proc.on('close', (code) => {
    if (session.authProcess !== proc) return
    if (session.authProcess === proc) session.authProcess = undefined
    stopClaudeAuthCallbackForward(session)
    const ok = code === 0
    emit(session, {
      type: 'auth:done',
      sessionId: session.id,
      ok,
      exitCode: code,
      message: ok
        ? `${label} 로그인이 완료되었습니다.`
        : session.source === 'ssh' && session.provider === 'claude' && code === 255
          ? 'SSH 연결이 종료되었습니다(255). 연결을 확인한 뒤 /login으로 새 인증 주소를 받아 주세요.'
          : `${label} 로그인 종료: code=${code ?? 'unknown'}`
    })
    if (ok) {
      emitAuthStatus(session, 'authenticated', `${label} 로그인이 완료되었습니다.`)
      if (session.provider === 'codex') {
        session.codexProcess?.kill()
        session.codexProcess = undefined
        session.codexInitialized = false
      }
    }
    emit(session, { type: 'status', sessionId: session.id, status: ok ? 'idle' : 'error' })
    refreshAgentAuthStatus(session)
  })

  return { ok: true }
}

export function sendAgentAuthInput(sessionId: string, input: AgentAuthInput): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (!session.authProcess) return { ok: false, error: '실행 중인 로그인 절차가 없습니다.' }
  session.authProcess.stdin.write(`${input.text}\n`)
  return { ok: true }
}

function shouldAutoAllow(session: AgentSession, toolName: string): boolean {
  const project = projectToolDecision(toolName, session.permissionMode)
  if (project) return project === 'allow' && Boolean(session.projectMcp) && !projectSessionError(session)
  const managed = managedToolDecision(toolName, session.permissionMode)
  if (managed) return managed === 'allow' && !session.managedAccountInvalid && session.managedMcp?.epoch === agentMcpAccountEpoch()
  if (session.permissionMode === 'bypassPermissions') return true
  if (READ_ONLY_TOOLS.has(toolName)) return true
  if (session.permissionMode === 'acceptEdits' && EDIT_TOOLS.has(toolName)) return true
  return false
}

const COMPARE_FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

interface PreparedCompareToolInput {
  input: Record<string, unknown>
  redirected: boolean
  originalPath?: string
  targetPath?: string
  needsCopyFromOriginal?: boolean
  note?: string
}

function prepareCompareToolInput(
  session: AgentSession,
  toolName: string,
  input: Record<string, unknown>
): PreparedCompareToolInput {
  if (!session.compareMode || !COMPARE_FILE_WRITE_TOOLS.has(toolName)) {
    return { input, redirected: false }
  }
  const pathKey = toolName === 'NotebookEdit' ? 'notebook_path' : 'file_path'
  const rawPath = stringValue(input[pathKey])
  if (!rawPath) return { input, redirected: false }
  const suffix = (session.compareMode.versionSuffix || compareVersionSuffix(session.compareMode.provider))
    .trim()
    .toLowerCase()
  if (!shouldRedirectCompareWritePath(rawPath, suffix)) {
    return { input, redirected: false }
  }
  const targetPath = compareVersionPath(rawPath, suffix)
  if (targetPath === rawPath) return { input, redirected: false }
  const originalName = basename(rawPath)
  const targetName = basename(targetPath)
  return {
    input: { ...input, [pathKey]: targetPath },
    redirected: true,
    originalPath: rawPath,
    targetPath,
    needsCopyFromOriginal: toolName !== 'Write',
    note: `비교 모드: 원본(${originalName}) 대신 ${targetName} 복사본에 반영합니다.`
  }
}

function ensureLocalCompareCopy(session: AgentSession, prepared: PreparedCompareToolInput): void {
  if (!prepared.redirected || !prepared.needsCopyFromOriginal || !prepared.originalPath || !prepared.targetPath) return
  const originalAbs = isAbsolute(prepared.originalPath) ? prepared.originalPath : join(session.cwd, prepared.originalPath)
  const targetAbs = isAbsolute(prepared.targetPath) ? prepared.targetPath : join(session.cwd, prepared.targetPath)
  if (!existsSync(originalAbs) || existsSync(targetAbs)) return
  mkdirSync(dirname(targetAbs), { recursive: true })
  copyFileSync(originalAbs, targetAbs)
}

function requestPermission(
  session: AgentSession,
  toolName: string,
  input: Record<string, unknown>,
  options: {
    signal: AbortSignal
    suggestions?: PermissionUpdate[]
    blockedPath?: string
    decisionReason?: string
    title?: string
    displayName?: string
    description?: string
    toolUseID: string
  }
): Promise<PermissionResult> {
  if (projectToolName(toolName) && (!session.projectMcp || projectSessionError(session) || projectToolDecision(toolName, session.permissionMode) === 'deny')) return Promise.resolve({ behavior: 'deny', message: '이 프로젝트 연결에서 허용되지 않은 작업입니다.' })
  if (managedToolName(toolName) && (session.managedAccountInvalid || session.managedMcp?.epoch !== agentMcpAccountEpoch() || managedToolDecision(toolName, session.permissionMode) === 'deny')) return Promise.resolve({ behavior: 'deny', message: '이 할일 연결에서 허용되지 않은 작업입니다.' })
  if (isAskUserQuestionTool(toolName)) {
    return new Promise<PermissionResult>((resolve) => {
      const handled = awaitQuestionPermissionAnswer(
        session,
        toolName,
        input,
        options.toolUseID || randomUUID(),
        (result) => resolve(result),
        options.signal
      )
      // 질문 파싱이 안 되는 입력이면 그대로 허용해 CLI가 "무응답"으로 처리하게 둔다.
      if (!handled) resolve({ behavior: 'allow', updatedInput: input, toolUseID: options.toolUseID } as PermissionResult)
    })
  }
  const preparedCompare = prepareCompareToolInput(session, toolName, input)
  const effectiveInput = preparedCompare.input
  const effectiveDescription = [options.description, preparedCompare.note].filter(Boolean).join('\n') || undefined
  if (shouldAutoAllow(session, toolName) || isDepartmentReadOnlyToolAllowed(session.activeDepartmentTools, toolName)) {
    try {
      ensureLocalCompareCopy(session, preparedCompare)
    } catch (error) {
      return Promise.resolve({
        behavior: 'deny',
        message: `비교 모드 복사본 생성에 실패했습니다: ${error instanceof Error ? error.message : String(error)}`,
        toolUseID: options.toolUseID
      } as PermissionResult)
    }
    return Promise.resolve({
      behavior: 'allow',
      updatedInput: effectiveInput,
      toolUseID: options.toolUseID
    } as PermissionResult)
  }
  const requestId = options.toolUseID || randomUUID()
  const toolUseId = options.toolUseID || requestId
  const request: AgentPermissionRequest = {
    requestId,
    sessionId: session.id,
    toolUseId,
    toolName,
    input: effectiveInput,
    inputPreview: safeJsonPreview(effectiveInput),
    title: options.title,
    displayName: options.displayName,
    description: effectiveDescription,
    blockedPath: options.blockedPath,
    decisionReason: options.decisionReason
  }

  emit(session, { type: 'permission:request', request })
  emit(session, { type: 'status', sessionId: session.id, status: 'waiting_permission' })

  return new Promise<PermissionResult>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (
      value: PermissionResult,
      decision: 'allow' | 'reject',
      emitWorking = false
    ): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      session.pendingPermissions.delete(requestId)
      if (decision === 'allow') {
        try {
          ensureLocalCompareCopy(session, preparedCompare)
        } catch (error) {
          emit(session, { type: 'permission:resolved', sessionId: session.id, requestId, decision: 'reject' })
          resolve({
            behavior: 'deny',
            message: `비교 모드 복사본 생성에 실패했습니다: ${error instanceof Error ? error.message : String(error)}`,
            toolUseID: toolUseId
          } as PermissionResult)
          return
        }
      }
      emit(session, { type: 'permission:resolved', sessionId: session.id, requestId, decision })
      if (emitWorking) emit(session, { type: 'status', sessionId: session.id, status: 'working' })
      resolve({ ...value, toolUseID: toolUseId } as PermissionResult)
    }
    const onAbort = (): void => {
      finish(
        {
          behavior: 'deny',
          message: '권한 요청이 취소되었습니다.',
          interrupt: true,
          decisionClassification: 'user_reject'
        },
        'reject'
      )
    }
    timer = responseTimer(session, () => {
      finish(
        {
          behavior: 'deny',
          message: '권한 요청 시간이 초과되었습니다.',
          decisionClassification: 'user_reject'
        },
        'reject'
      )
    }, PERMISSION_TIMEOUT_MS)
    session.pendingPermissions.set(requestId, {
      sessionId: session.id,
      toolUseId,
      input: effectiveInput,
      suggestions: options.suggestions,
      finish,
      timer
    })
    options.signal.addEventListener('abort', onAbort, { once: true })
    if (options.signal.aborted) onAbort()
  })
}

function runGit(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: GIT_WORKTREE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (error) {
          reject(new Error([error.message, err, out].filter(Boolean).join('\n').trim()))
          return
        }
        resolve({ stdout: out, stderr: err })
      }
    )
  })
}

function pathName(value: string): string {
  const clean = value.replace(/[\\/]+$/, '')
  return clean.split(/[\\/]/).filter(Boolean).pop() || 'worktree'
}

function safeBranchPart(value: string): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized.slice(0, 48) || 'worktree'
}

function safePathPart(value: string, maxLength = 96): string {
  const normalized =
    value
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'worktree'
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 17)}-${normalized.slice(-16)}`
}

function timestampSlug(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('')
}

function defaultForkBranch(root: string, cwd: string): string {
  return `codex/fork-${safeBranchPart(pathName(cwd) || pathName(root))}-${timestampSlug()}`
}

function worktreeLeaf(branchName: string): string {
  return safePathPart(branchName.replace(/[\\/]+/g, '-'))
}

function childCwdForWorktree(root: string, cwd: string, worktreeRoot: string): string {
  const child = relative(root, cwd)
  if (
    !child ||
    child === '..' ||
    child.startsWith('../') ||
    child.startsWith('..\\') ||
    /^[A-Za-z]:/.test(child)
  ) {
    return worktreeRoot
  }
  const target = join(worktreeRoot, child)
  return existsSync(target) ? target : worktreeRoot
}

export async function createAgentWorktreeFork(
  input: AgentWorktreeForkInput
): Promise<AgentWorktreeForkResult> {
  const cwd = input.cwd.trim()
  if (!cwd) return { ok: false, error: 'worktree를 만들 cwd가 필요합니다.' }

  try {
    const rootResult = await runGit(['-C', cwd, 'rev-parse', '--show-toplevel'])
    const root = rootResult.stdout.trim()
    if (!root) return { ok: false, error: 'Git 저장소 루트를 찾을 수 없습니다.' }

    const baseBranch = input.branchName?.trim() || defaultForkBranch(root, cwd)
    await runGit(['check-ref-format', '--branch', baseBranch])

    const worktreeBase = join(dirname(root), `${basename(root)}-worktrees`)
    await mkdir(worktreeBase, { recursive: true })

    let lastError = ''
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const branchName = attempt === 0 ? baseBranch : `${baseBranch}-${attempt + 1}`
      const worktreeRoot = join(worktreeBase, worktreeLeaf(branchName))
      try {
        await runGit(['-C', root, 'worktree', 'add', '-b', branchName, worktreeRoot, 'HEAD'])
        return {
          ok: true,
          path: childCwdForWorktree(root, cwd, worktreeRoot),
          root: worktreeRoot,
          branchName
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        if (input.branchName || !/already exists|exists|사용 중|이미/i.test(lastError)) break
      }
    }
    return { ok: false, error: lastError || 'Git worktree 생성에 실패했습니다.' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function prefetchClaudeSlashCommands(session: AgentSession): void {
  if (session.provider !== 'claude' || session.running || session.remoteRestoring || session.commandProbe) return
  if (session.source === 'ssh' && !session.ssh) return

  const abortController = new AbortController()
  session.commandProbe = abortController

  void (async () => {
    try {
      const init = await readClaudeInitMessage(session, abortController)
      const commands = normalizeAgentSlashCommands(init?.slash_commands ?? init?.commands)
      if (commands.length === 0 || abortController.signal.aborted || sessions.get(session.id) !== session) return
      session.slashCommands = commands
      emit(session, { type: 'session:commands', sessionId: session.id, commands })
    } catch {
      /* Slash commands are progressive enhancement; the agent still works without them. */
    } finally {
      abortController.abort()
      if (session.commandProbe === abortController) session.commandProbe = undefined
    }
  })()
}

// 열린 대화의 작업폴더가 바뀌었을 때(사건 작업폴더 재지정 등): 같은 컴퓨터면 다음 턴부터
// 새 폴더에서 실행하도록 예약한다. 예전에는 컨텍스트의 draftsFolder만 바뀌고 실행 cwd는
// 처음 폴더(예: 홈)에 남았다.
function requestSessionCwdChange(session: AgentSession, opts: AgentCreateOptions): string | undefined {
  if (!opts.cwd || session.workspaceContext?.kind === 'project' || opts.workspaceContext?.kind === 'project') return undefined
  const target = opts.cwd
  if (sameCwd(target, session.pendingCwd ?? session.cwd)) return undefined
  const nextSource = opts.source ?? 'local'
  const current = session.ssh
  const expected = nextSource === 'ssh' ? opts.ssh : undefined
  if (session.source !== nextSource || Boolean(current) !== Boolean(expected) ||
    (current && expected && (current.host !== expected.host || current.user !== expected.user || (current.port ?? 22) !== (expected.port ?? 22)))) {
    return '다른 컴퓨터의 작업폴더로는 이 대화를 옮길 수 없습니다. 새 대화를 열어 주세요.'
  }
  session.pendingCwd = sameCwd(target, session.cwd) ? undefined : target
  return undefined
}

// 일괄 이동(caseSessionMigration): 이 대화가 지금 실행 중이면 기록을 옮기지 않는다.
export function agentResumeSessionBusy(resumeSessionId: string): boolean {
  return [...sessions.values()].some((session) => session.resumeSessionId === resumeSessionId &&
    Boolean(session.running || session.remoteRestoring || session.remoteProcess || session.queue.length))
}

// 일괄 이동 뒤 열려 있는 같은 대화는 다음 턴부터 옮긴 폴더에서 이어 실행한다.
export function retargetAgentSessionsByResume(resumeSessionId: string, cwd: string): void {
  for (const session of sessions.values()) {
    if (session.resumeSessionId !== resumeSessionId || session.workspaceContext?.kind === 'project') continue
    session.pendingCwd = sameCwd(cwd, session.cwd) ? undefined : cwd
  }
}

export function createAgentSession(opts: AgentCreateOptions, webContents: WebContents): AgentCommandResult {
  const existing = sessions.get(opts.id)
  if (projectWorkspaceUpdating(existing ?? opts)) return { ok: false, error: PROJECT_WORKSPACE_UPDATING }
  if (existing && opts.provider && existing.provider !== opts.provider &&
      (existing.provider === 'antigravity' || opts.provider === 'antigravity')) {
    return { ok: false, error: '실행 중인 대화와 선택한 Agent가 다릅니다. 새 대화에서 시작해 주세요.' }
  }
  if ((opts.provider ?? existing?.provider) === 'antigravity' &&
      (opts.workspaceContext?.kind === 'project' || opts.workspaceContext?.todoManagement !== undefined ||
        opts.tools || opts.allowedTools || opts.disallowedTools)) {
    return { ok: false, error: 'Antigravity는 일반·폴더·사건 대화에서 사용할 수 있습니다.' }
  }
  const projectError = projectSessionError(existing ?? { source: opts.source ?? 'local', workspaceContext: opts.workspaceContext }, opts.workspaceContext)
  if (projectError) return { ok: false, error: projectError }
  if (existing) {
    const cwdChangeError = requestSessionCwdChange(existing, opts)
    if (cwdChangeError) return { ok: false, error: cwdChangeError }
    existing.context = opts.context?.trim() || existing.context
    if (opts.workspaceContext) existing.workspaceContext = opts.workspaceContext
    if (opts.compareMode) existing.compareMode = opts.compareMode
    attach(existing, webContents)
    emit(existing, {
      type: 'session:init',
      sessionId: existing.id,
      title: existing.title,
      cwd: existing.cwd,
      provider: existing.provider,
      source: existing.source,
      ...(existing.slashCommands?.length ? { slashCommands: existing.slashCommands } : {})
    })
    if (existing.authStatus) {
      emit(existing, { type: 'auth:status', sessionId: existing.id, state: existing.authStatus })
    } else {
      refreshAgentAuthStatus(existing)
    }
    emitCurrentSessionStatus(existing)
    emitUsageUpdate(existing)
    if (existing.provider === 'antigravity') refreshAntigravityQuota(existing)
    if (existing.provider === 'claude') {
      if (existing.authStatus === 'authenticated') refreshClaudeUsageSummary(existing)
      prefetchClaudeSlashCommands(existing)
    }
    return { ok: true }
  }
  if (!opts.cwd) return { ok: false, error: 'Agent 세션 cwd가 필요합니다.' }
  if (opts.source === 'ssh' && !opts.ssh) {
    return { ok: false, error: '원격 Agent 세션에 SSH 연결 정보가 필요합니다.' }
  }
  if (opts.provider === 'antigravity' && opts.ssh && opts.source !== 'ssh') {
    return { ok: false, error: '원격 Antigravity 대화에는 SSH 실행 위치가 필요합니다.' }
  }
  const source = opts.source ?? 'local'
  const provider = resolveAgentProvider(opts.provider, source)

  const session: AgentSession = {
    id: opts.id,
    cwd: opts.cwd,
    title: opts.title,
    provider,
    model: opts.model,
    permissionMode: opts.permissionMode ?? 'ask',
    resumeSessionId: opts.resumeSessionId,
    claudeFreshConversation: provider === 'claude' && !opts.resumeSessionId,
    codexThreadId: provider === 'codex' ? opts.resumeSessionId : undefined,
    tools: opts.tools,
    allowedTools: opts.allowedTools,
    disallowedTools: opts.disallowedTools,
    source,
    ssh: opts.ssh,
    context: opts.context?.trim() || undefined,
    workspaceContext: opts.workspaceContext,
    compareMode: opts.compareMode,
    authStatus: provider === 'antigravity' ? undefined : 'checking',
    viewers: new Map(),
    pendingPermissions: new Map(),
    pendingDialogs: new Map(),
    dialogs: new Map(),
    assistantMessages: new Set(),
    assistantText: new Map(),
    assistantStreamed: new Set(),
    previewMessages: [],
    startedTools: new Set(),
    queue: [],
    codexActiveWork: new Set(),
    tokenUsage: emptyTokenUsage(),
    rateLimitUsages: new Map()
  }
  sessions.set(opts.id, session)
  if (provider === 'claude' && opts.resumeSessionId) {
    session.usageHydration = readSessionTokenUsage(opts.resumeSessionId, opts.ssh)
      .then((usage) => {
        if (!usage || sessions.get(session.id) !== session) return
        session.tokenUsage = addTokenUsage(session.tokenUsage, usage, session.tokenUsage.turns + usage.turns)
        session.tokenUsage.lastTurnTokens = usage.lastTurnTokens
        session.tokenUsage.updatedAt = usage.updatedAt
        emitUsageUpdate(session)
      })
      .catch(() => {
        /* A missing transcript must not block resuming the session. */
      })
  }
  attach(session, webContents)
  emit(session, {
    type: 'session:init',
    sessionId: session.id,
    title: session.title,
    cwd: session.cwd,
    provider: session.provider,
    source: session.source
  })
  emit(session, { type: 'status', sessionId: session.id, status: 'idle' })
  emitUsageUpdate(session)
  if (provider === 'antigravity') refreshAntigravityQuota(session)
  if (source === 'ssh') {
    restoreRemoteSession(session)
  } else if (session.provider === 'claude' || session.provider === 'codex') {
    refreshAgentAuthStatus(session)
  }
  if (session.provider === 'claude') {
    prefetchClaudeSlashCommands(session)
  }
  return { ok: true }
}

export function getAgentSessionSnapshot(
  sessionId: string,
  opts?: AgentSessionSnapshotOptions
): AgentSessionSnapshotResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  const includeMessages = Boolean(opts?.includeMessages)
  const messages = includeMessages
    ? (session.previewMessages ?? [])
        .filter((m) => m.text.trim().length > 0)
        .slice(-40)
        .map((m) => ({
          id: m.id,
          role: m.role,
          text: clipSessionPreviewText(m.text),
          ...(m.timestamp !== undefined ? { timestamp: m.timestamp } : {})
        }))
    : undefined
  return {
    ok: true,
    session: {
      id: session.id,
      cwd: session.cwd,
      title: session.title,
      sessionTitle: session.generatedTitle || clipForTitlePrompt(session.firstUserText, 48) || undefined,
      provider: session.provider,
      source: session.source,
      resumeSessionId: session.resumeSessionId,
      workspaceContext: session.workspaceContext,
      ...(includeMessages
        ? {
            firstUserText: session.firstUserText,
            turnCount: session.turnCount,
            model: session.model,
            messages
          }
        : {})
    }
  }
}

function isEmptyAgentInput(input: AgentSendInput): boolean {
  return !input.text.trim() && (!input.attachments || input.attachments.length === 0)
}

function agentInputDisplayText(input: AgentSendInput): string {
  return input.displayText?.trim() || input.text
}

function codexModelOption(value: unknown): AgentModelOption | undefined {
  const record = asRecord(value)
  const model = stringValue(record?.model) ?? stringValue(record?.id)
  if (!record || !model) return undefined
  const supportedReasoningEfforts = unknownArray(record.supportedReasoningEfforts).flatMap((item) => {
    const effort = asRecord(item)
    const reasoningEffort = stringValue(effort?.reasoningEffort)
    if (!effort || !reasoningEffort) return []
    const description = stringValue(effort.description)
    return [{ reasoningEffort, ...(description ? { description } : {}) }]
  })
  return {
    id: stringValue(record.id) ?? model,
    model,
    displayName: stringValue(record.displayName) ?? model,
    description: stringValue(record.description),
    isDefault: Boolean(record.isDefault),
    ...(supportedReasoningEfforts.length > 0 ? { supportedReasoningEfforts } : {}),
    ...(stringValue(record.defaultReasoningEffort)
      ? { defaultReasoningEffort: stringValue(record.defaultReasoningEffort) }
      : {})
  }
}

function claudeModelOption(value: unknown): AgentModelOption | undefined {
  const record = asRecord(value)
  const model = stringValue(record?.value)
  if (!record || !model) return undefined
  const description = stringValue(record.description)
  const efforts = stringArrayValue(record.supportedEffortLevels)
    .filter((effort) => claudeEffort(effort))
    .map((reasoningEffort) => ({ reasoningEffort }))
  return {
    id: model,
    model,
    displayName: stringValue(record.displayName) ?? model,
    resolvedModel:
      stringValue(record.resolvedModel) ?? (model === 'default' ? description?.split(/\s+(?:with\b|·)/, 1)[0] : undefined),
    description,
    isDefault: model === 'default',
    ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {})
  }
}

function antigravityInfoArgs(session: AgentSession, args: string[]): string[] {
  if (session.source !== 'ssh') return args
  if (!session.ssh) throw new Error('SSH 연결 정보가 없습니다.')
  const command = `cd ${shq(session.cwd)} && exec env PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" agy ${args.map(shq).join(' ')}`
  return [...sshArgs(session.ssh), `exec $SHELL -ilc ${shq(command)}`]
}

function antigravityQuotaLimits(stdout: string): AgentRateLimitUsage[] {
  const limits: AgentRateLimitUsage[] = []
  let report
  try { report = JSON.parse(stdout) } catch { return limits }
  if (report?.status !== 'SUCCESS' || report?.command?.name !== 'usage') return limits
  for (const group of unknownArray(report.command.data?.groups).map(asRecord)) {
    for (const bucket of unknownArray(group?.buckets).map(asRecord)) {
      if (!bucket || bucket.disabled === true) continue
      const fraction = numberValue(bucket.remaining_fraction)
      const amount = numberValue(bucket.remaining_amount)
      const remainingPercent = fraction !== undefined && fraction >= 0 && fraction <= 1 ? fraction * 100 : undefined
      const remainingAmount = amount !== undefined && amount >= 0 ? amount : undefined
      if (remainingPercent === undefined && remainingAmount === undefined) continue
      const label = [...new Set([group?.name, bucket.name, bucket.window].map(stringValue).filter(Boolean))].join(' · ')
      const reset = Date.parse(stringValue(bucket.reset_time) ?? '')
      limits.push({
        rateLimitType: `antigravity:${label || stringValue(bucket.id) || '한도'}`,
        remainingPercent, remainingAmount,
        resetsAt: Number.isFinite(reset) ? reset : undefined,
        status: (remainingPercent ?? remainingAmount) === 0 ? 'rejected' : 'allowed',
        updatedAt: Date.now()
      })
    }
  }
  return limits
}

function refreshAntigravityQuota(session: AgentSession): void {
  session.antigravityQuotaProbe?.abort()
  const probe = new AbortController()
  session.antigravityQuotaProbe = probe
  const remote = session.source === 'ssh'
  const args = antigravityInfoArgs(session, ['--output-format', 'json', '--print', '/usage'])
  execFile(remote ? sshBin : antigravityExecutable(), args, {
    cwd: remote ? undefined : session.cwd, env: cleanEnv(), signal: probe.signal,
    timeout: 15_000, windowsHide: true, maxBuffer: 256 * 1024
  }, (error, stdout) => {
    if (probe.signal.aborted || sessions.get(session.id) !== session) return
    session.antigravityQuotaProbe = undefined
    const limits = error ? [] : antigravityQuotaLimits(cleanProcessText(stdout))
    session.rateLimitUsages = new Map(limits.map(limit => [rateLimitUsageKey(limit), limit]))
    session.rateLimitUsage = primaryRateLimitUsage(limits)
    emitUsageUpdate(session)
  }).stdin?.end()
}

function listAntigravityModels(session: AgentSession): Promise<AgentModelListResult> {
  const remote = session.source === 'ssh'
  if (remote && !session.ssh) return Promise.resolve({ ok: false, error: 'SSH 연결 정보가 없습니다.' })
  const args = antigravityInfoArgs(session, ['models'])
  return new Promise(resolve => {
    execFile(remote ? sshBin : antigravityExecutable(), args, {
      cwd: remote ? undefined : session.cwd, env: cleanEnv(), timeout: 30_000, windowsHide: true, maxBuffer: 256 * 1024
    }, (error, stdout, stderr) => {
      if (error) {
        const host = remote ? 'SSH 서버' : '이 컴퓨터'
        const login = isAuthFailureOutput(stderr) || /authentication required|accounts\.google\.com/i.test(stderr)
        const detail = login ? (remote ? ANTIGRAVITY_REMOTE_LOGIN_MESSAGE : ANTIGRAVITY_LOGIN_MESSAGE)
          : error.killed ? 'Antigravity 모델 목록을 불러오는 시간이 초과되었습니다.'
          : `${host}에서 agy models를 실행할 수 없습니다. CLI 설치와 연결 상태를 확인해 주세요.`
        resolve({ ok: false, error: detail })
        return
      }
      const models: AgentModelOption[] = []
      for (const line of cleanProcessText(stdout).split('\n')) {
        const match = /^([^\s]+)\t([^\t]+)$/.exec(line.trim())
        if (match) models.push({ id: match[1], model: match[1], displayName: match[2].trim() })
      }
      resolve(models.length ? { ok: true, models, selectedModel: session.model }
        : { ok: false, error: 'Antigravity CLI가 선택 가능한 모델을 반환하지 않았습니다.' })
    }).stdin?.end()
  })
}

export async function listAgentModels(sessionId: string): Promise<AgentModelListResult> {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (projectWorkspaceUpdating(session)) return { ok: false, error: PROJECT_WORKSPACE_UPDATING }
  // A restored Codex turn owns its app-server until cleanup. Let queued prompts
  // run first, then share one lookup across the picker and startup prefetch.
  if (session.pendingModelList) return session.pendingModelList.promise
  if (session.remoteRestoring || (session.source === 'ssh' &&
      (session.authStatus === 'checking' || (session.provider === 'codex' && session.running)))) {
    let resume!: () => void
    const ready = new Promise<void>(resolve => { resume = resolve })
    const promise = ready.then(() => {
      session.pendingModelList = undefined
      if (sessions.get(sessionId) !== session || session.detached) {
        return { ok: false, error: 'Agent 세션이 닫혔습니다.' }
      }
      if (session.authStatus === 'unauthenticated' || session.authStatus === 'unavailable' || session.authStatus === 'error') {
        return { ok: false, error: '모델 목록을 불러오려면 로그인 상태를 확인해 주세요.' }
      }
      return listAgentModels(sessionId)
    })
    session.pendingModelList = { promise, resume }
    return promise
  }
  if (session.provider === 'antigravity') return listAntigravityModels(session)
  if (session.provider === 'claude') {
    const abortController = new AbortController()
    try {
      const init = await readClaudeControlInit(session, abortController)
      const models = unknownArray(init?.models)
        .map(claudeModelOption)
        .filter((model): model is AgentModelOption => Boolean(model))
      return { ok: true, models, selectedModel: session.model, selectedReasoningEffort: session.reasoningEffort }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      abortController.abort()
    }
  }
  try {
    await ensureCodexInitialized(session, { direct: true, timeoutMs: 20_000 })
    const models: AgentModelOption[] = []
    let cursor: string | null | undefined
    for (let page = 0; page < 5; page++) {
      const result = asRecord(
        await codexRequest(
          session,
          'model/list',
          {
            cursor,
            limit: 50,
            includeHidden: false
          },
          20_000
        )
      )
      for (const item of unknownArray(result?.data)) {
        const option = codexModelOption(item)
        if (option) models.push(option)
      }
      cursor = stringValue(result?.nextCursor)
      if (!cursor) break
    }
    const configResult = asRecord(await codexRequest(session, 'config/read', {
      cwd: session.cwd,
      includeLayers: false
    }, 10_000).catch(() => undefined))
    const config = asRecord(configResult?.config)
    const configuredModel = stringValue(config?.model)
    if (configuredModel) {
      if (!models.some((model) => model.model === configuredModel)) {
        models.push({ id: configuredModel, model: configuredModel, displayName: configuredModel })
      }
      for (const model of models) model.isDefault = model.model === configuredModel
    }
    const defaultOption = models.find((model) => model.isDefault)
    const configuredEffort = stringValue(config?.model_reasoning_effort)
    if (defaultOption && configuredEffort) defaultOption.defaultReasoningEffort = configuredEffort
    return { ok: true, models, selectedModel: session.model, selectedReasoningEffort: session.reasoningEffort }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function setAgentModel(sessionId: string, model?: string, reasoningEffort?: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (session.provider === 'antigravity' && reasoningEffort) {
    return { ok: false, error: 'Antigravity의 추론 수준은 모델 목록에서 선택해 주세요.' }
  }
  if (session.provider === 'claude' && reasoningEffort && !claudeEffort(reasoningEffort)) {
    return { ok: false, error: '지원하지 않는 Claude reasoning effort입니다.' }
  }
  const nextModel = model?.trim() || undefined
  if (session.provider === 'antigravity' && nextModel && (nextModel.startsWith('-') || /[\x00-\x1f\x7f]/.test(nextModel))) {
    return { ok: false, error: '올바른 Antigravity 모델 ID를 입력해 주세요.' }
  }
  if (session.model !== nextModel) {
    session.contextUsage = undefined
    emitUsageUpdate(session)
  }
  session.model = nextModel
  session.reasoningEffort = reasoningEffort?.trim() || undefined
  const label = [
    `모델: ${session.model ?? '기본값'}`,
    ...(session.provider === 'antigravity' ? [] : [`Effort: ${session.reasoningEffort ?? '기본값'}`])
  ].join('\n')
  emitProcessEvent(
    session,
    `${session.provider}-model-${Date.now()}`,
    `${session.provider === 'antigravity' ? 'Antigravity' : session.provider === 'codex' ? 'Codex' : 'Claude'} 모델`,
    label,
    'done'
  )
  return { ok: true }
}

function codexListSummary(title: string, result: unknown): string {
  const record = asRecord(result)
  const data = unknownArray(record?.data)
  if (data.length === 0) return `${title}\n\n${safeJsonPreview(result, 2400)}`
  const lines = [title, '']
  for (const item of data.slice(0, 40)) {
    const entry = asRecord(item)
    const name =
      stringValue(entry?.displayName) ??
      stringValue(entry?.name) ??
      stringValue(entry?.title) ??
      stringValue(entry?.id) ??
      safeJsonPreview(item, 120)
    const description = stringValue(entry?.description)
    lines.push(description ? `- ${name}: ${description}` : `- ${name}`)
  }
  if (data.length > 40) lines.push(`- ... ${data.length - 40}개 더 있음`)
  return lines.join('\n')
}

function codexStatusSummary(session: AgentSession): string {
  return [
    `Provider: ${session.provider}`,
    `Source: ${session.source}`,
    `CWD: ${session.cwd}`,
    `Thread: ${session.codexThreadId ?? '아직 시작 안 됨'}`,
    `Model: ${session.model ?? '기본값'}`,
    `Effort: ${session.reasoningEffort ?? '기본값'}`,
    `Permissions: ${session.permissionMode}`,
    `Turns: ${session.tokenUsage.turns}`,
    `Tokens: ${session.tokenUsage.totalTokens}`
  ].join('\n')
}

function codexPermissionModeFromSlash(argument: string): AgentPermissionMode | undefined {
  const value = argument.trim().toLowerCase()
  if (!value || value === 'status') return undefined
  if (value === 'ask' || value === 'confirm') return 'ask'
  if (value === 'plan' || value === 'read-only' || value === 'readonly') return 'plan'
  if (value === 'accept-edits' || value === 'acceptedits' || value === 'edits') return 'acceptEdits'
  if (value === 'auto' || value === 'bypass' || value === 'full-auto') return 'bypassPermissions'
  if (value === 'deny' || value === 'dontask' || value === 'donotask') return 'dontAsk'
  return undefined
}

async function runCodexSlashCommand(
  session: AgentSession,
  command: string,
  argument = ''
): Promise<AgentCommandResult> {
  const name = normalizeSlashCommandName(command)?.toLowerCase()
  if (!name) return { ok: false, error: 'Slash command가 비어 있습니다.' }
  if (session.remoteRestoring) return { ok: false, error: '원격 작업을 확인한 뒤 다시 실행해 주세요.' }
  if (session.running) return { ok: false, error: 'Codex 작업이 끝난 뒤 실행해 주세요.' }

  const emitSlash = (title: string, text: string, status: string = 'done'): void => {
    emitProcessEvent(session, `codex-slash-${name}-${Date.now()}`, title, text, status)
  }
  let mutation: AbortController | undefined
  const execution: { process?: AgentProcess } = {}

  try {
    assertManagedAccount(session)
    if (name === '/status') {
      emitSlash('/status', codexStatusSummary(session))
      return { ok: true }
    }

    if (name === '/permissions') {
      const nextMode = codexPermissionModeFromSlash(argument)
      if (nextMode) session.permissionMode = nextMode
      emitSlash('/permissions', `현재 권한 모드: ${session.permissionMode}`)
      return { ok: true }
    }

    if (name === '/new' || name === '/clear') {
      session.codexThreadId = undefined
      session.resumeSessionId = undefined
      session.codexThreadReady = false
      session.freshSession = true
      emitSlash(name, '새 Codex thread로 전환했습니다.')
      return { ok: true }
    }

    if (name === '/compact' || name === '/review') {
      startAgentTurn(session, { text: name }, name)
      return { ok: true }
    }

    await ensureCodexInitialized(session)

    if (name === '/mcp') {
      if (session.workspaceContext?.todoManagement || session.workspaceContext?.kind === 'project') return inspectAgentMcpStatus(session.id)
      const threadId = session.codexThreadId
      const result = await codexRequest(session, 'mcpServerStatus/list', {
        limit: 100,
        detail: 'full',
        ...(threadId ? { threadId } : {})
      })
      emitSlash('/mcp', codexListSummary('MCP 서버', result))
      return { ok: true }
    }

    if (name === '/plugins') {
      const result = await codexRequest(session, 'plugin/list', { cwds: [session.cwd] })
      emitSlash('/plugins', codexListSummary('플러그인', result))
      return { ok: true }
    }

    if (name === '/skills') {
      const result = await codexRequest(session, 'skills/list', { cwds: [session.cwd], forceReload: false })
      emitSlash('/skills', codexListSummary('스킬', result))
      return { ok: true }
    }

    if (name === '/hooks') {
      const result = await codexRequest(session, 'hooks/list', { cwds: [session.cwd] })
      emitSlash('/hooks', codexListSummary('훅', result))
      return { ok: true }
    }

    if (name === '/apps') {
      const result = await codexRequest(session, 'app/list', {
        limit: 100,
        ...(session.codexThreadId ? { threadId: session.codexThreadId } : {})
      })
      emitSlash('/apps', codexListSummary('앱/커넥터', result))
      return { ok: true }
    }

    if (name === '/usage') {
      const result = await codexRequest(session, 'account/usage/read')
      emitSlash('/usage', safeJsonPreview(result, 2400))
      return { ok: true }
    }

    if (name === '/diff') {
      const result = await codexRequest(session, 'gitDiffToRemote', { cwd: session.cwd })
      const diff = stringValue(asRecord(result)?.diff) ?? safeJsonPreview(result, 3600)
      emitSlash('/diff', diff || '변경된 diff가 없습니다.')
      return { ok: true }
    }

    if (name === '/archive' || (name === '/goal' && argument.trim())) {
      // These change a shared conversation even though they do not send a prompt.
      if (session.running) return { ok: false, error: 'Codex 작업이 끝난 뒤 실행해 주세요.' }
      mutation = new AbortController()
      session.running = mutation
      await ensureCodexThread(session, true, execution)
      if (mutation.signal.aborted) return { ok: false, error: '작업이 취소되었습니다.' }
    }

    if (name === '/goal') {
      const threadId = await ensureCodexThread(session)
      const objective = argument.trim()
      if (!objective) {
        const result = await codexRequest(session, 'thread/goal/get', { threadId })
        emitSlash('/goal', safeJsonPreview(result, 2000))
        return { ok: true }
      }
      if (objective === 'clear') {
        await codexRequest(session, 'thread/goal/clear', { threadId })
        emitSlash('/goal', '목표를 지웠습니다.')
        return { ok: true }
      }
      await codexRequest(session, 'thread/goal/set', { threadId, objective })
      emitSlash('/goal', `목표를 설정했습니다.\n${objective}`)
      return { ok: true }
    }

    if (name === '/archive') {
      const threadId = await ensureCodexThread(session)
      await codexRequest(session, 'thread/archive', { threadId })
      emitSlash('/archive', '현재 Codex thread를 보관했습니다.')
      return { ok: true }
    }

    const tuiOnly = new Set([
      '/agent',
      '/approve',
      '/btw',
      '/copy',
      '/debug-config',
      '/delete',
      '/exit',
      '/experimental',
      '/fast',
      '/feedback',
      '/fork',
      '/ide',
      '/import',
      '/init',
      '/keymap',
      '/logout',
      '/memories',
      '/mention',
      '/personality',
      '/ps',
      '/quit',
      '/raw',
      '/resume',
      '/sandbox-add-read-dir',
      '/side',
      '/statusline',
      '/stop',
      '/theme',
      '/title',
      '/vim'
    ])
    if (tuiOnly.has(name)) {
      emitSlash(
        name,
        `${name}은 Codex TUI 전용 명령입니다. 패널에서는 터미널 탭으로 Codex를 열어 실행해 주세요.`,
        'error'
      )
      return { ok: true }
    }
    return { ok: false, error: `${name} 명령은 아직 지원하지 않습니다.` }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (mutation) {
      if (execution.process) await stopCodexProcess(session, execution.process)
      if (session.running === mutation) {
        session.running = undefined
        startNextQueuedMessage(session)
      }
    }
  }
}

export async function runAgentSlashCommand(
  sessionId: string,
  command: string,
  argument?: string
): Promise<AgentCommandResult> {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (projectWorkspaceUpdating(session)) return { ok: false, error: PROJECT_WORKSPACE_UPDATING }
  if (session.provider !== 'codex') return { ok: false, error: '패널 slash command 실행은 Codex Agent에서만 지원합니다.' }
  return runCodexSlashCommand(session, command, argument)
}

function queuedTextPreview(input: AgentSendInput): string {
  const text = agentInputDisplayText(input).trim()
  if (text) return text
  return (input.attachments ?? []).map((attachment) => attachment.label).join(', ')
}

function rejectPendingPermissions(session: AgentSession, message: string): void {
  for (const pending of [...session.pendingPermissions.values()]) {
    pending.finish(
      {
        behavior: 'deny',
        message,
        toolUseID: pending.toolUseId,
        decisionClassification: 'user_reject'
      },
      'reject'
    )
  }
}

function approvedPermissionResult(pending: PendingPermission, remember?: boolean): PermissionResult {
  return {
    behavior: 'allow',
    updatedInput: pending.input,
    toolUseID: pending.toolUseId,
    decisionClassification: remember ? 'user_permanent' : 'user_temporary',
    ...(remember && pending.suggestions?.length ? { updatedPermissions: pending.suggestions } : {})
  }
}

function rejectedPermissionResult(pending: PendingPermission, message: string): PermissionResult {
  return {
    behavior: 'deny',
    message,
    toolUseID: pending.toolUseId,
    decisionClassification: 'user_reject'
  }
}

function cancelPendingDialogs(session: AgentSession): void {
  for (const [dialogId, pending] of session.pendingDialogs) {
    const answer: AgentDialogAnswer = { sessionId: session.id, dialogId, cancelled: true }
    pending.finish(pending.kind === 'codex-user-input' ? { answers: {} } : { behavior: 'cancelled' }, answer)
  }
  session.pendingDialogs.clear()
}

function clearAgentQueue(session: AgentSession): void {
  const queueIds = session.queue.map((item) => item.queueId)
  if (queueIds.length === 0) return
  session.queue = []
  emit(session, { type: 'queue:cleared', sessionId: session.id, queueIds })
}

function interruptForImmediateInstruction(session: AgentSession): void {
  emitInterrupted(session, '현재 작업을 중단하고 새 지시를 바로 실행합니다.')
  emitProcessEvent(
    session,
    `steer-${Date.now()}`,
    '바로 지시하기',
    '현재 작업을 중단하고 새 지시를 바로 실행합니다.',
    'done'
  )
  rejectPendingPermissions(session, '사용자가 바로 지시하기로 현재 작업을 중단했습니다.')
  cancelPendingDialogs(session)
  session.running?.abort()
  session.commandProbe?.abort()
  session.commandProbe = undefined
  session.remoteProcess?.kill()
}

function enqueueAgentMessage(
  session: AgentSession,
  input: AgentSendInput,
  delivery: 'queue' | 'steer'
): QueuedAgentMessage {
  const queueId = randomUUID()
  const item: QueuedAgentMessage = {
    queueId,
    input: { ...input, delivery },
    delivery
  }
  if (delivery === 'steer') session.queue.unshift(item)
  else session.queue.push(item)
  emit(session, {
    type: 'queue:added',
    sessionId: session.id,
    queueId,
    text: queuedTextPreview(input),
    quote: input.quote,
    attachments: displayAgentAttachments(input.attachments),
    position: session.queue.findIndex((queued) => queued.queueId === queueId) + 1,
    delivery
  })
  return item
}

export function promoteQueuedAgentMessage(sessionId: string, queueId: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (session.authProcess) return { ok: false, error: '로그인 절차가 진행 중입니다.' }

  const index = session.queue.findIndex((item) => item.queueId === queueId)
  if (index < 0) return { ok: false, error: '대기 중인 지시를 찾을 수 없습니다.' }

  const [item] = session.queue.splice(index, 1)
  item.delivery = 'steer'
  item.input = { ...item.input, delivery: 'steer' }
  session.queue.unshift(item)
  emit(session, {
    type: 'queue:promoted',
    sessionId: session.id,
    queueId,
    position: 1
  })

  if (session.running) interruptForImmediateInstruction(session)
  else startNextQueuedMessage(session)
  return { ok: true }
}

export function removeQueuedAgentMessage(sessionId: string, queueId: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }

  const index = session.queue.findIndex((item) => item.queueId === queueId)
  if (index < 0) return { ok: false, error: '대기 중인 지시를 찾을 수 없습니다.' }

  session.queue.splice(index, 1)
  emit(session, { type: 'queue:removed', sessionId: session.id, queueId })
  return { ok: true }
}

function startNextQueuedMessage(session: AgentSession): void {
  session.pendingModelList?.resume()
  if (projectWorkspaceUpdating(session)) return
  if (session.running || session.authProcess || session.remoteRestoring || session.detached) return
  if (session.projectConnectionLost) return
  if (session.authStatus === 'checking' || session.authStatus === 'unauthenticated' || session.authStatus === 'unavailable') return
  const next = session.queue.shift()
  if (!next) return
  emit(session, { type: 'queue:started', sessionId: session.id, queueId: next.queueId })
  startAgentTurn(session, next.input)
}

function startAgentTurn(session: AgentSession, input: AgentSendInput, codexCommand?: '/compact' | '/review'): void {
  if (projectWorkspaceUpdating(session)) return
  const projectError = projectSessionError(session, input.workspaceContext)
  if (projectError) {
    emit(session, { type: 'error', sessionId: session.id, message: projectError, recoverable: true })
    return
  }
  if (session.workspaceContext?.todoManagement === false || input.workspaceContext?.todoManagement === false) {
    emit(session, { type: 'error', sessionId: session.id, message: '종료된 할일 연결입니다. 새 할일 Agent를 열어 주세요.', recoverable: true })
    return
  }
  session.commandProbe?.abort()
  session.commandProbe = undefined
  if (input.permissionMode) session.permissionMode = input.permissionMode
  if (input.compareMode) session.compareMode = input.compareMode
  const turnModel = session.model
  const sessionId = session.id
  const messageId = randomUUID()
  const assistantMessageId = randomUUID()
  const abortController = new AbortController()
  session.running = abortController
  if (session.provider === 'claude') {
    session.claudeTasks = new Map()
    session.claudeBackgroundTasks = undefined
  }
  session.turnAssistantMessageId = assistantMessageId
  session.turnUserMessageId = messageId
  session.activeAssistantMessageId = assistantMessageId
  const userDisplayText = agentInputDisplayText(input)
  if (!session.firstUserText) session.firstUserText = userDisplayText
  const promptAt = Date.now()
  session.lastUserText = userDisplayText
  session.lastPromptAt = promptAt
  if (typeof flushSessionPromptMeta === 'function') flushSessionPromptMeta(session)
  emit(session, {
    type: 'message:user',
    timestamp: promptAt,
    sessionId,
    messageId,
    text: userDisplayText,
    quote: input.quote,
    attachments: displayAgentAttachments(input.attachments)
  })
  emit(session, { type: 'status', sessionId, status: 'working' })

  // 열린 대화 탭의 작업폴더가 바뀐 경우(탭은 create를 다시 보내지 않는다): 보내온 컨텍스트의
  // cwd를 다음 실행 폴더로 예약한다. 예전에는 draftsFolder만 바뀌고 실행 cwd는 처음 폴더에 남았다.
  const nextCwd = input.workspaceContext?.cwd
  if (nextCwd && input.workspaceContext?.kind !== 'project' && session.workspaceContext?.kind !== 'project' &&
    !sameCwd(nextCwd, session.pendingCwd ?? session.cwd)) {
    session.pendingCwd = sameCwd(nextCwd, session.cwd) ? undefined : nextCwd
  }
  const workspaceContext = input.workspaceContext ?? session.workspaceContext
  if (workspaceContext) session.workspaceContext = workspaceContext
  void (async () => {
    let contextUsageTimer: NodeJS.Timeout | undefined
    let contextUsageActive = true
    let contextUsagePending = false
    let endClaudeInput: (() => void) | undefined
    let managedReady: (() => void) | undefined
    let claudeQuery: ReturnType<typeof query> | undefined
    let localExecutionClosed: Promise<void> | undefined
    let localExecutionError: string | undefined
    const codexExecution: { process?: AgentProcess } = {}
    try {
      await session.usageHydration
      await applyPendingCwd(session)
      await assertCaseCwdNotHome(session)
      assertManagedAccount(session)
      const projectContext = workspaceContext?.kind === 'project' ? await prepareProjectContext(session) : undefined
      if (workspaceContext?.todoManagement && !session.managedMcp) {
        const connection = await getAgentMcpConnection()
        if (!connection) throw new Error('할일 Agent를 사용하려면 앱에서 JuriSupport에 연결해 주세요.')
        if (!connection.tools.includes('list_tasks') || !connection.tools.includes('get_task')) throw new Error('연결된 서버에서 할일 조회 도구를 찾을 수 없습니다.')
        session.managedMcp = connection
        session.managedSecrets ??= new Set()
        session.managedSecrets.add(connection.token)
        if (session.provider === 'codex' && session.codexProcess) {
          const previous = session.codexProcess
          await new Promise<void>((resolve) => { previous.once('close', () => resolve()); previous.kill() })
          session.codexMcpMode = undefined
        }
        assertManagedAccount(session)
      }
      if (abortController.signal.aborted || session.running !== abortController) return
      const baseContext = workspaceContext
        ? await currentAgentContext(workspaceContext, (caseId) => listTodos({ caseId, openOnly: true, enrichCaseDetails: false }), abortController.signal)
        : session.context
      const deptContext = await activeSessionDepartmentContext(session).catch(() => ({ prompt: undefined, tools: undefined }))
      session.activeDepartmentTools = deptContext.tools
      const compareContext = session.compareMode ? buildCompareModePromptContext(session.compareMode) : undefined
      const context = [baseContext, projectContext, deptContext.prompt, compareContext].filter(Boolean).join('\n\n')
      if (abortController.signal.aborted || session.running !== abortController || sessions.get(session.id) !== session) return
      const prompt = prependAgentContext(context, renderPrompt(input))
      if (session.source === 'ssh') {
        session.remoteRunMetadata = {
          cwd: session.cwd, permissionMode: session.permissionMode, model: session.provider === 'antigravity' ? turnModel : session.model,
          reasoningEffort: session.reasoningEffort, messageId, assistantMessageId,
          userText: userDisplayText, tokenUsage: session.tokenUsage,
          ...(workspaceContext?.kind === 'project' ? { projectId: workspaceContext.projectId, clientRequired: true } : {}),
          ...(session.managedMcp ? { managedFingerprint: managedFingerprint(session.managedMcp) } : {})
        }
      }
      if (session.provider === 'claude') {
        session.claudeTurnUsageBase = { ...session.tokenUsage }
        session.claudeTurnUsage = undefined
        session.claudeTurnUsageMessageIds = new Set()
      }
      if (session.provider === 'antigravity') {
        await runAntigravityMessage(session, prompt, abortController, turnModel)
        return
      }
      if (session.provider === 'codex') {
        await runCodexAgentMessage(session, prompt, abortController, codexCommand, codexExecution)
        return
      }
      if (session.managedMcp) session.managedMcpReady = false
      if (session.projectMcp) session.projectMcpReady = false
      if (session.source === 'ssh') {
        await runRemoteAgentMessage(session, prompt, abortController)
        return
      }
      // String prompts close the SDK input on the first result, even with live child tasks.
      const inputFinished = new Promise<void>((resolve) => { endClaudeInput = resolve })
      let setupSucceeded = false
      const ready = new Promise<void>((resolve) => { managedReady = resolve })
      const response = query({
        prompt: (async function* () {
          await ready
          if (abortController.signal.aborted || !setupSucceeded) return
          assertManagedAccount(session)
          yield { type: 'user' as const, uuid: messageId, session_id: '', parent_tool_use_id: null, message: { role: 'user' as const, content: prompt } }
          await inputFinished
        })(),
        options: {
          abortController,
          ...(session.managedMcp ? { strictMcpConfig: true } : {}),
          cwd: session.cwd,
          resume: session.resumeSessionId,
          model: claudeModel(session),
          effort: claudeEffort(session.reasoningEffort),
          tools: session.tools,
          allowedTools: session.allowedTools,
          disallowedTools: [...(session.disallowedTools ?? []), ...(session.managedMcp ? managedDisallowedTools(session.managedMcp, session.permissionMode) : []), ...(session.projectMcp ? projectDisallowedTools(session.permissionMode) : [])],
          pathToClaudeCodeExecutable: packagedClaudeAgentSdkExecutable(),
          ...(process.platform !== 'win32' ? {
            spawnClaudeCodeProcess: (options: import('@anthropic-ai/claude-agent-sdk').SpawnOptions) => {
              const proc = spawn('python3', [...agentExecutionArgs(session), options.command, ...options.args], {
                cwd: options.cwd, env: options.env, windowsHide: true, signal: options.signal
              })
              localExecutionClosed = new Promise((resolve) => proc.once('close', () => resolve()))
              proc.on('error', (error) => {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') localExecutionError = '동시 실행 보호를 위해 이 컴퓨터에 Python 3가 필요합니다.'
              })
              proc.stderr.on('data', (chunk: Buffer) => {
                const message = chunk.toString('utf8')
                if (message.includes(AGENT_BUSY_MESSAGE)) localExecutionError = AGENT_BUSY_MESSAGE
              })
              return proc
            }
          } : {}),
          permissionMode: sdkPermissionMode(session.permissionMode),
          allowDangerouslySkipPermissions: session.permissionMode === 'bypassPermissions',
          canUseTool: (toolName, toolInput, permissionOptions) =>
            requestPermission(session, toolName, toolInput, permissionOptions),
          onUserDialog: (request, options) => requestUserDialog(session, request, options.signal),
          supportedDialogKinds: CLAUDE_DIALOG_KINDS,
          toolConfig: {
            askUserQuestion: { previewFormat: 'html' }
          },
          includeHookEvents: true,
          includePartialMessages: true,
          agentProgressSummaries: true,
          enableFileCheckpointing: true,
          env: cleanEnv()
        }
      })
      claudeQuery = response
      const servers = claudeSessionServers(session)
      if (Object.keys(servers).length) {
        const label = Object.keys(servers).map(name => name === PROJECT_MCP ? '프로젝트' : 'JuriSupport').join(' · ')
        await withTimeout(response.initializationResult(), `${label} Agent 초기화`)
        assertManagedAccount(session)
        const configured = await withTimeout(response.setMcpServers(servers), `${label} 도구 연결`)
        if (Object.keys(configured.errors).length) throw new Error(`${label} 도구 연결 실패: ` + Object.values(configured.errors).join('; '))
        const statuses = await withTimeout(response.mcpServerStatus(), `${label} 연결 확인`)
        if (Object.keys(servers).some(name => !statuses.some(server => server.name === name && server.status === 'connected'))) throw new Error(`${label} 도구 연결을 확인할 수 없습니다.`)
        assertManagedAccount(session)
        if (session.projectMcp) session.projectMcpReady = true
        if (session.managedMcp) session.managedMcpReady = true
      }
      setupSucceeded = true
      managedReady?.()
      const pollContextUsage = (): void => {
        if (contextUsagePending || abortController.signal.aborted || !contextUsageActive) return
        contextUsagePending = true
        void withTimeout(response.getContextUsage({ detail: 'summary' }), '컨텍스트 사용량 확인', 5000)
          .then((usage) => {
            if (!abortController.signal.aborted && contextUsageActive) rememberContextUsage(session, usage)
          })
          .catch(() => {
            /* Context usage is progressive enhancement; token totals still update from result. */
          })
          .finally(() => {
            contextUsagePending = false
          })
      }
      pollContextUsage()
      contextUsageTimer = setInterval(pollContextUsage, 3000)
      let sawResult = false
      for await (const sdkMessage of response) {
        if (abortController.signal.aborted || session.running !== abortController) break
        handleSdkMessage(session, sdkMessage)
        if (sdkMessage.type === 'result') sawResult = true
        else if ((sdkMessage.type === 'assistant' || sdkMessage.type === 'stream_event') && !sdkMessage.parent_tool_use_id) sawResult = false
        if (sawResult && !hasRunningClaudeTasks(session) && contextUsageActive) {
          contextUsageActive = false
          if (contextUsageTimer) clearInterval(contextUsageTimer)
          const usage = await withTimeout(response.getContextUsage({ detail: 'summary' }), '최종 컨텍스트 사용량 확인', 5000).catch(() => undefined)
          if (!abortController.signal.aborted && session.running === abortController) {
            session.contextUsage = normalizeContextUsage(usage)
            emitUsageUpdate(session)
          }
          endClaudeInput?.()
        }
      }
      if (!abortController.signal.aborted && session.running === abortController && !hasRunningClaudeTasks(session)) {
        emit(session, { type: 'status', sessionId, status: 'idle' })
      }
    } catch (error) {
      if (!abortController.signal.aborted) {
        const message = localExecutionError ?? (error instanceof Error ? error.message : String(error))
        if (session.provider !== 'antigravity' && isAuthFailureOutput(message)) {
          emitAuthStatus(session, 'unauthenticated', message)
        }
        emit(session, {
          type: 'error',
          sessionId,
          message,
          recoverable: true
        })
        emit(session, { type: 'status', sessionId, status: 'error' })
      }
    } finally {
      contextUsageActive = false
      managedReady?.()
      claudeQuery?.close()
      endClaudeInput?.()
      if (contextUsageTimer) clearInterval(contextUsageTimer)
      await localExecutionClosed
      // A read-only Codex connection can stay open; an execution connection
      // releases its process-held lock only after all work and the process end.
      if (codexExecution.process) await stopCodexProcess(session, codexExecution.process)
      if (session.running === abortController) {
        session.running = undefined
        session.remoteRunMetadata = undefined
        if (!session.detached) finishClaudeTasks(session, abortController.signal.aborted)
        if (session.queue.length === 0) {
          session.turnAssistantMessageId = undefined
          session.activeAssistantMessageId = undefined
        }
        startNextQueuedMessage(session)
      }
    }
  })()
}

export function sendAgentMessage(sessionId: string, input: AgentSendInput): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (projectWorkspaceUpdating(session)) return { ok: false, error: PROJECT_WORKSPACE_UPDATING }
  if (session.provider === 'antigravity' && (input.workspaceContext?.kind === 'project' || input.workspaceContext?.todoManagement !== undefined)) {
    return { ok: false, error: 'Antigravity는 일반·폴더·사건 대화에서 사용할 수 있습니다.' }
  }
  const projectError = projectSessionError(session, input.workspaceContext)
  if (projectError) return { ok: false, error: projectError }
  if (session.authProcess) return { ok: false, error: '로그인 절차가 진행 중입니다.' }
  if (isEmptyAgentInput(input)) {
    return { ok: false, error: '전송할 프롬프트나 첨부가 필요합니다.' }
  }
  if (session.authStatus === 'checking' || session.remoteRestoring) {
    const delivery = input.delivery === 'steer' ? 'steer' : 'queue'
    enqueueAgentMessage(session, input, delivery)
    return { ok: true }
  }
  if (session.provider === 'codex') {
    if (session.authStatus === 'unavailable') {
      return { ok: false, error: 'Codex CLI를 찾을 수 없습니다. Codex CLI를 설치한 뒤 다시 시도하세요.' }
    }
    if (session.authStatus === 'unauthenticated') {
      return { ok: false, error: 'Codex 로그인이 필요합니다. 로그인 버튼으로 인증을 먼저 진행하세요.' }
    }
  }
  if (session.provider === 'claude') {
    if (session.authStatus === 'unavailable') {
      return { ok: false, error: session.source === 'ssh'
        ? '원격에서 Claude Code CLI를 찾을 수 없습니다. 원격 터미널에서 Claude Code를 설치한 뒤 다시 시도하세요.'
        : '이 PC에서 Claude Code를 실행할 수 없습니다. 앱을 다시 설치한 뒤 시도하세요.' }
    }
    if (session.authStatus === 'unauthenticated') {
      return { ok: false, error: `${session.source === 'ssh' ? '원격' : '이 PC의'} Claude 로그인이 필요합니다. 로그인 버튼으로 인증을 먼저 진행하세요.` }
    }
  }
  if (session.running) {
    const delivery = input.delivery === 'steer' ? 'steer' : 'queue'
    enqueueAgentMessage(session, input, delivery)
    if (delivery === 'steer') {
      interruptForImmediateInstruction(session)
    }
    return { ok: true }
  }
  startAgentTurn(session, input)
  return { ok: true }
}

export function inspectAgentMcpStatus(sessionId: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  if (session.provider === 'antigravity') return { ok: false, error: 'Antigravity 대화에서는 MCP 상태 확인을 지원하지 않습니다.' }
  if (session.workspaceContext?.kind === 'project') {
    emitProcessEvent(session, 'project-mcp-status', '프로젝트 자료 연결', session.projectMcpReady
      ? '최근 요청에서 프로젝트 도구 연결을 확인했습니다. 매 요청마다 최신 목표·메모·연결 자료를 확인합니다.'
      : '프로젝트 요청을 보내면 자료 도구를 연결하고 연결 성공 후 실행합니다.', 'completed')
    return { ok: true }
  }
  if (session.workspaceContext?.todoManagement === false) return { ok: false, error: '종료된 할일 연결입니다. 새 할일 Agent를 열어 주세요.' }
  if (session.workspaceContext?.todoManagement) {
    if (session.managedAccountInvalid) return { ok: false, error: '계정이 변경되었습니다. 새 할일 Agent를 열어 주세요.' }
    emitProcessEvent(session, 'managed-mcp-status', '앱 JuriSupport 연결', session.managedMcpReady
      ? '최근 할일 요청에서 앱 계정의 도구 연결을 확인했습니다. 다음 요청도 같은 앱 계정으로 연결합니다.'
      : '할일 요청을 보내면 앱 계정으로 도구를 연결하고 연결 성공 후 실행합니다.', 'completed')
    return { ok: true }
  }
  if (session.provider !== 'claude') {
    return { ok: false, error: 'Codex Agent의 MCP 상태 확인은 아직 지원하지 않습니다.' }
  }
  if (session.running) {
    return { ok: false, error: 'Agent 작업이 끝난 뒤 /mcp를 실행해 주세요.' }
  }

  const userMessageId = randomUUID()
  const assistantMessageId = randomUUID()
  const abortController = new AbortController()
  session.running = abortController
  emit(session, {
    type: 'message:user',
    timestamp: Date.now(),
    sessionId,
    messageId: userMessageId,
    text: '/mcp',
    attachments: []
  })
  emit(session, { type: 'status', sessionId, status: 'working' })

  void (async () => {
    let diagnostic: ReturnType<typeof query> | undefined
    try {
      if (session.source === 'ssh') {
        const init = await readClaudeInitMessage(session, abortController)
        if (abortController.signal.aborted) return
        appendAssistantText(session, assistantMessageId, formatMcpStatus(mcpStatusesFromUnknown(init?.mcp_servers)))
        completeAssistant(session, assistantMessageId)
        emit(session, { type: 'status', sessionId, status: 'done' })
        emit(session, { type: 'status', sessionId, status: 'idle' })
        return
      }
      diagnostic = query({
        prompt: waitForAbort(abortController.signal),
        options: {
          abortController,
          cwd: session.cwd,
          model: claudeModel(session),
          effort: claudeEffort(session.reasoningEffort),
          tools: [],
          pathToClaudeCodeExecutable: packagedClaudeAgentSdkExecutable(),
          permissionMode: 'dontAsk',
          includeHookEvents: false,
          includePartialMessages: false,
          env: cleanEnv()
        }
      })
      await withTimeout(diagnostic.initializationResult(), 'MCP 초기화')
      const statuses = await withTimeout(diagnostic.mcpServerStatus(), 'MCP 상태 확인')
      if (abortController.signal.aborted) return
      appendAssistantText(session, assistantMessageId, formatMcpStatus(statuses))
      completeAssistant(session, assistantMessageId)
      emit(session, { type: 'status', sessionId, status: 'done' })
      emit(session, { type: 'status', sessionId, status: 'idle' })
    } catch (error) {
      if (abortController.signal.aborted) return
      emit(session, {
        type: 'error',
        sessionId,
        message: error instanceof Error ? error.message : String(error),
        recoverable: true
      })
      emit(session, { type: 'status', sessionId, status: 'error' })
    } finally {
      diagnostic?.close()
      abortController.abort()
      if (session.running === abortController) session.running = undefined
      startNextQueuedMessage(session)
    }
  })()

  return { ok: true }
}

function displayAgentAttachments(attachments: AgentAttachment[] | undefined): AgentAttachment[] {
  return (attachments ?? []).map(({ content: _content, ...attachment }) => attachment)
}

function renderPrompt(input: AgentSendInput): string {
  const attachments = input.attachments ?? []
  const text =
    input.delivery === 'steer'
      ? `사용자가 진행 중인 작업을 중단하고 방향 전환을 요청했습니다. 아래 지시를 최우선으로 반영하세요.\n\n${input.text}`
      : input.text
  if (attachments.length === 0) return text
  const hasContextOnly = attachments.some((attachment) => attachment.access === 'context-only')
  const hasFolder = attachments.some((attachment) => attachment.kind === 'folder')
  const renderedAttachments = attachments
    .map((attachment, index) => {
      const parts = [`${index + 1}. ${attachment.kind}: ${attachment.label}`]
      if (attachment.origin) parts.push(`origin=${attachment.origin}`)
      if (attachment.access) parts.push(`access=${attachment.access}`)
      if (attachment.path) {
        parts.push(
          attachment.access === 'context-only'
            ? `source_path=${attachment.path}`
            : `path=${attachment.path}`
        )
      }
      if (attachment.range) parts.push(`range=${JSON.stringify(attachment.range)}`)
      const media = normalizeMediaSelection(attachment.media)
      if (attachment.kind === 'media-range' && media) parts.push(mediaSelectionText(media))
      if (attachment.text) parts.push(`text=${attachment.text}`)
      if (attachment.content !== undefined) {
        const marker = `LEGAL_TERMINAL_ATTACHMENT_${index + 1}_CONTENT`
        if (attachment.contentTruncated) parts.push('content_truncated=true')
        parts.push(`content<<${marker}\n${attachment.content}\n${marker}`)
      }
      return parts.join('\n   ')
    })
    .join('\n')
  const rules = [
    hasContextOnly
      ? 'Context-only attachments are embedded in this prompt. Treat source_path as informational only; do not try to read it from the remote workspace. Review the embedded content field instead.'
      : undefined,
    hasFolder
      ? 'Folder attachments include only a bounded top-level listing. Do not recursively scan an attached folder unless the user explicitly asks or the task clearly requires it.'
      : undefined
  ]
    .filter(Boolean)
    .join('\n')
  const block = `[legal-terminal attachments]${rules ? `\n${rules}` : ''}\n${renderedAttachments}`
  return text ? `${text}\n\n${block}` : block
}

export function approveAgentPermission(decision: AgentPermissionDecision): AgentCommandResult {
  const candidates = decision.sessionId
    ? [sessions.get(decision.sessionId)].filter((session): session is AgentSession => Boolean(session))
    : [...sessions.values()]
  for (const session of candidates) {
    const pending = session.pendingPermissions.get(decision.requestId)
    if (!pending) continue
    const allowed = decision.decision === 'allow'
    pending.finish(
      allowed
        ? approvedPermissionResult(pending, decision.remember)
        : rejectedPermissionResult(pending, decision.message ?? '사용자가 거절했습니다.'),
      allowed ? 'allow' : 'reject',
      true
    )
    return { ok: true }
  }
  return { ok: false, error: '대기 중인 권한 요청을 찾을 수 없습니다.' }
}

export function answerAgentDialog(answer: AgentDialogAnswer): AgentCommandResult {
  const session = sessions.get(answer.sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  const dialog = session.dialogs.get(answer.dialogId)
  const pending = session.pendingDialogs.get(answer.dialogId)
  if (pending && dialog) {
    const result =
      pending.kind === 'codex-user-input'
        ? buildCodexDialogResult(dialog, answer)
        : buildQuestionDialogResult(dialog, answer)
    session.turnAssistantMessageId = randomUUID()
    pending.finish(result, answer)
    return { ok: true }
  }
  if (!dialog) return { ok: false, error: '대기 중인 선택 요청을 찾을 수 없습니다.' }

  emit(session, {
    type: 'dialog:resolved',
    sessionId: session.id,
    dialogId: answer.dialogId,
    answers: answer.answers,
    response: answer.response,
    cancelled: answer.cancelled
  })
  if (answer.cancelled) return { ok: true }
  return sendAgentMessage(session.id, {
    text: renderDialogAnswerText(dialog, answer),
    delivery: session.running ? 'queue' : 'normal'
  })
}

export function interruptAgentSession(sessionId: string): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: false, error: 'Agent 세션을 찾을 수 없습니다.' }
  const authProcess = session.authProcess
  clearAgentQueue(session)
  emitInterrupted(session)
  rejectPendingPermissions(session, '사용자가 Agent 작업을 중지했습니다.')
  cancelPendingDialogs(session)
  session.running?.abort()
  session.remoteProcess?.kill()
  authProcess?.kill()
  session.authProcess = undefined
  if (authProcess) {
    emit(session, {
      type: 'auth:done',
      sessionId,
      ok: false,
      exitCode: null,
      message: `${session.provider === 'codex' ? 'Codex' : 'Claude'} 로그인이 중지되었습니다.`
    })
  }
  stopClaudeAuthCallbackForward(session)
  // The turn waiter and process close callbacks own completion; clearing them
  // early would let a new turn overtake the interrupted one.
  session.codexProcess?.stdin.end()
  session.codexActiveWork?.clear()
  session.claudeTasks?.clear()
  session.claudeBackgroundTasks = undefined
  session.turnAssistantMessageId = undefined
  session.activeAssistantMessageId = undefined
  emit(session, { type: 'status', sessionId, status: 'idle' })
  if (authProcess) refreshAgentAuthStatus(session)
  return { ok: true }
}

export function closeAgentSession(sessionId: string, webContents?: WebContents): AgentCommandResult {
  const session = sessions.get(sessionId)
  if (!session) return { ok: true }
  if (webContents) {
    session.viewers.delete(webContents.id)
    if (session.viewers.size > 0) return { ok: true }
  }
  const remoteProject = session.source === 'ssh' && session.workspaceContext?.kind === 'project'
  if (remoteProject) {
    session.running?.abort()
    session.remoteProcess?.kill()
    session.codexProcess?.kill()
  }
  releaseSessionProjectMcp(session)
  // 탭을 닫으면 디바운스를 기다리지 않고 "한 일/다음" 요약을 즉시 남긴다 (best effort).
  if (session.workSummaryTimer) {
    clearTimeout(session.workSummaryTimer)
    session.workSummaryTimer = undefined
  }
  flushWorkSummary(session)
  clearTimeout(session.remoteRestoreTimer)
  session.pendingModelList?.resume()
  session.antigravityQuotaProbe?.abort()
  session.claudeUsageProbe?.kill()
  session.claudeUsageProbe = undefined
  session.commandProbe?.abort()
  if (session.source === 'ssh' && !remoteProject) {
    // Closing the app/tab detaches; only the Stop action cancels remote work.
    session.detached = true
    session.viewers.clear()
    for (const pending of session.pendingPermissions.values()) clearTimeout(pending.timer)
    for (const pending of session.pendingDialogs.values()) clearTimeout(pending.timer)
    session.pendingPermissions.clear()
    session.pendingDialogs.clear()
    for (const proc of [session.remoteProcess, session.codexProcess]) {
      if (durableProcess(proc)) proc.detach()
      else proc?.stdin.end()
    }
    session.authProcess?.kill()
    stopClaudeAuthCallbackForward(session)
    sessions.delete(sessionId)
    return { ok: true }
  }
  session.running?.abort()
  session.remoteProcess?.stdin.end()
  session.authProcess?.kill()
  session.authProcess = undefined
  stopClaudeAuthCallbackForward(session)
  rejectCodexPending(session, new Error('Agent 세션이 닫혔습니다.'))
  session.codexProcess?.stdin.end()
  session.turnAssistantMessageId = undefined
  session.activeAssistantMessageId = undefined
  clearAgentQueue(session)
  rejectPendingPermissions(session, 'Agent 세션이 닫혔습니다.')
  cancelPendingDialogs(session)
  sessions.delete(sessionId)
  return { ok: true }
}

export function disposeAgentSessions(): void {
  for (const id of [...sessions.keys()]) closeAgentSession(id)
  disposeProjectMcp()
}

export function reconnectAgentSessions(): void {
  for (const session of sessions.values()) {
    if (session.remoteRestoreTimer) {
      clearTimeout(session.remoteRestoreTimer)
      session.remoteRestoreTimer = undefined
      restoreRemoteSession(session)
    }
    for (const proc of [session.remoteProcess, session.codexProcess]) {
      if (durableProcess(proc)) proc.reconnect()
    }
  }
}

export function registerAgentIpc(ipcMain: IpcMain): void {
  ipcMain.handle('agent:create', (e, opts: AgentCreateOptions) => createAgentSession(opts, e.sender))
  ipcMain.handle('agent:snapshot', (_e, sessionId: string, opts?: AgentSessionSnapshotOptions) =>
    getAgentSessionSnapshot(sessionId, opts)
  )
  ipcMain.handle('agent:moveTranscript', (_e, input: TranscriptMoveInput) => moveClaudeTranscript(input))
  ipcMain.handle('agent:worktreeFork', (_e, input: AgentWorktreeForkInput) =>
    createAgentWorktreeFork(input)
  )
  ipcMain.handle('agent:send', (_e, p: { sessionId: string; input: AgentSendInput }) =>
    sendAgentMessage(p.sessionId, p.input)
  )
  ipcMain.handle('agent:models', (_e, sessionId: string) => listAgentModels(sessionId))
  ipcMain.handle('agent:departments', (_e, sessionId: string) => listSessionDepartments(sessionId))
  ipcMain.handle('agent:setDepartment', (_e, p: { sessionId: string; department?: string }) =>
    setSessionDepartmentFromComposer(p.sessionId, p.department)
  )
  ipcMain.handle('agent:setModel', (_e, p: { sessionId: string; model?: string; reasoningEffort?: string }) =>
    setAgentModel(p.sessionId, p.model, p.reasoningEffort)
  )
  ipcMain.handle('agent:slashCommand', (_e, p: { sessionId: string; command: string; argument?: string }) =>
    runAgentSlashCommand(p.sessionId, p.command, p.argument)
  )
  ipcMain.handle('agent:mcpStatus', (_e, sessionId: string) => inspectAgentMcpStatus(sessionId))
  ipcMain.handle('agent:promoteQueued', (_e, p: { sessionId: string; queueId: string }) =>
    promoteQueuedAgentMessage(p.sessionId, p.queueId)
  )
  ipcMain.handle('agent:removeQueued', (_e, p: { sessionId: string; queueId: string }) =>
    removeQueuedAgentMessage(p.sessionId, p.queueId)
  )
  ipcMain.handle('agent:approve', (_e, decision: AgentPermissionDecision) =>
    approveAgentPermission(decision)
  )
  ipcMain.handle('agent:answerDialog', (_e, answer: AgentDialogAnswer) => answerAgentDialog(answer))
  ipcMain.handle('agent:interrupt', (_e, sessionId: string) => interruptAgentSession(sessionId))
  ipcMain.handle('agent:close', (e, sessionId: string) => closeAgentSession(sessionId, e.sender))
  ipcMain.handle('agent:authLogin', (_e, sessionId: string) => startAgentAuthLogin(sessionId))
  ipcMain.handle('agent:authInput', (_e, p: { sessionId: string; input: AgentAuthInput }) =>
    sendAgentAuthInput(p.sessionId, p.input)
  )
}
