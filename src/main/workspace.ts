import { app } from 'electron'
import { createHash } from 'crypto'
import { execFile, spawn } from 'child_process'
import { homedir, hostname } from 'os'
import { basename, dirname, isAbsolute, join } from 'path'
import { mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from 'fs/promises'
import { buildSshArgs, execPooledSsh, type SshProfileLike } from './sshOptions'
import { agentTabsOnly, compareSharedCaseOrder, mergeSharedAgentTabs, mergeSharedCaseState } from '../shared/workspaceAgentTabs'

export interface WorkspaceSnapshot {
  version: number
  savedAt: string
  workspaceId?: string
  workspaceLabel?: string
  [key: string]: unknown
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
  invalidJson?: boolean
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
  ssh?: SshProfileLike
}

export interface AutomaticWorkspaceLoadResult {
  ok: boolean
  local?: WorkspaceLoadResult
  remote?: WorkspaceLoadResult
  error?: string
}

export interface AutomaticWorkspaceListResult {
  ok: boolean
  snapshots?: WorkspaceSnapshot[]
  error?: string
}

interface WorkspaceIndex {
  version: number
  entries: WorkspaceEntry[]
}

const LEGACY_WORKSPACE_ID = 'legacy-default'
const WORKSPACE_INDEX_VERSION = 1
const SHARED_WORKSPACE_MAX_BYTES = 16 * 1024 * 1024
const SHARED_WORKSPACE_TIMEOUT_MS = 12_000
const sshBin = process.platform === 'win32' ? 'ssh.exe' : 'ssh'
let sharedWriteSeq = 0
let workspaceIndexChain: Promise<unknown> = Promise.resolve()
const knownSharedWorkspaces = new Map<string, WorkspaceSnapshot>()
const movedAgentTabOwners = new Map<string, number>()
let sharedSaveChain: Promise<unknown> = Promise.resolve()
let workspaceIntentChain: Promise<unknown> = Promise.resolve()

interface PendingWorkspaceIntent {
  caseId?: string
  projectId?: string
  endpoint: string
  cwd: string
  profileId?: string
  snapshot: WorkspaceSnapshot
}

function workspaceEndpoint(ssh?: SshProfileLike): string {
  return ssh ? `${ssh.user}@${ssh.host}:${ssh.port ?? 22}` : 'local'
}

function workspaceIntentPath(): string {
  return join(app.getPath('userData'), 'workspace-intents.json')
}

async function readWorkspaceIntents(): Promise<PendingWorkspaceIntent[]> {
  try {
    const intents: unknown = JSON.parse(await readFile(workspaceIntentPath(), 'utf8'))
    if (!Array.isArray(intents) || !intents.every((intent) =>
      intent && typeof intent.endpoint === 'string' && typeof intent.cwd === 'string' &&
      (intent.caseId === undefined || typeof intent.caseId === 'string') &&
      (intent.projectId === undefined || typeof intent.projectId === 'string') &&
      isSnapshot(intent.snapshot) && asString(intent.snapshot.workspaceIntentId))) {
      throw new Error('보류 중인 사건탭 변경 파일 형식이 올바르지 않습니다.')
    }
    return intents.map((intent) => ({ ...intent, projectId: intent.projectId ?? projectIdFromSnapshot(intent.snapshot) }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function updateWorkspaceIntents(update: (intents: PendingWorkspaceIntent[]) => PendingWorkspaceIntent[]): Promise<void> {
  const save = async (): Promise<void> => {
    const intents = update(await readWorkspaceIntents())
    await writeWorkspaceFile(workspaceIntentPath(), JSON.stringify(intents))
  }
  const pending = workspaceIntentChain.then(save, save)
  workspaceIntentChain = pending.catch(() => undefined)
  return pending
}

async function retryWorkspaceIntents(ssh?: SshProfileLike): Promise<void> {
  await workspaceIntentChain
  const endpoint = workspaceEndpoint(ssh)
  for (const intent of await readWorkspaceIntents()) {
    if (intent.endpoint !== endpoint) continue
    const location = { caseId: intent.caseId, projectId: intent.projectId, cwd: intent.cwd, profileId: intent.profileId, ssh }
    await publishAutomaticWorkspace(agentTabsOnly(intent.snapshot), intent.snapshot, location, 0, true)
    await removeWorkspaceIntent(intent)
  }
}

function removeWorkspaceIntent(intent: PendingWorkspaceIntent): Promise<void> {
  return updateWorkspaceIntents((pending) => pending.filter((item) =>
    item.endpoint !== intent.endpoint || item.cwd !== intent.cwd || item.caseId !== intent.caseId || item.projectId !== intent.projectId ||
    item.snapshot.workspaceIntentId !== intent.snapshot.workspaceIntentId))
}

// Observations and saves must keep request order, including time spent saving the local backup.
function queueSharedWorkspaceOperation<T>(operation: () => Promise<T>): Promise<T> {
  const pending = sharedSaveChain.then(operation, operation)
  sharedSaveChain = pending.catch(() => undefined)
  return pending
}

function workspaceForWindow(snapshot: WorkspaceSnapshot, observerId: number): WorkspaceSnapshot {
  if (!Array.isArray(snapshot.terminals)) return snapshot
  return { ...snapshot, terminals: snapshot.terminals.filter((tab) => {
    const owner = tab?.kind === 'agent' ? movedAgentTabOwners.get(tab.id) : undefined
    return owner === undefined || owner === observerId
  }) }
}

export function moveWorkspaceAgentTab(tabId: string, observerId: number): void {
  movedAgentTabOwners.set(tabId, observerId)
  // A transfer must not become a deletion in the source window's next save.
  for (const [key, snapshot] of [...knownSharedWorkspaces]) {
    const moved = Array.isArray(snapshot.terminals) && snapshot.terminals.find((tab) => tab?.kind === 'agent' && tab.id === tabId)
    if (moved) {
      const targetKey = `${observerId}${key.slice(key.indexOf('\0'))}`
      const previous = knownSharedWorkspaces.get(targetKey)
      const terminals = Array.isArray(previous?.terminals) ? previous.terminals : []
      // The target may close the tab before its first automatic save.
      knownSharedWorkspaces.set(targetKey, { ...(previous ?? snapshot),
        terminals: [...terminals.filter((tab) => tab?.id !== tabId), moved] })
    }
    knownSharedWorkspaces.set(key, workspaceForWindow(knownSharedWorkspaces.get(key) ?? snapshot, Number(key.split('\0')[0])))
  }
}

export function releaseWorkspaceAgentTabs(observerId: number): void {
  for (const [id, owner] of movedAgentTabOwners) {
    if (owner === observerId) movedAgentTabOwners.delete(id)
  }
  // Keep the observer baseline for a final save already dispatched by the closing window.
}

function sharedLocationKey(location: AutomaticWorkspaceLocation, observerId: number): string {
  const ssh = location.ssh
  return `${observerId}\0${ssh ? `${ssh.user}@${ssh.host}:${ssh.port ?? 22}` : 'local'}\0${location.cwd}\0${location.caseId ?? ''}\0${location.projectId ?? ''}`
}

function withWorkspaceIndexLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = workspaceIndexChain.then(fn, fn)
  workspaceIndexChain = run.catch(() => undefined)
  return run
}

export function defaultWorkspacePath(): string {
  return join(app.getPath('userData'), 'workspace-state.json')
}

function workspaceStoreDir(): string {
  return join(app.getPath('userData'), 'workspaces')
}

function workspaceIndexPath(): string {
  return join(workspaceStoreDir(), 'workspace-index.json')
}

function workspaceSnapshotPath(id: string): string {
  return join(workspaceStoreDir(), `${id}.json`)
}

export function workspaceIdForLocation(cwd: string, profileId?: string, caseId?: string, projectId?: string): string {
  const key = projectId
    ? JSON.stringify(['project-workspace', profileId ?? null, cwd, projectId])
    : caseId ? JSON.stringify(['case-workspace', profileId ?? null, cwd, caseId])
      : profileId ? `auto-workspace:${profileId}:${cwd}` : `auto-workspace:${cwd}`
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function sharedWorkspacePath(cwd: string, caseId?: string, projectId?: string): string {
  return join(homedir(), '.claude', 'legal-terminal-workspaces', sharedRemoteFile(cwd, caseId, projectId))
}

function isSnapshot(value: unknown): value is WorkspaceSnapshot {
  if (!value || typeof value !== 'object') return false
  const v = value as { version?: unknown; savedAt?: unknown }
  return typeof v.version === 'number' && typeof v.savedAt === 'string'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** A folder match alone is never evidence that a legacy snapshot belongs to this case. */
export function snapshotMatchesCase(snapshot: WorkspaceSnapshot, caseId: string): boolean {
  if (hasProjectContext(snapshot)) return false
  const currentCase = asRecord(snapshot.currentCase)
  const tabs = Array.isArray(snapshot.caseTabs) ? snapshot.caseTabs : []
  const terminals = Array.isArray(snapshot.terminals) ? snapshot.terminals : []
  const ids = [
    asString(asRecord(currentCase?.meta)?.jsId),
    ...tabs.map((tab) => asString(asRecord(asRecord(tab)?.meta)?.jsId)),
    ...terminals.map((term) => asString(asRecord(term)?.jsId))
  ].filter((id): id is string => id !== undefined)
  return ids.length > 0 && ids.every((id) => id === caseId)
}

function workspaceContexts(snapshot: WorkspaceSnapshot): Record<string, unknown>[] {
  return [
    asRecord(asRecord(snapshot.currentCase)?.meta),
    ...(Array.isArray(snapshot.caseTabs) ? snapshot.caseTabs : []).map((tab) => asRecord(asRecord(tab)?.meta)),
    ...(Array.isArray(snapshot.terminals) ? snapshot.terminals : []).map(asRecord)
  ].filter((value): value is Record<string, unknown> => value !== null)
}

function hasProjectContext(snapshot: WorkspaceSnapshot): boolean {
  return workspaceContexts(snapshot).some((context) => context.contextKind === 'project' || asString(context.projectId))
}

export function snapshotMatchesProject(snapshot: WorkspaceSnapshot, projectId: string): boolean {
  const contexts = workspaceContexts(snapshot)
  const cases = [snapshot.currentCase, ...(Array.isArray(snapshot.caseTabs) ? snapshot.caseTabs : [])].filter(Boolean)
  return contexts.some((context) => context.contextKind === 'project' && context.projectId === projectId) &&
    cases.every((source) => {
      const record = asRecord(source)
      const meta = asRecord(record?.meta)
      return meta?.contextKind === 'project' && meta.projectId === projectId && !asString(record?.jsId)
    }) && contexts.every((context) => !asString(context.jsId) &&
      (!context.contextKind || context.contextKind === 'project') &&
      (!context.projectId || context.projectId === projectId) &&
      (context.contextKind !== 'project' || context.projectId === projectId))
}

function projectIdFromSnapshot(snapshot: WorkspaceSnapshot): string | undefined {
  const id = workspaceContexts(snapshot).map((context) => asString(context.projectId)).find(Boolean)
  return id && snapshotMatchesProject(snapshot, id) ? id : undefined
}

function snapshotMatchesLocation(snapshot: WorkspaceSnapshot, location: Pick<AutomaticWorkspaceLocation, 'caseId' | 'projectId'>): boolean {
  if (location.projectId) return !location.caseId && snapshotMatchesProject(snapshot, location.projectId)
  return location.caseId ? snapshotMatchesCase(snapshot, location.caseId) : !hasProjectContext(snapshot)
}

async function loadScopedWorkspace(
  load: (caseId?: string, projectId?: string) => Promise<WorkspaceLoadResult>,
  location: Pick<AutomaticWorkspaceLocation, 'caseId' | 'projectId'>
): Promise<WorkspaceLoadResult> {
  const exact = await load(location.caseId, location.projectId)
  if (!exact.ok) return exact
  if (exact.snapshot) {
    if (snapshotMatchesLocation(exact.snapshot, location)) return exact
    return location.caseId || location.projectId
      ? { ok: false, path: exact.path, error: '저장된 작업환경의 사건 또는 프로젝트 정보가 일치하지 않아 복원하지 않았습니다.' }
      : { ok: true, path: exact.path, snapshot: null, error: '이전 프로젝트 작업환경을 일반 폴더로 복원하지 않았습니다.' }
  }
  if (!location.caseId && !location.projectId) return exact
  const legacy = await load()
  if (!legacy.ok || !legacy.snapshot || snapshotMatchesLocation(legacy.snapshot, location)) return legacy
  return { ok: true, path: legacy.path, snapshot: null, error: '이전 작업환경의 사건 또는 프로젝트 정보를 확인할 수 없어 복원하지 않았습니다.' }
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

function displayNameFromPath(path?: string): string | undefined {
  if (!path) return undefined
  const clean = path.replace(/\/+$/, '')
  return basename(clean) || clean
}

function compactSearchText(parts: (string | number | undefined)[]): string {
  return parts
    .filter((part): part is string | number => part !== undefined && String(part).trim().length > 0)
    .map((part) => String(part).normalize('NFKC').toLowerCase())
    .join(' ')
}

function activeTermRecord(snapshot: WorkspaceSnapshot): Record<string, unknown> | null {
  const terminals = Array.isArray(snapshot.terminals) ? snapshot.terminals : []
  const activeTerm = asString(snapshot.activeTerm)
  const term =
    (activeTerm
      ? terminals.find((value) => asRecord(value)?.id === activeTerm)
      : undefined) ?? terminals[0]
  return asRecord(term)
}

function workspaceEntryMetadata(snapshot: WorkspaceSnapshot): Partial<WorkspaceEntry> {
  const termRecord = activeTermRecord(snapshot)
  const currentCase = asRecord(snapshot.currentCase)
  const currentMeta = asRecord(currentCase?.meta)
  const cwd =
    asString(termRecord?.cwd) ||
    asString(currentCase?.remotePath) ||
    asString(currentCase?.drafts)
  const folderName = displayNameFromPath(asString(currentCase?.remotePath) || cwd)
  return {
    cwd,
    folderName,
    caseNumber: asString(termRecord?.caseNumber) || asString(currentMeta?.caseNumber),
    caseName:
      asString(termRecord?.caseName) || asString(currentMeta?.caseName) || asString(currentCase?.caseName),
    court: asString(termRecord?.court) || asString(currentMeta?.court),
    division: asString(termRecord?.division) || asString(currentMeta?.division),
    client: asString(termRecord?.client) || asString(currentMeta?.client),
    recordsFolder: asString(termRecord?.recordsFolder) || asString(currentCase?.records),
    profileId: asString(termRecord?.profileId) || asString(currentCase?.profileId),
    sshLabel: asString(termRecord?.sshLabel) || asString(currentCase?.sshLabel)
  }
}

function workspaceIdentity(snapshot: WorkspaceSnapshot): { id: string; label: string } {
  const explicitId = asString(snapshot.workspaceId)
  const explicitLabel = asString(snapshot.workspaceLabel)
  if (explicitId && explicitLabel) return { id: explicitId, label: explicitLabel }
  const termRecord = activeTermRecord(snapshot)
  const cwd = asString(termRecord?.cwd)
  if (cwd) {
    const profileId = asString(termRecord?.profileId)
    const label = asString(termRecord?.title) || displayNameFromPath(cwd) || '터미널 작업환경'
    const key = profileId ? `terminal:${profileId}:${cwd}` : `terminal:${cwd}`
    const id = createHash('sha256').update(key).digest('hex').slice(0, 16)
    return { id, label }
  }

  const currentCase = asRecord(snapshot.currentCase)
  const caseDrafts = asString(currentCase?.drafts)
  if (caseDrafts) {
    const label =
      asString(currentCase?.name) ||
      asString(currentCase?.caseName) ||
      displayNameFromPath(caseDrafts) ||
      '사건 작업환경'
    const id = createHash('sha256').update(`case:${caseDrafts}`).digest('hex').slice(0, 16)
    return { id, label }
  }

  const docs = Array.isArray(snapshot.docs) ? snapshot.docs : []
  const docRecord = asRecord(docs[0])
  const docPath = asString(docRecord?.path)
  if (docPath) {
    const label = asString(docRecord?.title) || displayNameFromPath(docPath) || '문서 작업환경'
    const id = createHash('sha256').update(`doc:${docPath}`).digest('hex').slice(0, 16)
    return { id, label }
  }

  return { id: 'default', label: '기본 작업환경' }
}

async function loadSnapshotFile(filePath: string): Promise<WorkspaceLoadResult> {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown
    if (!isSnapshot(parsed)) {
      return { ok: false, path: filePath, error: '작업환경 파일 형식이 올바르지 않습니다.' }
    }
    return { ok: true, path: filePath, snapshot: parsed, entry: entryFromSnapshot(parsed, filePath) }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, path: filePath, snapshot: null }
    return { ok: false, path: filePath, error: String(e) }
  }
}

async function writeWorkspaceFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${++sharedWriteSeq}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(tmp, content, 'utf8')
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, path)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        // Windows can briefly deny replacement while another window reads the file.
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt >= 5) throw error
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
      }
    }
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

async function saveSharedLocal(snapshot: WorkspaceSnapshot, cwd: string, caseId?: string, projectId?: string): Promise<void> {
  await writeWorkspaceFile(sharedWorkspacePath(cwd, caseId, projectId), JSON.stringify(snapshot, null, 2))
}

function sharedRemoteFile(cwd: string, caseId?: string, projectId?: string): string {
  const key = projectId ? JSON.stringify(['project-workspace', cwd, projectId])
    : caseId ? JSON.stringify(['case-workspace', cwd, caseId]) : cwd
  return `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`
}

async function workspaceSshCommand(ssh: SshProfileLike, command: string): Promise<void> {
  if (typeof execPooledSsh === 'function') {
    const pooled = await execPooledSsh(ssh, command, { timeoutMs: SHARED_WORKSPACE_TIMEOUT_MS })
    if (pooled) {
      if (pooled.code === 0) return
      throw new Error(pooled.stderr.trim() || `원격 작업환경 명령 실패 (${pooled.code ?? 'unknown'})`)
    }
  }
  return await new Promise((resolve, reject) => {
    execFile(sshBin, [...buildSshArgs(ssh, { usage: 'oneshot' }), command],
      { timeout: SHARED_WORKSPACE_TIMEOUT_MS, windowsHide: true },
      (error) => error ? reject(error) : resolve())
  })
}

// The Android SFTP writer uses the same empty-directory lock. Atomic rename alone
// cannot prevent two devices from reading the same old snapshot and losing a new tab.
async function withSharedWorkspaceLock(location: AutomaticWorkspaceLocation, save: () => Promise<void>): Promise<void> {
  const lock = `${sharedWorkspacePath(location.cwd, location.caseId, location.projectId)}.lock`
  const remoteLock = `"$HOME/.claude/legal-terminal-workspaces/${sharedRemoteFile(location.cwd, location.caseId, location.projectId)}.lock"`
  if (location.ssh) {
    await workspaceSshCommand(location.ssh, [
      'mkdir -p "$HOME/.claude/legal-terminal-workspaces" || exit 1',
      `lock=${remoteLock}`,
      'attempt=0',
      'until mkdir "$lock" 2>/dev/null; do',
      '  [ -d "$lock" ] || exit 1',
      '  find "$lock" -prune -type d -mmin +2 -exec rmdir {} \\; 2>/dev/null',
      '  attempt=$((attempt + 1))',
      '  [ "$attempt" -lt 80 ] || exit 1',
      '  sleep 0.1',
      'done'
    ].join('\n'))
  } else {
    await mkdir(dirname(lock), { recursive: true })
    for (let attempt = 0; ; attempt += 1) {
      try {
        await mkdir(lock)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (attempt >= 80) throw new Error('다른 기기가 에이전트 탭을 저장 중입니다. 다시 시도하세요.')
        const info = await stat(lock).catch(() => undefined)
        if (info && Date.now() - info.mtimeMs > 120_000) await rmdir(lock).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }
  try {
    await save()
  } finally {
    if (location.ssh) await workspaceSshCommand(location.ssh, `rmdir ${remoteLock}`).catch(() => {})
    else await rmdir(lock).catch(() => {})
  }
}

async function loadSharedRemote(ssh: SshProfileLike, cwd: string, caseId?: string, projectId?: string): Promise<WorkspaceLoadResult> {
  const name = sharedRemoteFile(cwd, caseId, projectId)
  const command = `file="$HOME/.claude/legal-terminal-workspaces/${name}"; if [ -e "$file" ]; then cat "$file"; else exit 3; fi`
  const parseOutput = (stdout: string): WorkspaceLoadResult => {
    try {
      const parsed = JSON.parse(stdout) as unknown
      return isSnapshot(parsed)
        ? { ok: true, snapshot: parsed }
        : { ok: false, error: '원격 작업환경 파일 형식이 올바르지 않습니다.' }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  }
  if (typeof execPooledSsh === 'function') {
    const pooled = await execPooledSsh(ssh, command, {
      timeoutMs: SHARED_WORKSPACE_TIMEOUT_MS,
      maxOutputBytes: SHARED_WORKSPACE_MAX_BYTES
    })
    if (pooled) {
      if (pooled.code === 3) return { ok: true, snapshot: null }
      if (pooled.code !== 0) return { ok: false, error: pooled.stderr.trim() || `원격 작업환경 읽기 실패 (${pooled.code ?? 'unknown'})` }
      return parseOutput(pooled.stdout)
    }
  }
  return await new Promise((resolve) => {
    execFile(
      sshBin,
      [...buildSshArgs(ssh, { usage: 'oneshot' }), command],
      { timeout: SHARED_WORKSPACE_TIMEOUT_MS, windowsHide: true, maxBuffer: SHARED_WORKSPACE_MAX_BYTES },
      (error, stdout) => {
        if (error) {
          resolve(error.code === 3 ? { ok: true, snapshot: null } : { ok: false, error: String(error) })
          return
        }
        resolve(parseOutput(stdout))
      }
    )
  })
}

function saveSharedRemote(
  ssh: SshProfileLike,
  cwd: string,
  snapshot: WorkspaceSnapshot,
  caseId?: string,
  projectId?: string
): Promise<void> {
  return saveSharedRemoteFile(ssh, sharedRemoteFile(cwd, caseId, projectId), snapshot)
}

function saveSharedRemoteFile(ssh: SshProfileLike, name: string, snapshot: WorkspaceSnapshot): Promise<void> {
  const content = JSON.stringify(snapshot, null, 2)
  const expectedBytes = Buffer.byteLength(content, 'utf8')
  // An interrupted SSH stdin can reach EOF successfully with only part of the JSON.
  const command = [
    'dir="$HOME/.claude/legal-terminal-workspaces"',
    `file="$dir/${name}"`,
    'mkdir -p "$dir" || exit 1',
    'tmp="$file.$$.tmp"',
    'trap \'rm -f "$tmp"\' 0',
    'cat > "$tmp" || exit 1',
    'actual=$(wc -c < "$tmp") || exit 1',
    `if [ "$actual" -ne ${expectedBytes} ]; then`,
    `  printf '%s\\n' "원격 작업환경 전송이 완료되지 않아 기존 기록을 유지했습니다. 다시 시도하세요. (예상 ${expectedBytes}바이트, 수신 \${actual}바이트)" >&2`,
    '  exit 1',
    'fi',
    'mv "$tmp" "$file"'
  ].join('\n')
  return new Promise((resolve, reject) => {
    const proc = spawn(sshBin, [...buildSshArgs(ssh, { usage: 'oneshot' }), command], {
      windowsHide: true
    })
    let stderr = ''
    const timer = setTimeout(() => proc.kill(), SHARED_WORKSPACE_TIMEOUT_MS)
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `원격 작업환경 저장 실패 (${code ?? 'unknown'})`))
    })
    proc.stdin?.on('error', () => {})
    proc.stdin?.end(content)
  })
}

function entryFromSnapshot(
  snapshot: WorkspaceSnapshot,
  path: string,
  fallback?: Pick<WorkspaceEntry, 'id' | 'label'>
): WorkspaceEntry {
  const metadataId = asString(snapshot.workspaceId)
  const metadataLabel = asString(snapshot.workspaceLabel)
  const identity =
    fallback ??
    (metadataId && metadataLabel ? { id: metadataId, label: metadataLabel } : undefined) ??
    workspaceIdentity(snapshot)
  const metadata = workspaceEntryMetadata(snapshot)
  return {
    id: identity.id,
    label: identity.label,
    savedAt: snapshot.savedAt,
    path,
    docs: arrayLength(snapshot.docs),
    terminals: arrayLength(snapshot.terminals),
    ...metadata,
    searchText: compactSearchText([
      identity.label,
      metadata.caseNumber,
      metadata.caseName,
      metadata.court,
      metadata.division,
      metadata.client,
      metadata.folderName,
      metadata.cwd,
      metadata.recordsFolder,
      metadata.profileId,
      metadata.sshLabel
    ])
  }
}

function isEntry(value: unknown): value is WorkspaceEntry {
  const entry = asRecord(value)
  return (
    !!entry &&
    typeof entry.id === 'string' &&
    typeof entry.label === 'string' &&
    typeof entry.savedAt === 'string' &&
    typeof entry.path === 'string' &&
    typeof entry.docs === 'number' &&
    typeof entry.terminals === 'number'
  )
}

async function readWorkspaceIndex(): Promise<WorkspaceEntry[]> {
  try {
    const raw = await readFile(workspaceIndexPath(), 'utf8')
    const parsed = JSON.parse(raw) as WorkspaceIndex
    return Array.isArray(parsed.entries) ? parsed.entries.filter(isEntry) : []
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw e
  }
}

async function writeWorkspaceIndex(entries: WorkspaceEntry[]): Promise<void> {
  const sorted = [...entries].sort((a, b) => b.savedAt.localeCompare(a.savedAt))
  await writeWorkspaceFile(
    workspaceIndexPath(),
    JSON.stringify({ version: WORKSPACE_INDEX_VERSION, entries: sorted }, null, 2)
  )
}

async function saveEntry(entry: WorkspaceEntry): Promise<void> {
  await withWorkspaceIndexLock(async () => {
    const entries = await readWorkspaceIndex()
    const next = [entry, ...entries.filter((existing) => existing.id !== entry.id)]
    await writeWorkspaceIndex(next)
  })
}

async function listStoredWorkspaceEntries(): Promise<WorkspaceEntry[]> {
  try {
    const names = await readdir(workspaceStoreDir())
    const entries = await Promise.all(
      names
        .filter((name) => name.endsWith('.json') && name !== 'workspace-index.json')
        .map(async (name) => {
          const result = await loadWorkspaceSnapshot(join(workspaceStoreDir(), name))
          return result.ok && result.snapshot && result.entry ? result.entry : null
        })
    )
    return entries.filter((entry): entry is WorkspaceEntry => !!entry)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    throw e
  }
}

export async function saveWorkspaceSnapshot(
  snapshot: WorkspaceSnapshot,
  filePath?: string
): Promise<WorkspaceSaveResult> {
  try {
    if (filePath) {
      await writeWorkspaceFile(filePath, JSON.stringify(snapshot, null, 2))
      return { ok: true, path: filePath, savedAt: snapshot.savedAt }
    }

    const identity = workspaceIdentity(snapshot)
    const path = workspaceSnapshotPath(identity.id)
    const savedSnapshot = {
      ...snapshot,
      workspaceId: identity.id,
      workspaceLabel: identity.label
    }
    const entry = entryFromSnapshot(savedSnapshot, path, identity)
    await writeWorkspaceFile(path, JSON.stringify(savedSnapshot, null, 2))
    await saveEntry(entry)
    return { ok: true, path, savedAt: savedSnapshot.savedAt, entry }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

export async function loadWorkspaceSnapshot(
  source?: string
): Promise<WorkspaceLoadResult> {
  const filePath =
    !source || source === LEGACY_WORKSPACE_ID
      ? defaultWorkspacePath()
      : isAbsolute(source)
        ? source
        : workspaceSnapshotPath(source)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!isSnapshot(parsed)) return { ok: false, path: filePath, error: '작업환경 파일 형식이 올바르지 않습니다.' }
    const identity =
      source === LEGACY_WORKSPACE_ID
        ? { id: LEGACY_WORKSPACE_ID, label: parsed.workspaceLabel ?? '이전 기본 작업환경' }
        : undefined
    return {
      ok: true,
      path: filePath,
      snapshot: parsed,
      entry: entryFromSnapshot(parsed, filePath, identity)
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ok: true, path: filePath, snapshot: null }
    return { ok: false, path: filePath, error: String(e), invalidJson: e instanceof SyntaxError }
  }
}

export async function listWorkspaceSnapshots(): Promise<WorkspaceListResult> {
  try {
    const entries = [...(await readWorkspaceIndex()), ...(await listStoredWorkspaceEntries())]
    const byId = new Map<string, WorkspaceEntry>()
    for (const entry of entries) {
      const previous = byId.get(entry.id)
      if (!previous || entry.savedAt > previous.savedAt) byId.set(entry.id, entry)
    }

    const legacy = await loadWorkspaceSnapshot(LEGACY_WORKSPACE_ID)
    if (legacy.ok && legacy.snapshot && legacy.entry && !byId.has(legacy.entry.id)) {
      byId.set(legacy.entry.id, legacy.entry)
    }

    return {
      ok: true,
      entries: [...byId.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt))
    }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

// Old project versions used the folder-only key. Preserve their history before that
// folder is next used by an ordinary case, without replacing a newer project copy.
async function preserveLegacyProjectWorkspace(location: AutomaticWorkspaceLocation, local: boolean): Promise<void> {
  if (location.caseId || location.projectId) return
  const load = (projectId?: string): Promise<WorkspaceLoadResult> => local
    ? loadWorkspaceSnapshot(workspaceIdForLocation(location.cwd, location.profileId, undefined, projectId))
    : location.ssh ? loadSharedRemote(location.ssh, location.cwd, undefined, projectId)
      : loadSnapshotFile(sharedWorkspacePath(location.cwd, undefined, projectId))
  const legacy = await load()
  if (!legacy.ok) throw new Error(legacy.error)
  if (!legacy.snapshot || !hasProjectContext(legacy.snapshot)) return
  const snapshot = legacy.snapshot
  const projectId = projectIdFromSnapshot(snapshot)
  if (!projectId) throw new Error('이전 프로젝트 작업환경의 정보를 확인할 수 없어 기존 기록을 유지했습니다.')
  const preserve = async (): Promise<void> => {
    const scoped = await load(projectId)
    if (!scoped.ok || (scoped.snapshot && !snapshotMatchesProject(scoped.snapshot, projectId))) {
      throw new Error(scoped.error || '저장된 프로젝트 정보가 일치하지 않아 기존 기록을 유지했습니다.')
    }
    const backup = createHash('sha256').update(JSON.stringify(['legacy-project-workspace', location.cwd, snapshot])).digest('hex')
    if (local) {
      const saved = await saveWorkspaceSnapshot({ ...snapshot,
        workspaceId: scoped.snapshot ? backup.slice(0, 16)
          : workspaceIdForLocation(location.cwd, location.profileId, undefined, projectId),
        workspaceLabel: snapshot.workspaceLabel || displayNameFromPath(location.cwd) || '프로젝트 작업환경' })
      if (!saved.ok) throw new Error(saved.error)
    } else {
      const name = scoped.snapshot ? `${backup.slice(0, 24)}.json` : sharedRemoteFile(location.cwd, undefined, projectId)
      if (location.ssh) await saveSharedRemoteFile(location.ssh, name, snapshot)
      else await writeWorkspaceFile(join(dirname(sharedWorkspacePath(location.cwd)), name), JSON.stringify(snapshot, null, 2))
    }
  }
  if (local) await preserve()
  else await withSharedWorkspaceLock({ ...location, projectId }, preserve)
}

async function publishAutomaticWorkspace(
  shared: WorkspaceSnapshot,
  request: WorkspaceSnapshot,
  location: AutomaticWorkspaceLocation,
  observerId: number,
  recovering = false
): Promise<void> {
  if (!snapshotMatchesLocation(shared, location)) {
    throw new Error('작업환경의 사건 또는 프로젝트 정보가 일치하지 않아 저장하지 않았습니다.')
  }
  const save = async (): Promise<void> => {
    if (recovering) {
      await workspaceIntentChain
      const stillPending = (await readWorkspaceIntents()).some((intent) =>
        intent.endpoint === workspaceEndpoint(location.ssh) && intent.cwd === location.cwd && intent.caseId === location.caseId &&
        intent.projectId === location.projectId &&
        intent.snapshot.workspaceIntentId === request.workspaceIntentId)
      if (!stillPending) return
    }
    await preserveLegacyProjectWorkspace(location, false)
    const current = await loadScopedWorkspace((caseId, projectId) => location.ssh
      ? loadSharedRemote(location.ssh, location.cwd, caseId, projectId)
      : loadSnapshotFile(sharedWorkspacePath(location.cwd, caseId, projectId)), location)
    if (!current.ok) throw new Error(current.error)
    const key = sharedLocationKey(location, observerId)
    const applied = Array.isArray(current.snapshot?.appliedWorkspaceIntents)
      ? current.snapshot.appliedWorkspaceIntents.filter((id): id is string => typeof id === 'string') : []
    const intentId = asString(request.workspaceIntentId)
    const replay = !!intentId && applied.includes(intentId)
    if (replay) return
    const reopened = agentTabsOnly({ version: 1, savedAt: shared.savedAt, terminals: request.reopenAgentTabs }).terminals as
      { id: string; cwd: string; agentProvider?: string; resumeSessionId?: string }[]
    const owned = workspaceForWindow(shared, observerId)
    const previous = knownSharedWorkspaces.get(key)
    // State-only requests have never observed the conversation list and cannot edit it.
    const mergedAgents = request.workspaceStateOnly === true
      ? { ...owned, terminals: current.snapshot?.terminals ?? [],
        closedAgentTabs: current.snapshot?.closedAgentTabs ?? [], activeTerm: current.snapshot?.activeTerm }
      : mergeSharedAgentTabs(current.snapshot ?? undefined, owned,
        recovering || shared.workspaceOpen === false ||
          (current.snapshot?.workspaceOpen === false && previous?.workspaceOpen !== false && request.workspaceReopen !== true)
          ? undefined : previous, reopened)
    const merged = mergeSharedCaseState(current.snapshot ?? undefined, mergedAgents, request.workspaceReopen === true)
    merged.appliedWorkspaceIntents = intentId ? [...applied, intentId] : applied
    delete merged.workspaceReopen
    delete merged.reopenAgentTabs
    delete merged.workspaceIntentId
    delete merged.workspaceStateOnly
    if (location.ssh) await saveSharedRemote(location.ssh, location.cwd, merged, location.caseId, location.projectId)
    else await saveSharedLocal(merged, location.cwd, location.caseId, location.projectId)
    // Recovery/state-only writes have not displayed any conversations to this window.
    if (!recovering && request.workspaceStateOnly !== true) knownSharedWorkspaces.set(key, workspaceForWindow(owned, observerId))
  }
  await withSharedWorkspaceLock(location, save)
}

export function saveAutomaticWorkspace(
  snapshot: WorkspaceSnapshot,
  location: AutomaticWorkspaceLocation,
  observerId = 0
): Promise<WorkspaceSaveResult & { remoteError?: string }> {
  return queueSharedWorkspaceOperation(() => saveAutomaticWorkspaceNow(snapshot, location, observerId))
}

async function saveAutomaticWorkspaceNow(
  snapshot: WorkspaceSnapshot,
  location: AutomaticWorkspaceLocation,
  observerId: number
): Promise<WorkspaceSaveResult & { remoteError?: string }> {
  if (!snapshotMatchesLocation(snapshot, location)) {
    return { ok: false, error: '작업환경의 사건 또는 프로젝트 정보가 일치하지 않아 저장하지 않았습니다.' }
  }
  const savedSnapshot: WorkspaceSnapshot = {
    ...workspaceForWindow(snapshot, observerId),
    workspaceId: workspaceIdForLocation(location.cwd, location.profileId, location.caseId, location.projectId),
    workspaceLabel: snapshot.workspaceLabel || displayNameFromPath(location.cwd) || '사건 작업환경',
    workspaceDevice: hostname(),
    workspaceOpen: snapshot.workspaceOpen !== false
  }
  delete savedSnapshot.workspaceReopen
  delete savedSnapshot.reopenAgentTabs
  delete savedSnapshot.workspaceIntentId
  delete savedSnapshot.workspaceStateOnly
  try {
    await preserveLegacyProjectWorkspace(location, true)
  } catch (error) {
    return { ok: false, error: String(error) }
  }
  const local = await saveWorkspaceSnapshot(savedSnapshot)
  if (!local.ok) return local
  try {
    const shared = agentTabsOnly(savedSnapshot)
    const sourceCase = asRecord(savedSnapshot.currentCase)
    const records = asString(sourceCase?.records)
    const remotePrefix = `ssh://${location.profileId}`
    shared.currentCase = {
      drafts: location.cwd,
      name: savedSnapshot.workspaceLabel,
      meta: location.projectId ? { ...asRecord(sourceCase?.meta), contextKind: 'project', projectId: location.projectId }
        : location.caseId ? { ...asRecord(sourceCase?.meta), jsId: location.caseId } : sourceCase?.meta,
      jsId: sourceCase?.jsId,
      records: !location.ssh ? records
        : records?.startsWith(`${remotePrefix}/`) ? records.slice(remotePrefix.length) : undefined
    }
    shared.terminals = (shared.terminals as Record<string, unknown>[]).map((term) => ({
      ...term,
      caseTabId: undefined,
      ssh: undefined,
      sshLabel: undefined,
      profileId: undefined,
      recordsFolder: undefined,
      suggestedRecords: undefined,
      suggestedRecordOptions: undefined
    }))
    const intentId = asString(snapshot.workspaceIntentId)
    const intent: PendingWorkspaceIntent | undefined = intentId && (snapshot.workspaceOpen === false || snapshot.workspaceReopen === true)
      ? { endpoint: workspaceEndpoint(location.ssh), cwd: location.cwd, profileId: location.profileId, caseId: location.caseId, projectId: location.projectId,
        snapshot: { ...shared, workspaceIntentId: intentId, workspaceReopen: snapshot.workspaceReopen,
          workspaceStateOnly: snapshot.workspaceStateOnly,
          reopenAgentTabs: Array.isArray(shared.terminals) ? shared.terminals.filter((tab) =>
            Array.isArray(snapshot.reopenAgentTabs) && snapshot.reopenAgentTabs.some((open) => asRecord(open)?.id === tab.id)) : [] } }
      : undefined
    if (intent) await updateWorkspaceIntents((pending) => [
      ...pending.filter((item) => item.endpoint !== intent.endpoint || item.cwd !== intent.cwd || item.caseId !== intent.caseId || item.projectId !== intent.projectId), intent
    ])
    await publishAutomaticWorkspace(shared, snapshot, location, observerId)
    if (intent) await removeWorkspaceIntent(intent)
    return local
  } catch (e) {
    // 로컬 자동 저장은 성공했으므로 복원 가능하다. 원격 실패만 별도로 알려 다음 변경 때 재시도한다.
    return { ...local, remoteError: String(e) }
  }
}

// Discovery is read-only. Background reads are acknowledged only after applying
// their exact snapshot in the renderer. Old manual backups are not open cases.
export async function listAutomaticWorkspaces(ssh?: SshProfileLike, includeClosed = false): Promise<AutomaticWorkspaceListResult> {
  try {
    await queueSharedWorkspaceOperation(() => retryWorkspaceIntents(ssh))
    let contents: { name: string; content: string }[]
    if (ssh) {
      const command = [
        'for file in "$HOME/.claude/legal-terminal-workspaces/"*.json; do',
        '  [ -f "$file" ] || continue',
        '  printf \'\\036%s\\n\' "${file##*/}"',
        '  cat "$file" || exit 1',
        'done'
      ].join('\n')
      const pooled = typeof execPooledSsh === 'function'
        ? await execPooledSsh(ssh, command, {
            timeoutMs: SHARED_WORKSPACE_TIMEOUT_MS,
            maxOutputBytes: SHARED_WORKSPACE_MAX_BYTES
          })
        : null
      const output = pooled
        ? (pooled.code === 0
            ? pooled.stdout
            : (() => { throw new Error(pooled.stderr.trim() || `원격 작업환경 목록 조회 실패 (${pooled.code ?? 'unknown'})`) })())
        : await new Promise<string>((resolve, reject) => {
            execFile(sshBin, [...buildSshArgs(ssh, { usage: 'oneshot' }), command],
              { timeout: SHARED_WORKSPACE_TIMEOUT_MS, windowsHide: true, maxBuffer: SHARED_WORKSPACE_MAX_BYTES },
              (error, stdout) => error ? reject(error) : resolve(stdout))
          })
      contents = output.split('\x1e').filter((part) => part.trim()).map((part) => {
        const newline = part.indexOf('\n')
        return { name: part.slice(0, newline), content: part.slice(newline + 1) }
      })
    } else {
      const dir = dirname(sharedWorkspacePath(''))
      const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      contents = await Promise.all(names.filter((name) => /^[a-f0-9]{24}\.json$/.test(name))
        .map(async (name) => ({ name, content: await readFile(join(dir, name), 'utf8') })))
    }
    const filenames = new Set(contents.map(({ name }) => name))
    const snapshots = new Map<string, WorkspaceSnapshot>()
    for (const { name, content } of contents) {
      try {
        const snapshot: unknown = JSON.parse(content)
        // Android and older desktop snapshots lack workspaceOpen but still belong in history.
        if (!isSnapshot(snapshot)) continue
        const source = asRecord(snapshot.currentCase)
        const cwd = asString(source?.drafts)
        if (!cwd?.startsWith('/') || !asString(source?.name)) continue
        const caseId = asString(asRecord(source?.meta)?.jsId)
        const projectId = projectIdFromSnapshot(snapshot)
        if (!snapshotMatchesLocation(snapshot, { caseId, projectId })) continue
        const canonical = sharedRemoteFile(cwd, caseId, projectId)
        // A damaged canonical file still supersedes older copies of the same workspace.
        if (name !== canonical && filenames.has(canonical)) continue
        const previous = snapshots.get(canonical)
        if (!previous || snapshot.savedAt > previous.savedAt) snapshots.set(canonical, agentTabsOnly(snapshot))
      } catch {
        // A damaged backup must not prevent other cases from being discovered.
      }
    }
    return { ok: true, snapshots: [...snapshots.values()]
      .filter((snapshot) => includeClosed || snapshot.workspaceOpen === true).sort(compareSharedCaseOrder) }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

export function loadAutomaticWorkspace(
  location: AutomaticWorkspaceLocation,
  observerId = 0,
  observe = true
): Promise<AutomaticWorkspaceLoadResult> {
  const load = (): Promise<AutomaticWorkspaceLoadResult> => loadAutomaticWorkspaceNow(location, observerId, observe)
  return observe ? queueSharedWorkspaceOperation(load) : load()
}

async function loadAutomaticWorkspaceNow(
  location: AutomaticWorkspaceLocation,
  observerId: number,
  observe: boolean
): Promise<AutomaticWorkspaceLoadResult> {
  const local = await loadScopedWorkspace(
    (caseId, projectId) => loadWorkspaceSnapshot(workspaceIdForLocation(location.cwd, location.profileId, caseId, projectId)),
    location
  )
  if (local.snapshot) local.snapshot = workspaceForWindow(local.snapshot, observerId)
  try {
    if (observe) await retryWorkspaceIntents(location.ssh)
    else await queueSharedWorkspaceOperation(() => retryWorkspaceIntents(location.ssh))
  } catch (error) {
    return { ok: false, local, error: String(error) }
  }
  if (!location.ssh) {
    const shared = await loadScopedWorkspace(
      (caseId, projectId) => loadSnapshotFile(sharedWorkspacePath(location.cwd, caseId, projectId)), location
    )
    if (shared.snapshot) shared.snapshot = workspaceForWindow(shared.snapshot, observerId)
    if (observe && shared.ok && shared.snapshot) knownSharedWorkspaces.set(sharedLocationKey(location, observerId), shared.snapshot)
    return {
      ok: shared.ok && (local.ok || (local.invalidJson === true && !!shared.snapshot)),
      local,
      remote: shared,
      error: shared.error || (local.invalidJson && shared.snapshot ? undefined : local.error)
    }
  }
  const remote = await loadScopedWorkspace(
    (caseId, projectId) => loadSharedRemote(location.ssh!, location.cwd, caseId, projectId), location
  )
  if (remote.snapshot) remote.snapshot = workspaceForWindow(remote.snapshot, observerId)
  if (observe && remote.ok && remote.snapshot) knownSharedWorkspaces.set(sharedLocationKey(location, observerId), remote.snapshot)
  return {
    ok: remote.ok && (local.ok || (local.invalidJson === true && !!remote.snapshot)),
    local,
    remote,
    error: remote.error || (local.invalidJson && remote.snapshot ? undefined : local.error)
  }
}

export function observeAutomaticWorkspace(
  location: AutomaticWorkspaceLocation,
  snapshot: WorkspaceSnapshot,
  observerId = 0
): Promise<void> {
  if (!isSnapshot(snapshot)) throw new Error('작업환경 파일 형식이 올바르지 않습니다.')
  if (!snapshotMatchesLocation(snapshot, location)) {
    throw new Error('작업환경의 사건 또는 프로젝트 정보가 일치하지 않아 적용하지 않았습니다.')
  }
  return queueSharedWorkspaceOperation(async () => {
    knownSharedWorkspaces.set(sharedLocationKey(location, observerId), agentTabsOnly(workspaceForWindow(snapshot, observerId)))
  })
}
