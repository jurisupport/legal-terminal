import { Client, type ClientChannel, type FileEntryWithStats, type SFTPWrapper, type Stats, type TcpConnectionDetails, utils } from 'ssh2'
import { connect as connectSocket, type Socket } from 'net'
import { createHash, randomUUID } from 'crypto'
import { open, readFile, rm } from 'fs/promises'
import { existsSync } from 'fs'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { homedir } from 'os'
import { join, posix } from 'path'
import { getSettings, type SshProfile } from './settings'
import {
  invalidateRemoteDirListCache,
  readRemoteDirListCache,
  rememberRemoteDirListCache
} from './remoteDirListCache'
import {
  invalidateRemoteFileCache,
  readRemoteFileCache,
  rememberRemoteFileCache
} from './remoteFileCache'
import { SshConnectionPool, type SshConnection } from './sshConnectionPool'
import { verifySshHostKey } from './sshHostKeys'
import type { AgentSshConn } from './agent/agent-types'

// ── ssh:// URI 스킴 ──
// 형식: ssh://<profileId>/<원격절대경로>  (profileId는 UUID라 슬래시 없음)
// 예) ssh://abc-123/Users/me/cases/강상우  →  profileId=abc-123, path=/Users/me/cases/강상우
const SCHEME = 'ssh://'

export function isRemote(p: string | undefined): boolean {
  return !!p && p.startsWith(SCHEME)
}

export function parseRemote(uri: string): { profileId: string; path: string } {
  const rest = uri.slice(SCHEME.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return { profileId: rest, path: '/' }
  return { profileId: rest.slice(0, slash), path: rest.slice(slash) }
}

export function makeRemote(profileId: string, path: string): string {
  return SCHEME + profileId + (path.startsWith('/') ? path : '/' + path)
}

// ── 연결 풀 (profileId → SFTP) ──
const MAX_TOTAL_CONNECTIONS = 4
const connectionPool = new SshConnectionPool(connect, MAX_TOTAL_CONNECTIONS)
const connectionProfiles = new WeakMap<Client, AgentSshConn>()

const winAgent = '\\\\.\\pipe\\openssh-ssh-agent'
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']
const SSH_READ_TIMEOUT_MS = 120_000
const SSH_QUICK_READ_TIMEOUT_MS = 8_000
const RCLONE_PROCESS_TIMEOUT = '60s'
const RCLONE_PROCESS_TIMEOUT_MS = 60_000
const RCLONE_IO_TIMEOUT = '30s'
const RCLONE_CONNECT_TIMEOUT = '10s'
const RCLONE_READ_TIMEOUT_MS = RCLONE_PROCESS_TIMEOUT_MS + 15_000
const RCLONE_LIST_TIMEOUT_MS = 15_000
const RCLONE_LIST_MERGE_TIMEOUT_MS = 2_500
const REMOTE_CLOUD_HYDRATE_TIMEOUT_MS = 10 * 60_000
const REMOTE_MATERIALIZE_TMP_ROOT = '/tmp/legal-terminal-rclone-materialize'
const REMOTE_LOCAL_MUTATION_WINDOW_MS = 30_000
const REMOTE_DIR_CACHE_TTL_MS = 10 * 60_000
const REMOTE_DIR_CACHE_MAX = 500
// Older directory caches omit the user-visible .hearings folder.
const REMOTE_DIR_DISK_CACHE_NAMESPACE = 'remote-fs-v2'
const REMOTE_FILE_CACHE_NAMESPACE = 'remote-file'
const REMOTE_PREFETCH_CONCURRENCY = 4
const REMOTE_PREFETCH_COOLDOWN_MS = 10 * 60_000
const REMOTE_RCLONE_LIST_BACKOFF_MS = 30_000
const remotePrefetching = new Set<string>()
const remotePrefetchedAt = new Map<string, number>()
const remotePrefetchQueue: RemotePrefetchJob[] = []
const remoteOneDriveListInflight = new Map<string, Promise<Entry[]>>()
const remoteOneDriveListBackoffUntil = new Map<string, number>()
const remoteLocalMutatedAt = new Map<string, number>()
let remotePrefetchActive = 0

interface RemoteExecResult {
  stdout: Buffer
  stderr: Buffer
  code: number | null
  signal?: string
}

interface RemoteExecOptions {
  signal?: AbortSignal
  maxOutputBytes?: number
  timeoutMs: number
  timeoutMessage: string
  onStdout?: (chunk: Buffer) => void
}

interface RemotePrefetchJob {
  key: string
  profileId: string
  cloudPath: string
  targetPath: string
}

function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

function isLikelyOneDrivePath(path: string): boolean {
  return path.includes('/OneDrive/') || path.includes('/Library/CloudStorage/OneDrive')
}

function oneDriveCloudPath(path: string): string | undefined {
  const marker = '/OneDrive/'
  const idx = path.indexOf(marker)
  if (idx >= 0) return 'onedrive:' + path.slice(idx + marker.length).normalize('NFC')
  const cloudStorage = path.match(/\/Library\/CloudStorage\/OneDrive[^/]*\/(.+)$/)
  return cloudStorage ? 'onedrive:' + cloudStorage[1].normalize('NFC') : undefined
}

function entryKey(name: string): string {
  return name.normalize('NFC')
}

function sortEntryArray(entries: Entry[]): Entry[] {
  return [...entries].sort((a, b) =>
    a.isDir === b.isDir ? a.name.localeCompare(b.name, 'ko') : a.isDir ? -1 : 1
  )
}

function mergeEntries(localEntries: Entry[], cloudEntries: Entry[]): Entry[] {
  const byName = new Map<string, Entry>()
  for (const entry of cloudEntries) byName.set(entryKey(entry.name), entry)
  for (const entry of localEntries) byName.set(entryKey(entry.name), entry)
  return sortEntryArray([...byName.values()])
}

function mergePdfEntries(
  localEntries: { name: string; path: string }[],
  cloudEntries: { name: string; path: string }[]
): { name: string; path: string }[] {
  const byPath = new Map<string, { name: string; path: string }>()
  for (const entry of cloudEntries) byPath.set(entry.path.normalize('NFC'), entry)
  for (const entry of localEntries) byPath.set(entry.path.normalize('NFC'), entry)
  return [...byPath.values()]
}

function remoteRcloneBootstrap(): string {
  return [
    'PATH="/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:$PATH"',
    'rclone_bin=$(command -v rclone 2>/dev/null || true)',
    'if [ -z "$rclone_bin" ]; then',
    '  for p in /opt/homebrew/bin/rclone /usr/local/bin/rclone /opt/local/bin/rclone; do',
    '    [ -x "$p" ] && rclone_bin="$p" && break',
    '  done',
    'fi',
    'if [ -z "$rclone_bin" ]; then',
    '  echo "rclone not found on remote Mac" >&2',
    '  exit 127',
    'fi',
    'lt_timeout_bin=$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)',
    'lt_rclone_pid=',
    'lt_rclone_watchdog=',
    'lt_rclone_cleanup() {',
    '  if [ -n "${lt_rclone_watchdog:-}" ]; then',
    '    kill "$lt_rclone_watchdog" >/dev/null 2>&1 || true',
    '    wait "$lt_rclone_watchdog" >/dev/null 2>&1 || true',
    '    lt_rclone_watchdog=',
    '  fi',
    '  if [ -n "${lt_rclone_pid:-}" ] && kill -0 "$lt_rclone_pid" >/dev/null 2>&1; then',
    '    if command -v pgrep >/dev/null 2>&1; then',
    '      for lt_child in $(pgrep -P "$lt_rclone_pid" 2>/dev/null); do kill "$lt_child" >/dev/null 2>&1 || true; done',
    '    fi',
    '    kill "$lt_rclone_pid" >/dev/null 2>&1 || true',
    '    sleep 1',
    '    if command -v pgrep >/dev/null 2>&1; then',
    '      for lt_child in $(pgrep -P "$lt_rclone_pid" 2>/dev/null); do kill -9 "$lt_child" >/dev/null 2>&1 || true; done',
    '    fi',
    '    kill -9 "$lt_rclone_pid" >/dev/null 2>&1 || true',
    '    wait "$lt_rclone_pid" >/dev/null 2>&1 || true',
    '  fi',
    '  lt_rclone_pid=',
    '}',
    'trap lt_rclone_cleanup HUP INT TERM EXIT',
    'lt_rclone() {',
    '  lt_rclone_cleanup',
    '  if [ -n "$lt_timeout_bin" ]; then',
    `    "$lt_timeout_bin" -k 5s ${RCLONE_PROCESS_TIMEOUT} "$rclone_bin" "$@" --timeout ${RCLONE_IO_TIMEOUT} --contimeout ${RCLONE_CONNECT_TIMEOUT} &`,
    '  else',
    `    "$rclone_bin" "$@" --timeout ${RCLONE_IO_TIMEOUT} --contimeout ${RCLONE_CONNECT_TIMEOUT} &`,
    '  fi',
    '  lt_rclone_pid=$!',
    `  ( sleep ${Math.ceil(RCLONE_PROCESS_TIMEOUT_MS / 1000)}; kill "$lt_rclone_pid" >/dev/null 2>&1 || true; sleep 2; kill -9 "$lt_rclone_pid" >/dev/null 2>&1 || true ) &`,
    '  lt_rclone_watchdog=$!',
    '  wait "$lt_rclone_pid"',
    '  lt_rclone_status=$?',
    '  lt_rclone_cleanup',
    '  return "$lt_rclone_status"',
    '}'
  ].join('\n')
}

function remoteMaterializeTmpPath(profileId: string, cloudPath: string): string {
  const rel = cloudPath.replace(/^[^:]+:/, '')
  const hash = createHash('sha256')
    .update(profileId + '\0' + cloudPath)
    .digest('hex')
    .slice(0, 24)
  const base = posix.basename(rel) || 'file'
  return posix.join(REMOTE_MATERIALIZE_TMP_ROOT, profileId, `${hash}-${base}`)
}

function remoteExitError(result: RemoteExecResult, fallback: string): Error {
  const msg = result.stderr.toString('utf8').trim()
  const status =
    result.signal && result.code !== 0
      ? `원격 명령 종료 코드 ${result.code ?? 'unknown'} (${result.signal})`
      : `원격 명령 종료 코드 ${result.code ?? 'unknown'}`
  return new Error(msg || fallback || status)
}

function noteRemoteLocalMutation(path: string): void {
  if (!isLikelyOneDrivePath(path)) return
  remoteLocalMutatedAt.set(path.replace(/\/+$/, '') || '/', Date.now())
}

function hasRecentRemoteLocalMutation(path: string): boolean {
  const key = path.replace(/\/+$/, '') || '/'
  const at = remoteLocalMutatedAt.get(key)
  return at !== undefined && Date.now() - at < REMOTE_LOCAL_MUTATION_WINDOW_MS
}

async function listRemoteOneDriveEntries(
  profileId: string,
  cloudPath: string,
  localDir: string,
  timeoutMs = RCLONE_LIST_TIMEOUT_MS
): Promise<Entry[]> {
  const backoffKey = `${profileId}\0${cloudPath}\0${localDir}`
  const backoffUntil = remoteOneDriveListBackoffUntil.get(backoffKey) ?? 0
  if (Date.now() < backoffUntil) throw new Error('rclone list backed off after recent failure')

  const listKey = `${backoffKey}\0${timeoutMs}`
  const existing = remoteOneDriveListInflight.get(listKey)
  if (existing) return await existing

  const script = [
    remoteRcloneBootstrap(),
    `cloud=${shq(cloudPath)}`,
    'lt_rclone lsf "$cloud" --max-depth 1 --format p --retries=1 --low-level-retries=1'
  ].join('\n')

  const request = (async (): Promise<Entry[]> => {
    const result = await execRemoteCommand(profileId, script, {
      timeoutMs,
      timeoutMessage: 'rclone list timed out'
    })
    if (result.code !== 0) throw remoteExitError(result, `rclone 종료 코드 ${result.code}`)
    return result.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .flatMap((raw): Entry[] => {
        if (!raw) return []
        const isDir = raw.endsWith('/')
        const rel = raw.replace(/\/+$/, '')
        const name = posix.basename(rel)
        if (!name || (name.startsWith('.') && name !== '.hearings')) return []
        return [
          {
            name,
            path: makeRemote(profileId, posix.join(localDir, rel)),
            isDir
          }
        ]
      })
  })()
  remoteOneDriveListInflight.set(listKey, request)
  try {
    const entries = await request
    remoteOneDriveListBackoffUntil.delete(backoffKey)
    return entries
  } catch (e) {
    remoteOneDriveListBackoffUntil.set(backoffKey, Date.now() + REMOTE_RCLONE_LIST_BACKOFF_MS)
    throw e
  } finally {
    if (remoteOneDriveListInflight.get(listKey) === request) remoteOneDriveListInflight.delete(listKey)
  }
}

async function deleteRemoteOneDrivePath(profileId: string, cloudPath: string): Promise<void> {
  const script = [
    remoteRcloneBootstrap(),
    `cloud=${shq(cloudPath)}`,
    [
      'lt_rclone deletefile "$cloud" --retries=1 --low-level-retries=1 && exit 0',
      'file_status=$?',
      'lt_rclone purge "$cloud" --retries=1 --low-level-retries=1 && exit 0',
      'purge_status=$?',
      'echo "rclone deletefile failed: $file_status; purge failed: $purge_status" >&2',
      'exit "$purge_status"'
    ].join('\n')
  ].join('\n')

  const result = await execRemoteCommand(profileId, script, {
    timeoutMs: RCLONE_READ_TIMEOUT_MS * 2,
    timeoutMessage: 'rclone delete timed out'
  })
  if (result.code !== 0) throw remoteExitError(result, `rclone 종료 코드 ${result.code}`)
}

async function listRemoteOneDrivePdfs(
  profileId: string,
  cloudPath: string,
  localRoot: string,
  timeoutMs = RCLONE_LIST_TIMEOUT_MS
): Promise<{ name: string; path: string }[]> {
  const script = [
    remoteRcloneBootstrap(),
    `cloud=${shq(cloudPath)}`,
    'lt_rclone lsf "$cloud" --recursive --files-only --format p --retries=1 --low-level-retries=1'
  ].join('\n')

  const result = await execRemoteCommand(profileId, script, {
    timeoutMs,
    timeoutMessage: 'rclone pdf list timed out'
  })
  if (result.code !== 0) throw remoteExitError(result, `rclone 종료 코드 ${result.code}`)
  return result.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .flatMap((rel): { name: string; path: string }[] => {
      if (!rel || !rel.toLowerCase().endsWith('.pdf')) return []
      return [{ name: posix.basename(rel), path: makeRemote(profileId, posix.join(localRoot, rel)) }]
    })
}

async function getProfile(profileId: string): Promise<SshProfile> {
  const settings = await getSettings()
  const profile = (settings.sshProfiles ?? []).find((p) => p.id === profileId)
  if (!profile) throw new Error('SSH 프로필을 찾을 수 없습니다: ' + profileId)
  return profile
}

function projectSsh(profile: AgentSshConn): AgentSshConn {
  const { host, user, port, identityFile, remoteControl } = profile
  return { host, user, port, identityFile, remoteControl }
}

function sameProjectSsh(left: AgentSshConn, right: AgentSshConn): boolean {
  return left.host === right.host && left.user === right.user && (left.port || 22) === (right.port || 22)
    && (left.identityFile ?? '') === (right.identityFile ?? '') && !!left.remoteControl === !!right.remoteControl
}

async function verifyProjectConnection(profileId: string, expected: AgentSshConn, connection: SshConnection): Promise<void> {
  const current = await getProfile(profileId)
  const connected = connectionProfiles.get(connection.client)
  if (!connected || !sameProjectSsh(current, connected)) {
    connectionPool.discard(profileId, connection)
    throw new Error('SSH 프로필이 변경되어 기존 연결을 종료했습니다. 프로젝트 대화를 다시 열어 주세요.')
  }
  if (!sameProjectSsh(current, expected)) throw new Error('SSH 프로필이 변경되었습니다. 프로젝트 대화를 다시 열어 주세요.')
}

// 프로필 + 기본 키/agent로 ssh2 접속 설정을 만든다.
// 비밀번호 인증은 지원하지 않음(파일 패널은 키/agent 필요) — 실패 시 명확한 에러를 던진다.
async function buildConfig(p: SshProfile): Promise<Record<string, unknown>> {
  const cfg: Record<string, unknown> = {
    host: p.host,
    port: p.port || 22,
    username: p.user,
    readyTimeout: 60000,
    keepaliveInterval: 20000
  }
  // agent (Windows OpenSSH 명명 파이프 또는 SSH_AUTH_SOCK)
  const agent =
    process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? winAgent : undefined)
  if (agent) cfg.agent = agent

  // 개인키: 프로필 지정 키 → 없으면 ~/.ssh/기본 키. 암호화된 키는(패스프레이즈 필요) 건너뛰고 agent에 의존.
  const keyPath =
    p.identityFile && p.identityFile.trim()
      ? p.identityFile.trim()
      : DEFAULT_KEYS.map((k) => join(homedir(), '.ssh', k)).find((f) => existsSync(f))
  if (keyPath && existsSync(keyPath)) {
    try {
      const raw = await readFile(keyPath)
      const parsed = utils.parseKey(raw)
      // parseKey는 암호화된 키면 Error(또는 passphrase 요구)를 반환 → 그땐 privateKey 생략
      if (!(parsed instanceof Error)) cfg.privateKey = raw
    } catch {
      /* 키 읽기 실패 시 agent에 의존 */
    }
  }
  if (!cfg.agent && !cfg.privateKey) {
    throw new Error(
      '사용 가능한 인증 수단이 없습니다. SSH 키(개인키 파일)를 프로필에 지정하거나 ssh-agent에 키를 등록하세요. (파일 패널은 비밀번호 인증을 지원하지 않습니다)'
    )
  }
  return cfg
}

function connect(profileId: string): Promise<SshConnection> {
  return (async () => {
    const profile = await getProfile(profileId)
    const cfg = await buildConfig(profile)

    return await new Promise<SshConnection>((resolve, reject) => {
      const client = new Client()
      connectionProfiles.set(client, projectSsh(profile))
      const hostVerification = new AbortController()
      let hostVerificationError: Error | undefined
      let settled = false
      let connection: SshConnection | undefined
      const failConnection = (err: Error): void => {
        hostVerification.abort()
        if (!settled) {
          settled = true
          reject(hostVerificationError ?? err)
          client.destroy()
          return
        }
        if (connection) connectionPool.discard(profileId, connection)
      }
      client.on('ready', () => {
        client.sftp((err, sftp) => {
          if (err) {
            failConnection(err)
            return
          }
          connection = { client, sftp }
          settled = true
          resolve(connection)
        })
      })
      client.on('error', failConnection)
      client.on('close', () => {
        hostVerification.abort()
        if (!settled) {
          settled = true
          reject(new Error('SSH 연결이 준비되기 전에 종료되었습니다.'))
          client.destroy()
          return
        }
        if (connection) connectionPool.discard(profileId, connection)
      })
      client.connect({
        ...cfg,
        hostVerifier: (key: Buffer, verify: (accepted: boolean) => void): void => {
          void verifySshHostKey(profile, key, hostVerification.signal).then(
            (accepted) => { if (!hostVerification.signal.aborted) verify(accepted) },
            (error: unknown) => {
              hostVerificationError = error instanceof Error ? error : new Error(String(error))
              if (!hostVerification.signal.aborted) verify(false)
            }
          )
        }
      })
    })
  })()
}

async function getSftp(profileId: string): Promise<SFTPWrapper> {
  return (await connectionPool.get(profileId)).sftp
}

function getConnection(profileId: string): Promise<SshConnection> {
  return connectionPool.get(profileId)
}

async function privateAgentDirectory(profileId: string, namespace: string, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('프로젝트 ID가 작업 폴더 이름으로 안전하지 않습니다.')
  const profile = projectSsh(await getProfile(profileId))
  const connection = await getConnection(profileId)
  await verifyProjectConnection(profileId, profile, connection)
  const { sftp } = connection
  let cwd = await sftpRequest<string>(sftp, (done) => sftp.realpath('.', done))
  if (!posix.isAbsolute(cwd) || posix.normalize(cwd) !== cwd || cwd.includes('\0')) throw new Error('원격 홈 폴더 경로를 확인할 수 없습니다.')
  for (const name of ['.legal-terminal', namespace, id]) {
    cwd = posix.join(cwd, name)
    const inspect = (): Promise<Stats> => sftpRequest(sftp, (done) => sftp.lstat(cwd, done))
    let info = await inspect().catch((error: Error & { code?: number }) => {
      if (error.code === 2) return undefined
      throw error
    })
    if (!info) {
      // A concurrent creator is safe only after the same canonical-directory check below.
      await sftpRequest<void>(sftp, (done) => sftp.mkdir(cwd, { mode: 0o700 }, done)).catch(async (error) => {
        await inspect().catch(() => { throw error })
      })
      info = await inspect()
    }
    if (info.isSymbolicLink() || !info.isDirectory() || await sftpRequest<string>(sftp, (done) => sftp.realpath(cwd, done)) !== cwd) {
      throw new Error('원격 프로젝트 작업 폴더가 지정된 저장 위치를 벗어나거나 안전한 폴더가 아닙니다.')
    }
  }
  await verifyProjectConnection(profileId, profile, connection)
  return { cwd, profile, client: connection.client }
}


export async function rfsProjectWorkspace(profileId: string, projectId: string): Promise<{ cwd: string; ssh: AgentSshConn; profileId: string }> {
  const { cwd, profile } = await privateAgentDirectory(profileId, 'project-workspaces', projectId)
  return { cwd, profileId, ssh: profile }
}

export async function rfsBoardClaudeConnection(uri: string) {
  const { profileId, path } = parseRemote(uri)
  if (!isRemote(uri) || !profileId || !posix.isAbsolute(path)) throw new Error('업무 보드의 SSH 작업 폴더를 확인하세요.')
  const id = createHash('sha256').update(path).digest('hex')
  const { cwd, client } = await privateAgentDirectory(profileId, 'board-sessions', id)
  return { cwd, client }
}

type ForwardHandler = (accept: () => ClientChannel, reject: () => void) => void
const localForwards = new WeakMap<Client, { ports: Map<number, ForwardHandler>; pending: number; dispatch: (details: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void) => void }>()

export async function rfsForwardLocal(profileId: string, localUrl: string, onDisconnect: () => void, expectedSsh?: AgentSshConn): Promise<{ url: string; close: () => void }> {
  const target = new URL(localUrl)
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password || target.port === '0' || /[?#]/.test(localUrl) || !/^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(localUrl)) {
    throw new Error('프로젝트 도구는 로컬 127.0.0.1 HTTP 주소만 연결할 수 있습니다.')
  }
  const profile = projectSsh(await getProfile(profileId))
  if (expectedSsh && !sameProjectSsh(profile, expectedSsh)) throw new Error('SSH 프로필이 변경되었습니다. 프로젝트 대화를 다시 열어 주세요.')
  const connection = await getConnection(profileId)
  await verifyProjectConnection(profileId, expectedSsh ?? profile, connection)
  const { client } = connection
  let dispatcher = localForwards.get(client)
  if (!dispatcher) {
    const ports = new Map<number, ForwardHandler>()
    dispatcher = { ports, pending: 0, dispatch: (details, accept, reject) => {
      const handle = details.destIP === '127.0.0.1' && ['127.0.0.1', '::1'].includes(details.srcIP) &&
        Number.isInteger(details.srcPort) && details.srcPort > 0 && details.srcPort <= 65535 ? ports.get(details.destPort) : undefined
      if (handle) handle(accept, reject)
      else reject()
    } }
    localForwards.set(client, dispatcher)
    client.on('tcp connection', dispatcher.dispatch)
  }
  const shared = dispatcher
  shared.pending++
  return await new Promise((resolve, reject) => {
    let port: number | undefined
    let closed = false, settled = false, pending = true
    const sockets = new Set<Socket | ClientChannel>()
    const releasePending = (): void => { if (pending) { pending = false; shared.pending-- } }
    const cleanup = (): void => {
      clearTimeout(timer)
      client.removeListener('error', disconnected)
      client.removeListener('end', disconnected)
      client.removeListener('close', disconnected)
      releasePending()
      if (port !== undefined) {
        shared.ports.delete(port)
        try { client.unforwardIn('127.0.0.1', port, () => {}) } catch { /* disconnected */ }
      }
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      if (!shared.pending && !shared.ports.size) {
        client.removeListener('tcp connection', shared.dispatch)
        localForwards.delete(client)
      }
    }
    const close = (): void => { if (!closed) { closed = true; cleanup() } }
    const disconnected = (): void => {
      if (closed) return
      close()
      if (settled) onDisconnect()
      else { settled = true; reject(new Error('프로젝트 원격 도구 연결이 종료되었습니다.')) }
    }
    const timer = setTimeout(disconnected, 15_000)
    client.once('error', disconnected)
    client.once('end', disconnected)
    client.once('close', disconnected)
    try {
      client.forwardIn('127.0.0.1', 0, (error, assignedPort) => {
        if (closed) {
          if (!error) try { client.unforwardIn('127.0.0.1', assignedPort, () => {}) } catch { /* disconnected */ }
          return
        }
        if (error || !Number.isInteger(assignedPort) || assignedPort <= 0 || assignedPort > 65535 || shared.ports.has(assignedPort)) {
          close(); settled = true
          reject(error ?? new Error('프로젝트 원격 도구의 전용 포트를 만들 수 없습니다.'))
          return
        }
        port = assignedPort
        releasePending()
        clearTimeout(timer)
        shared.ports.set(port, (accept, rejectChannel) => {
          if (closed) { rejectChannel(); return }
          const channel = accept()
          const socket = connectSocket({ host: '127.0.0.1', port: Number(target.port || 80) })
          sockets.add(channel); sockets.add(socket)
          const remove = (): void => { sockets.delete(channel); sockets.delete(socket); channel.destroy(); socket.destroy() }
          channel.once('error', remove)
          channel.once('close', remove)
          socket.once('error', disconnected)
          socket.once('close', remove)
          channel.pipe(socket).pipe(channel)
        })
        settled = true
        resolve({ url: `http://127.0.0.1:${port}${target.pathname}`, close })
      })
    } catch (error) { close(); settled = true; reject(error) }
  })
}

async function execRemoteCommand(
  profileId: string,
  command: string,
  opts: RemoteExecOptions
): Promise<RemoteExecResult> {
  const { client } = await getConnection(profileId)
  opts.signal?.throwIfAborted()
  return await new Promise<RemoteExecResult>((resolve, reject) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let stream: ClientChannel | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutError: Error | undefined
    let bytes = 0

    const finish = (err?: Error, result?: RemoteExecResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      opts.signal?.removeEventListener('abort', terminate)
      if (err) reject(err)
      else resolve(result ?? { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code: 0 })
    }
    const terminate = (): void => {
      if (timeoutError || settled) return
      timeoutError = new Error(opts.timeoutMessage)
      if (!stream) {
        finish(timeoutError)
        return
      }
      try {
        stream.signal('TERM')
      } catch {
        /* best effort */
      }
      killTimer = setTimeout(() => {
        try {
          stream?.signal('KILL')
        } catch {
          /* best effort */
        }
        try {
          stream?.close()
        } catch {
          /* best effort */
        }
        finish(timeoutError)
      }, 2_000)
    }
    timer = setTimeout(terminate, opts.timeoutMs)
    opts.signal?.addEventListener('abort', terminate, { once: true })
    const collect = (list: Buffer[], chunk: Buffer | string): Buffer | undefined => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.length
      if (opts.maxOutputBytes && bytes > opts.maxOutputBytes) {
        terminate()
        return
      }
      list.push(buf)
      return buf
    }

    client.exec(command, (err, channel) => {
      if (err) {
        finish(err)
        return
      }
      stream = channel
      if (settled) {
        channel.on('error', () => {})
        try { channel.signal('TERM') } catch { /* already closed */ }
        channel.close()
        return
      }
      channel.on('data', (chunk: Buffer | string) => {
        const buf = collect(stdout, chunk)
        if (buf) opts.onStdout?.(buf)
      })
      channel.stderr.on('data', (chunk: Buffer | string) => {
        collect(stderr, chunk)
      })
      channel.on('error', (streamErr: unknown) => {
        finish(streamErr instanceof Error ? streamErr : new Error(String(streamErr)))
      })
      channel.on('close', (code: number | null, signal?: string) => {
        if (timeoutError) {
          finish(timeoutError)
          return
        }
        finish(undefined, {
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          code,
          signal
        })
      })
    })
  })
}

export async function rfsBoardApprovedCommand(cwd: string, command: string, signal: AbortSignal): Promise<string> {
  const { profileId, path } = parseRemote(cwd)
  const result = await execRemoteCommand(profileId, `cd ${shq(path)} && /bin/sh -c ${shq(command)}`, {
    signal, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024,
    timeoutMessage: '승인된 원격 명령이 중단되었습니다. 원격 실행 결과를 확인하세요.'
  })
  if (result.code !== 0) throw remoteExitError(result, '승인된 명령의 실행 결과를 확인해 주세요.')
  return result.stdout.toString('utf8') + result.stderr.toString('utf8')
}

const pooledSshBackoffUntil = new Map<string, number>()
const POOLED_SSH_BACKOFF_MS = 60_000

function pooledSshKey(ssh: { host: string; user: string; port?: number; identityFile?: string }): string {
  return `${ssh.user}@${ssh.host}:${ssh.port || 22}:${ssh.identityFile?.trim() ?? ''}`
}

export async function execPooledSshCommand(
  ssh: { host: string; user: string; port?: number; identityFile?: string },
  command: string,
  opts: { timeoutMs: number; maxOutputBytes?: number }
): Promise<{ stdout: string; stderr: string; code: number | null } | null> {
  const key = pooledSshKey(ssh)
  const retryAt = pooledSshBackoffUntil.get(key)
  if (retryAt && Date.now() < retryAt) return null

  const settings = await getSettings()
  const targetPort = ssh.port || 22
  const targetIdentity = ssh.identityFile?.trim() ?? ''
  const profile = (settings.sshProfiles ?? []).find(
    (p) =>
      p.host === ssh.host &&
      p.user === ssh.user &&
      (p.port || 22) === targetPort &&
      (p.identityFile?.trim() ?? '') === targetIdentity
  )
  if (!profile) return null

  try {
    const result = await execRemoteCommand(profile.id, command, {
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      timeoutMessage: '원격 SSH 명령 시간이 초과되었습니다.'
    })
    pooledSshBackoffUntil.delete(key)
    return {
      stdout: result.stdout.toString('utf8'),
      stderr: result.stderr.toString('utf8'),
      code: result.code
    }
  } catch {
    pooledSshBackoffUntil.set(key, Date.now() + POOLED_SSH_BACKOFF_MS)
    return null
  }
}

export function disposeRemote(profileId?: string): void {
  pooledSshBackoffUntil.clear()
  invalidateRemoteDirCache(profileId)
  connectionPool.dispose(profileId)
}

// ── SFTP 작업 ──
const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

interface Entry {
  name: string
  path: string
  isDir: boolean
  mtimeMs?: number
  size?: number
}

export interface RfsReadProgress {
  totalBytes?: number
  downloadedBytes: number
}

export interface RfsListOptions {
  refresh?: boolean
  prefetch?: boolean
  followSymlinks?: boolean
}

interface RemoteDirCacheEntry {
  entries: Entry[]
  ts: number
}

const remoteDirCache = new Map<string, RemoteDirCacheEntry>()
const remoteDirInflight = new Map<string, Promise<Entry[]>>()

function normalizeRemoteDirPath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '')
  return trimmed || '/'
}

function remoteDirCacheKey(profileId: string, path: string): string {
  return `${profileId}\0${normalizeRemoteDirPath(path)}`
}

function remoteFileCacheKey(profileId: string, path: string, signature?: string): string {
  return `${profileId}\0${path.normalize('NFC')}${signature ? `\0${signature}` : ''}`
}

function cloneEntries(entries: Entry[]): Entry[] {
  return entries.map((entry) => ({ ...entry }))
}

function rememberRemoteDir(profileId: string, path: string, entries: Entry[]): void {
  const key = remoteDirCacheKey(profileId, path)
  if (remoteDirCache.has(key)) remoteDirCache.delete(key)
  remoteDirCache.set(key, { entries: cloneEntries(entries), ts: Date.now() })
  rememberRemoteDirListCache(REMOTE_DIR_DISK_CACHE_NAMESPACE, key, { entries })
  while (remoteDirCache.size > REMOTE_DIR_CACHE_MAX) {
    const oldest = remoteDirCache.keys().next().value
    if (!oldest) break
    remoteDirCache.delete(oldest)
  }
}

function cachedRemoteDir(profileId: string, path: string): Entry[] | undefined {
  const key = remoteDirCacheKey(profileId, path)
  const cached = remoteDirCache.get(key)
  if (!cached) return undefined
  if (Date.now() - cached.ts > REMOTE_DIR_CACHE_TTL_MS) {
    remoteDirCache.delete(key)
    return undefined
  }
  return cloneEntries(cached.entries)
}

function cachePathMatches(path: string, base: string): boolean {
  return path === base || path.startsWith(base.endsWith('/') ? base : base + '/')
}

function invalidateRemoteDirCache(profileId?: string, path?: string): void {
  const normalized = path ? normalizeRemoteDirPath(path) : undefined
  for (const key of [...remoteDirCache.keys()]) {
    const [keyProfileId, keyPath] = key.split('\0')
    if (profileId && keyProfileId !== profileId) continue
    if (normalized && !cachePathMatches(keyPath, normalized)) continue
    remoteDirCache.delete(key)
  }
  for (const key of [...remoteDirInflight.keys()]) {
    const [keyProfileId, keyPath] = key.split('\0')
    if (profileId && keyProfileId !== profileId) continue
    if (normalized && !cachePathMatches(keyPath, normalized)) continue
    remoteDirInflight.delete(key)
  }
  invalidateRemoteDirListCache(REMOTE_DIR_DISK_CACHE_NAMESPACE, (key) => {
    const [keyProfileId, keyPath] = key.split('\0')
    if (profileId && keyProfileId !== profileId) return false
    return !normalized || cachePathMatches(keyPath, normalized)
  })
}

function cacheFilePathMatches(path: string, base: string): boolean {
  return path === base || path.startsWith(base.endsWith('/') ? base : base + '/')
}

function remoteFileCachePathFromKey(key: string): string {
  const first = key.indexOf('\0')
  const pathWithSignature = first >= 0 ? key.slice(first + 1) : key
  const second = pathWithSignature.indexOf('\0')
  return second >= 0 ? pathWithSignature.slice(0, second) : pathWithSignature
}

function invalidateRemoteFileContentCache(profileId: string, path: string): void {
  const normalized = path.normalize('NFC')
  invalidateRemoteFileCache(REMOTE_FILE_CACHE_NAMESPACE, (key) => {
    const tab = key.indexOf('\0')
    const keyProfileId = tab >= 0 ? key.slice(0, tab) : key
    const keyPath = remoteFileCachePathFromKey(key)
    return keyProfileId === profileId && cacheFilePathMatches(keyPath, normalized)
  })
}

function remoteFileStatSignature(st: { size?: number; mtime?: number }): string {
  return `${st.size ?? 0}:${st.mtime ?? 0}`
}

function sftpRequest<T>(
  sftp: SFTPWrapper,
  request: (done: (error?: Error | null, value?: T) => void) => void,
  timeoutMs = SSH_READ_TIMEOUT_MS
): Promise<T> {
  return new Promise((resolve, reject) => {
    // ssh2 drops requests made after EOF; those callbacks will never be invoked.
    if ((sftp as SFTPWrapper & { readable?: boolean }).readable === false) {
      reject(new Error('원격 파일 연결이 종료되었습니다.'))
      return
    }
    const disconnected = (): void => done(new Error('원격 파일 연결이 종료되었습니다.'))
    const timer = setTimeout(() => done(new Error('원격 파일 작업 시간이 초과되었습니다.')), timeoutMs)
    const done = (error?: Error | null, value?: T): void => {
      clearTimeout(timer)
      sftp.removeListener('end', disconnected)
      sftp.removeListener('close', disconnected)
      if (error) reject(error)
      else resolve(value as T)
    }
    sftp.once('end', disconnected)
    sftp.once('close', disconnected)
    try { request(done) } catch (error) { done(error instanceof Error ? error : new Error(String(error))) }
  })
}

function sftpStat(
  sftp: SFTPWrapper,
  path: string
): Promise<Stats> {
  return sftpRequest(sftp, (done) => sftp.stat(path, done))
}

export function clearRemoteDirCache(): void {
  remoteDirCache.clear()
  remoteDirInflight.clear()
  invalidateRemoteDirListCache(REMOTE_DIR_DISK_CACHE_NAMESPACE, () => true)
  invalidateRemoteFileCache(REMOTE_FILE_CACHE_NAMESPACE, () => true)
}

function sameFsName(a: string, b: string): boolean {
  return a === b || a.normalize('NFC') === b.normalize('NFC') || a.normalize('NFD') === b.normalize('NFD')
}

function sftpLstat(sftp: SFTPWrapper, path: string): Promise<unknown> {
  return sftpRequest(sftp, (done) => sftp.lstat(path, done))
}

export class RemotePathNotFound extends Error {}

async function resolveRemotePath(sftp: SFTPWrapper, requestedPath: string): Promise<string> {
  let missing = false
  try {
    await sftpLstat(sftp, requestedPath)
    return requestedPath
  } catch (error) {
    // SSH_FX_NO_SUCH_FILE alone is inconclusive on filesystems with different Unicode normalization.
    missing = (error as { code?: number })?.code === 2
  }
  const absolute = requestedPath.startsWith('/')
  const parts = requestedPath.split('/').filter(Boolean)
  let current = absolute ? '/' : '.'
  for (const part of parts) {
    const list = await sftpRequest<{ filename: string }[]>(sftp, (done) => sftp.readdir(current, done))
    const hit = list.find((e) => sameFsName(e.filename, part))
    if (!hit) {
      const message = '원격 경로를 찾을 수 없습니다: ' + requestedPath
      if (missing) throw new RemotePathNotFound(message)
      throw new Error(message)
    }
    current = current === '/' ? '/' + hit.filename : posix.join(current, hit.filename)
  }
  return current
}

async function readRemoteDir(profileId: string, path: string, prefetch = true, followSymlinks = true): Promise<Entry[]> {
  const sftp = await getSftp(profileId)
  const cloudPath = oneDriveCloudPath(path)
  let actualPath = path
  if (!followSymlinks) {
    actualPath = await resolveRemotePath(sftp, path)
    const canonical = await new Promise<string>((resolve, reject) => sftp.realpath(actualPath, (error, resolved) => error ? reject(error) : resolve(resolved)))
    if (canonical.normalize('NFC') !== actualPath.normalize('NFC')) throw new Error('연결 폴더의 실제 경로가 달라 파일 후보 조회를 생략했습니다.')
  }
  let out: Entry[] = []
  const excludedLinks = new Set<string>()
  let localListed = false
  try {
    actualPath = await resolveRemotePath(sftp, path)
    const list = await new Promise<{ filename: string; attrs: { mode: number; mtime?: number; size?: number } }[]>(
      (resolve, reject) =>
        sftp.readdir(actualPath, (err, l) => (err ? reject(err) : resolve(l as never)))
    )
    localListed = true
    for (const e of list) {
      if (e.filename.startsWith('.') && e.filename !== '.hearings') continue
      const remotePath = posix.join(actualPath, e.filename)
      let isDir = (e.attrs.mode & S_IFMT) === S_IFDIR
      if ((e.attrs.mode & S_IFMT) === S_IFLNK) {
        if (!followSymlinks) { excludedLinks.add(e.filename); continue }
        isDir = await statIsDir(sftp, remotePath)
      }
      out.push({
        name: e.filename,
        path: makeRemote(profileId, remotePath),
        isDir,
        size: e.attrs.size,
        mtimeMs: e.attrs.mtime ? e.attrs.mtime * 1000 : undefined
      })
    }
  } catch (e) {
    if (!cloudPath) throw e
  }
  if (cloudPath && hasRecentRemoteLocalMutation(actualPath)) {
    out = sortEntryArray(out)
  } else if (cloudPath) {
    try {
      out = mergeEntries(
        out,
        await listRemoteOneDriveEntries(
          profileId,
          cloudPath,
          actualPath,
          out.length > 0 ? RCLONE_LIST_MERGE_TIMEOUT_MS : RCLONE_LIST_TIMEOUT_MS
        )
      )
    } catch (e) {
      if (!localListed && out.length === 0) throw e
      out = sortEntryArray(out)
    }
  } else {
    out = sortEntryArray(out)
  }
  out = out.filter((entry) => !excludedLinks.has(entry.name))
  if (prefetch) prefetchRemoteOneDriveFiles(profileId, out.filter((e) => !e.isDir).map((e) => e.path))
  return out
}

// 디렉터리 목록. 심볼릭 링크는 stat으로 디렉터리 여부 확인.
export async function rfsList(uri: string, opts: RfsListOptions = {}): Promise<Entry[]> {
  const { profileId, path } = parseRemote(uri)
  if (opts.followSymlinks === false) return readRemoteDir(profileId, path, opts.prefetch !== false, false)
  const key = remoteDirCacheKey(profileId, path)
  if (!opts.refresh) {
    const cached = cachedRemoteDir(profileId, path)
    if (cached) return cached
    const inflight = remoteDirInflight.get(key)
    if (inflight) return cloneEntries(await inflight)
    const diskCached = await readRemoteDirListCache<Entry>(REMOTE_DIR_DISK_CACHE_NAMESPACE, key)
    if (diskCached) {
      rememberRemoteDir(profileId, path, diskCached.entries)
      return cloneEntries(diskCached.entries)
    }
  }
  const request = readRemoteDir(profileId, path, opts.prefetch !== false).then((entries) => {
    rememberRemoteDir(profileId, path, entries)
    return entries
  })
  remoteDirInflight.set(key, request)
  try {
    return cloneEntries(await request)
  } finally {
    if (remoteDirInflight.get(key) === request) remoteDirInflight.delete(key)
  }
}

function statIsDir(sftp: SFTPWrapper, path: string): Promise<boolean> {
  return new Promise((resolve) =>
    sftp.stat(path, (err, st) => resolve(!err && st.isDirectory()))
  )
}

/** Stream a single immutable review candidate; never buffer media in the document cache. */
export async function rfsDownloadToFile(
  uri: string,
  destination: string,
  options: { signal: AbortSignal; onProgress?: (progress: RfsReadProgress) => void; maxBytes?: number }
): Promise<{ size: number; mtimeMs: number; sha256: string }> {
  const { profileId, path } = parseRemote(uri)
  options.signal.throwIfAborted()
  const sftp = await getSftp(profileId)
  const cloudPath = oneDriveCloudPath(path)
  if (cloudPath) await materializeRemoteOneDriveFile(profileId, cloudPath, path)
  options.signal.throwIfAborted()
  const actualPath = await resolveRemotePath(sftp, path)
  const before = await sftpStat(sftp, actualPath)
  if (!before.isFile() || before.size <= 0) throw new Error('재생할 수 있는 일반 미디어 파일이 아닙니다.')
  if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || before.size > options.maxBytes)) throw new Error('미디어가 요청한 전송 크기를 초과했습니다.')
  options.signal.throwIfAborted()
  const output = await open(destination, 'wx', 0o600)
  const input = sftp.createReadStream(actualPath)
  const hash = createHash('sha256')
  let downloadedBytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const disconnected = (): void => { input.destroy(new Error('미디어 전송 중 SSH 연결이 종료되었습니다.')) }
  const arm = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => input.destroy(new Error('미디어 전송 시간이 초과되었습니다.')), SSH_READ_TIMEOUT_MS)
  }
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      downloadedBytes += chunk.length
      if (downloadedBytes > before.size) { done(new Error('전송 중 원격 미디어가 변경되었습니다.')); return }
      hash.update(chunk)
      options.onProgress?.({ totalBytes: before.size, downloadedBytes })
      arm()
      done(null, chunk)
    }
  })
  sftp.once('end', disconnected)
  sftp.once('close', disconnected)
  arm()
  try {
    options.onProgress?.({ totalBytes: before.size, downloadedBytes: 0 })
    await pipeline(input, meter, output.createWriteStream(), { signal: options.signal })
    options.signal.throwIfAborted()
    const after = await sftpStat(sftp, actualPath)
    // ponytail: SFTP size/second-resolution mtime cannot detect a concurrent same-signature overwrite; use server revisions for that guarantee.
    if (downloadedBytes !== before.size || before.size !== after.size || before.mtime !== after.mtime || before.mode !== after.mode) {
      throw new Error('전송 중 원격 미디어가 변경되었습니다. 렌더링 완료 후 다시 여세요.')
    }
    return { size: before.size, mtimeMs: before.mtime * 1000, sha256: hash.digest('hex') }
  } catch (error) {
    await rm(destination, { force: true }).catch(() => {})
    throw error
  } finally {
    await output.close().catch(() => {})
    if (timer) clearTimeout(timer)
    sftp.removeListener('end', disconnected)
    sftp.removeListener('close', disconnected)
  }
}

export async function rfsReadBytes(
  uri: string,
  onProgress?: (progress: RfsReadProgress) => void,
  options: { fresh?: boolean } = {}
): Promise<Buffer> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  let actualPath: string
  try {
    actualPath = await resolveRemotePath(sftp, path)
  } catch (e) {
    const cloudPath = oneDriveCloudPath(path)
    if (!cloudPath) throw e
    await materializeRemoteOneDriveFile(profileId, cloudPath, path)
    actualPath = await resolveRemotePath(sftp, path)
  }
  const st = await sftpStat(sftp, actualPath)
  const cacheKey = remoteFileCacheKey(profileId, actualPath, remoteFileStatSignature(st))
  const cached = options.fresh ? undefined : await readRemoteFileCache(REMOTE_FILE_CACHE_NAMESPACE, cacheKey)
  if (cached) return cached
  const progress = (downloadedBytes: number): void =>
    onProgress?.({ totalBytes: st.size, downloadedBytes })
  progress(0)
  const remember = (data: Buffer): Buffer => {
    rememberRemoteFileCache(REMOTE_FILE_CACHE_NAMESPACE, cacheKey, data)
    progress(data.byteLength)
    return data
  }
  if (isLikelyOneDrivePath(actualPath)) {
    const cloudPath = oneDriveCloudPath(actualPath)
    try {
      return remember(await readBytesViaSsh(profileId, actualPath, SSH_QUICK_READ_TIMEOUT_MS, progress))
    } catch (sshErr) {
      if (cloudPath) {
        try {
          await materializeRemoteOneDriveFile(profileId, cloudPath, actualPath)
          return remember(await readBytesViaSsh(profileId, actualPath, SSH_READ_TIMEOUT_MS, progress))
        } catch (materializeErr) {
          try {
            return remember(await readBytesViaRclone(profileId, cloudPath, progress))
          } catch (rcloneErr) {
            if (!isCloudTimeout(sshErr)) throw new Error(readFailureMessage(sshErr, rcloneErr))
            await hydrateRemoteFile(profileId, actualPath)
            try {
              return remember(await readBytesViaSsh(profileId, actualPath, SSH_READ_TIMEOUT_MS, progress))
            } catch (retryErr) {
              throw new Error(
                [
                  readFailureMessage(sshErr, retryErr),
                  `rclone 직접 읽기 실패(${rcloneErr instanceof Error ? rcloneErr.message : String(rcloneErr)})`,
                  `원격 파일 물리화 실패(${materializeErr instanceof Error ? materializeErr.message : String(materializeErr)})`
                ].join('\n')
              )
            }
          }
        }
      }
      if (!isCloudTimeout(sshErr)) throw sshErr
      await hydrateRemoteFile(profileId, actualPath)
      return remember(await readBytesViaSsh(profileId, actualPath, SSH_READ_TIMEOUT_MS, progress))
    }
  }
  try {
    return remember(await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let downloadedBytes = 0
      const stream = sftp.createReadStream(actualPath)
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        stream.destroy()
        reject(err)
      }
      const arm = (): void => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => fail(new Error('SFTP read timed out')), 15_000)
      }
      arm()
      stream.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        chunks.push(buf)
        downloadedBytes += buf.byteLength
        progress(downloadedBytes)
        arm()
      })
      stream.on('error', (err: unknown) => fail(err instanceof Error ? err : new Error(String(err))))
      stream.on('end', () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(Buffer.concat(chunks))
      })
    }))
  } catch (e) {
    const sftpErr = e
    try {
      return remember(await readBytesViaSsh(profileId, actualPath, SSH_READ_TIMEOUT_MS, progress))
    } catch (sshErr) {
      if (isCloudTimeout(sshErr)) {
        await hydrateRemoteFile(profileId, actualPath)
        try {
          return remember(await readBytesViaSsh(profileId, actualPath, SSH_READ_TIMEOUT_MS, progress))
        } catch (retryErr) {
          throw new Error(cloudFileMessage(actualPath, sftpErr, retryErr))
        }
      }
      throw new Error(readFailureMessage(sftpErr, sshErr))
    }
  }
}

function isCloudTimeout(e: unknown): boolean {
  return /Operation timed out|timed out/i.test(e instanceof Error ? e.message : String(e))
}

function readFailureMessage(sftpErr: unknown, sshErr: unknown): string {
  const sftpMsg = sftpErr instanceof Error ? sftpErr.message : String(sftpErr)
  const sshMsg = sshErr instanceof Error ? sshErr.message : String(sshErr)
  return `SFTP 읽기 실패(${sftpMsg}); SSH fallback 실패: ${sshMsg}`
}

function cloudFileMessage(path: string, sftpErr: unknown, retryErr: unknown): string {
  return [
    readFailureMessage(sftpErr, retryErr),
    `원격 파일 자동 다운로드가 시간 내 완료되지 않았습니다: ${path}`,
    '원격 Mac의 OneDrive 로그인/네트워크 상태를 확인한 뒤 다시 여세요.'
  ].join('\n')
}

async function readBytesViaSsh(
  profileId: string,
  path: string,
  timeoutMs = SSH_READ_TIMEOUT_MS,
  onBytes?: (downloadedBytes: number) => void
): Promise<Buffer> {
  let downloadedBytes = 0
  const result = await execRemoteCommand(profileId, `cat -- ${shq(path)}`, {
    timeoutMs,
    timeoutMessage: 'Operation timed out',
    onStdout: (chunk) => {
      downloadedBytes += chunk.byteLength
      onBytes?.(downloadedBytes)
    }
  })
  if (result.code === 0) return result.stdout
  throw remoteExitError(result, `ssh 종료 코드 ${result.code}`)
}

async function readBytesViaRclone(
  profileId: string,
  cloudPath: string,
  onBytes?: (downloadedBytes: number) => void
): Promise<Buffer> {
  const script = `${remoteRcloneBootstrap()}\nlt_rclone cat ${shq(cloudPath)} --retries=1 --low-level-retries=1`
  let downloadedBytes = 0
  const result = await execRemoteCommand(profileId, script, {
    timeoutMs: RCLONE_READ_TIMEOUT_MS,
    timeoutMessage: 'rclone read timed out',
    onStdout: (chunk) => {
      downloadedBytes += chunk.byteLength
      onBytes?.(downloadedBytes)
    }
  })
  if (result.code === 0) return result.stdout
  throw remoteExitError(result, `rclone 종료 코드 ${result.code}`)
}

async function materializeRemoteOneDriveFile(
  profileId: string,
  cloudPath: string,
  targetPath: string
): Promise<void> {
  const tmpPath = `${remoteMaterializeTmpPath(profileId, cloudPath)}.part.$$`
  const script = [
    remoteRcloneBootstrap(),
    `cloud=${shq(cloudPath)}`,
    `target=${shq(targetPath)}`,
    `tmp=${shq(tmpPath)}`,
    'cleanup_tmp() { rm -f "$tmp"; }',
    'trap "lt_rclone_cleanup; cleanup_tmp" HUP INT TERM EXIT',
    'target_state=$(ls -lO "$target" 2>/dev/null || true)',
    'if [ -n "$target_state" ] && ! printf "%s\\n" "$target_state" | grep -q "dataless"; then exit 0; fi',
    'mkdir -p "$(dirname "$target")"',
    'mode=$(stat -f "%Lp" "$target" 2>/dev/null || echo 600)',
    'gid=$(stat -f "%g" "$target" 2>/dev/null || stat -f "%g" "$(dirname "$target")" 2>/dev/null || true)',
    'mkdir -p "$(dirname "$tmp")"',
    'rm -f "$tmp"',
    'lt_rclone copyto "$cloud" "$tmp" --ignore-times --retries=1 --low-level-retries=1',
    'chmod "$mode" "$tmp" >/dev/null 2>&1 || true',
    'if [ -n "$gid" ]; then chgrp "$gid" "$tmp" >/dev/null 2>&1 || true; fi',
    'target_state=$(ls -lO "$target" 2>/dev/null || true)',
    'if [ -n "$target_state" ] && ! printf "%s\\n" "$target_state" | grep -q "dataless"; then rm -f "$tmp"; exit 0; fi',
    'mv -f "$tmp" "$target"',
    'mv_status=$?',
    'if [ "$mv_status" -eq 0 ]; then trap - HUP INT TERM EXIT; fi',
    'exit "$mv_status"'
  ].join('\n')

  const result = await execRemoteCommand(profileId, script, {
    timeoutMs: RCLONE_READ_TIMEOUT_MS,
    timeoutMessage: 'rclone materialize timed out'
  })
  if (result.code !== 0) throw remoteExitError(result, `rclone 종료 코드 ${result.code}`)
}

function prefetchRemoteOneDriveFiles(profileId: string, uris: string[]): void {
  const now = Date.now()
  const jobs = uris
    .map((uri) => {
      const { path } = parseRemote(uri)
      const cloudPath = oneDriveCloudPath(path)
      if (!cloudPath) return null
      const key = `${profileId}\0${cloudPath}`
      const doneAt = remotePrefetchedAt.get(key) ?? 0
      if (remotePrefetching.has(key) || now - doneAt < REMOTE_PREFETCH_COOLDOWN_MS) return null
      return { key, profileId, cloudPath, targetPath: path }
    })
    .filter((p): p is RemotePrefetchJob => !!p)
  if (jobs.length === 0) return

  for (const job of jobs) {
    remotePrefetching.add(job.key)
    remotePrefetchQueue.push(job)
  }
  drainRemotePrefetchQueue()
}

function drainRemotePrefetchQueue(): void {
  while (remotePrefetchActive < REMOTE_PREFETCH_CONCURRENCY && remotePrefetchQueue.length > 0) {
    const job = remotePrefetchQueue.shift()
    if (!job) return
    remotePrefetchActive += 1
    void runRemotePrefetchJob(job).finally(() => {
      remotePrefetchActive -= 1
      drainRemotePrefetchQueue()
    })
  }
}

async function runRemotePrefetchJob(job: RemotePrefetchJob): Promise<void> {
  try {
    await materializeRemoteOneDriveFile(job.profileId, job.cloudPath, job.targetPath)
  } catch {
    /* Background prefetch is opportunistic; foreground open still reports errors. */
  } finally {
    remotePrefetching.delete(job.key)
    remotePrefetchedAt.set(job.key, Date.now())
  }
}

async function hydrateRemoteFile(profileId: string, path: string): Promise<void> {
  const script = `
p=${shq(path)}
err="/tmp/legal-terminal-download-$$.err"
cleanup() {
  if [ -n "\${dlpid:-}" ] && kill -0 "$dlpid" >/dev/null 2>&1; then
    kill "$dlpid" >/dev/null 2>&1 || true
    wait "$dlpid" >/dev/null 2>&1 || true
  fi
  rm -f "$err"
}
trap cleanup HUP INT TERM EXIT

try_read() {
  rm -f "$err"
  python3 - "$p" > /dev/null 2>"$err" <<'PY' &
import sys
p = sys.argv[1]
with open(p, 'rb') as f:
    f.read(4096)
PY
  rpid=$!
  i=0
  while [ "$i" -lt 8 ]; do
    if ! kill -0 "$rpid" >/dev/null 2>&1; then
      wait "$rpid"
      return $?
    fi
    sleep 1
    i=$((i + 1))
  done
  kill "$rpid" >/dev/null 2>&1 || true
  wait "$rpid" >/dev/null 2>&1 || true
  echo "OneDrive placeholder read timed out" > "$err"
  return 124
}

is_dataless() {
  ls -lO "$p" 2>/dev/null | grep -q "dataless"
}

start_downloader() {
  if [ -n "\${dlpid:-}" ] && kill -0 "$dlpid" >/dev/null 2>&1; then
    return 0
  fi
  rm -f "$err"
  /bin/cat "$p" >/dev/null 2>"$err" &
  dlpid=$!
}

if ! is_dataless && try_read; then exit 0; fi

onedrive="/Applications/OneDrive.app/Contents/MacOS/OneDrive"
if [ -x "$onedrive" ]; then
  open -ga OneDrive >/dev/null 2>&1 || true
  "$onedrive" /pin "$p" >/dev/null 2>&1 || true
fi

start_downloader
deadline=$(( $(date +%s) + 590 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if ! is_dataless; then
    if [ -n "\${dlpid:-}" ]; then wait "$dlpid" >/dev/null 2>&1 || true; fi
    exit 0
  fi
  if [ -n "\${dlpid:-}" ] && ! kill -0 "$dlpid" >/dev/null 2>&1; then
    wait "$dlpid" >/dev/null 2>&1
    if ! is_dataless && try_read; then exit 0; fi
    if [ -x "$onedrive" ]; then "$onedrive" /pin "$p" >/dev/null 2>&1 || true; fi
    start_downloader
  fi
  sleep 2
done

if [ -n "\${dlpid:-}" ]; then kill "$dlpid" >/dev/null 2>&1 || true; fi
cat "$err" >&2 2>/dev/null || true
if [ -x "$onedrive" ]; then "$onedrive" /getpin "$p" >&2 || true; fi
ls -lO@ "$p" >&2 2>/dev/null || true
exit 1
`.trim()
  const result = await execRemoteCommand(profileId, script, {
    timeoutMs: REMOTE_CLOUD_HYDRATE_TIMEOUT_MS,
    timeoutMessage: '원격 OneDrive 다운로드 대기 시간이 초과되었습니다.'
  })
  if (result.code !== 0) throw remoteExitError(result, `ssh 종료 코드 ${result.code}`)
}

interface RemoteFileSignature {
  size: number
  mtimeMs?: number
}

export class RemoteFileConflict extends Error {
  readonly stat?: RemoteFileSignature

  constructor(current?: Stats) {
    super('파일이 외부에서 변경되어 저장을 중단했습니다.')
    this.stat = current && { size: current.size, mtimeMs: current.mtime * 1000 }
  }
}

// Share discovery between boards for one authenticated SSH connection.
/** Specialists in the server's ~/.claude/agents, and those of the Claude Code plugins enabled there. */
interface RemoteBoardAgents { user: string[]; plugins: { name: string; path: string; agents: string[] }[] }
const boardAgentCache = new WeakMap<Client, {until: number; sources: Promise<RemoteBoardAgents>}>()

export async function rfsBoardAgentSources(workspace: string): Promise<string[]> {
  return (await remoteBoardAgents(workspace)).user
}

/** Plugins enabled in the server's Claude Code, with their server paths and specialist files. */
export async function rfsBoardPluginAgents(workspace: string): Promise<RemoteBoardAgents['plugins']> {
  return (await remoteBoardAgents(workspace)).plugins
}

async function remoteBoardAgents(workspace: string): Promise<RemoteBoardAgents> {
  const {profileId} = parseRemote(workspace)
  const connection = await getConnection(profileId)
  const profile = projectSsh(await getProfile(profileId))
  await verifyProjectConnection(profileId, profile, connection)
  const cached = boardAgentCache.get(connection.client)
  if (cached && cached.until > Date.now()) return cached.sources
  const sources = loadRemoteBoardAgents(profileId, connection.sftp)
  boardAgentCache.set(connection.client, {until: Date.now() + 120_000, sources})
  try {
    const result = await sources
    await verifyProjectConnection(profileId, profile, connection)
    return result
  } catch (error) {
    if (boardAgentCache.get(connection.client)?.sources === sources) boardAgentCache.delete(connection.client)
    throw error
  }
}

/** The server's Claude Code config folder (CLAUDE_CONFIG_DIR or ~/.claude), not yet resolved. */
async function remoteClaudeConfig(profileId: string, sftp: SFTPWrapper, request: SftpCall): Promise<string> {
  // SFTP-only accounts expose their home through realpath(".") even when exec is unavailable.
  const { boardRemoteShell } = await import('./agent/boardRemoteShell')
  const lookup = boardRemoteShell('printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"')
  const override = await execRemoteCommand(profileId, lookup, {
    timeoutMs: 3000, maxOutputBytes: 4096, timeoutMessage: '원격 Claude 설정 위치 조회 시간 초과'
  }).then(result => result.code === 0 ? result.stdout.toString('utf8') : '', () => '')
  const config = override || posix.join(await request<string>(done => sftp.realpath('.', done)), '.claude')
  if (!posix.isAbsolute(config) || /[\x00-\x1f]/u.test(config)) throw new Error('원격 Claude 설정 경로를 확인해 주세요.')
  return config
}

/** The server folder that holds the lawyer's own specialist files, as a remote URI. */
export async function rfsBoardAgentDirectory(workspace: string): Promise<string> {
  const {profileId} = parseRemote(workspace)
  const sftp = await getSftp(profileId)
  return makeRemote(profileId, posix.join(await remoteClaudeConfig(profileId, sftp, op => sftpRequest(sftp, op, 15_000)), 'agents'))
}

/** Drops the cached specialist list so a file the app just wrote is read again. */
export async function rfsForgetBoardAgents(workspace: string): Promise<void> {
  const {profileId} = parseRemote(workspace)
  boardAgentCache.delete((await getConnection(profileId)).client)
}

export interface RemoteBoardSkillEntry {
  name: string
  text: string
  source: 'user' | 'plugin'
  pluginName?: string
}

const boardSkillCache = new WeakMap<Client, { until: number; skills: Promise<RemoteBoardSkillEntry[]> }>()

/** Lists user skills (~/.claude/skills/<name>/SKILL.md) and enabled plugin skills on the SSH server with a fast 10s deadline. */
export async function rfsBoardSkills(workspace: string): Promise<RemoteBoardSkillEntry[]> {
  const { profileId } = parseRemote(workspace)
  const connection = await getConnection(profileId)
  const cached = boardSkillCache.get(connection.client)
  if (cached && cached.until > Date.now()) return cached.skills
  const promise = (async (): Promise<RemoteBoardSkillEntry[]> => {
    const deadline = Date.now() + 10_000
    const request = <T>(op: (done: (err?: Error | null, value?: T) => void) => void): Promise<T> => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return Promise.reject(new Error('원격 스킬 목록 조회 시간이 초과되었습니다.'))
      return sftpRequest(connection.sftp, op, remaining)
    }
    const sftp = connection.sftp
    const config = await remoteClaudeConfig(profileId, sftp, request)
    const canonicalConfig = await request<string>(done => sftp.realpath(config, done)).catch(() => null)
    if (!canonicalConfig) return []
    const readTextFile = async (filePath: string): Promise<string | null> => {
      const st = await request<Stats>(done => sftp.lstat(filePath, done)).catch(() => null)
      if (!st?.isFile() || st.size > 256 * 1024) return null
      return (await request<Buffer>(done => sftp.readFile(filePath, done))).toString('utf8')
    }
    const scanSkillsDir = async (dir: string, source: 'user' | 'plugin', pluginName?: string): Promise<RemoteBoardSkillEntry[]> => {
      const st = await request<Stats>(done => sftp.lstat(dir, done)).catch(() => null)
      if (!st?.isDirectory()) return []
      const entries = await request<FileEntryWithStats[]>(done => sftp.readdir(dir, done)).catch(() => [])
      const out: RemoteBoardSkillEntry[] = []
      for (const entry of entries.slice(0, 64)) {
        if (!entry.filename || entry.filename.startsWith('.') || entry.filename === 'synced') continue
        const text = await readTextFile(posix.join(dir, entry.filename, 'SKILL.md')).catch(() => null)
        if (text) out.push({ name: entry.filename, text, source, ...(pluginName ? { pluginName } : {}) })
      }
      return out
    }
    const results = await scanSkillsDir(posix.join(canonicalConfig, 'skills'), 'user')
    // Also surface enabled plugins (e.g. korean-law) and any skills inside them.
    const readJson = async (p: string): Promise<Record<string, unknown>> => {
      const raw = await readTextFile(p).catch(() => null)
      if (!raw) return {}
      try { return JSON.parse(raw) } catch { return {} }
    }
    const installed = (await readJson(posix.join(canonicalConfig, 'plugins', 'installed_plugins.json'))).plugins
    const enabled = (await readJson(posix.join(canonicalConfig, 'settings.json'))).enabledPlugins as Record<string, unknown> | undefined
    for (const [key, value] of Object.entries(installed && typeof installed === 'object' ? installed : {})) {
      const pluginName = key.split('@')[0]
      const entry = (Array.isArray(value) ? value : [value]).find(row => typeof row?.installPath === 'string')
      if (enabled?.[key] !== true || !entry || !posix.isAbsolute(entry.installPath)) continue
      const pluginSkills = await scanSkillsDir(posix.join(entry.installPath, 'skills'), 'plugin', pluginName)
      results.push(...pluginSkills)
      const manifest = await readJson(posix.join(entry.installPath, '.claude-plugin', 'plugin.json'))
      if (typeof manifest.description === 'string' && manifest.description.trim() && !results.some(r => r.name === pluginName)) {
        results.push({
          name: pluginName,
          text: `---\nname: ${pluginName}\ndescription: ${JSON.stringify(manifest.description.trim())}\n---\n`,
          source: 'plugin',
          pluginName
        })
      }
    }
    return results
  })()
  boardSkillCache.set(connection.client, { until: Date.now() + 60_000, skills: promise })
  try {
    return await promise
  } catch (err) {
    if (boardSkillCache.get(connection.client)?.skills === promise) boardSkillCache.delete(connection.client)
    throw err
  }
}

export async function rfsBoardSkillDirectory(workspace: string): Promise<string> {
  const { profileId } = parseRemote(workspace)
  const sftp = await getSftp(profileId)
  return makeRemote(profileId, posix.join(await remoteClaudeConfig(profileId, sftp, op => sftpRequest(sftp, op, 10_000)), 'skills'))
}

export async function rfsForgetBoardSkills(workspace: string): Promise<void> {
  const { profileId } = parseRemote(workspace)
  boardSkillCache.delete((await getConnection(profileId)).client)
}

async function loadRemoteBoardAgents(profileId: string, sftp: SFTPWrapper): Promise<RemoteBoardAgents> {
  const deadline = Date.now() + 15_000
  const request = <T>(op: (done: (err?: Error | null, value?: T) => void) => void): Promise<T> => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Promise.reject(new Error('원격 에이전트 목록 조회 시간이 초과되었습니다.'))
    return sftpRequest(sftp, op, remaining)
  }
  const config = await remoteClaudeConfig(profileId, sftp, request)
  const canonicalConfig = await request<string>(done => sftp.realpath(config, done)).catch(error => {
    if (error.code === 2) return null
    throw error
  })
  if (!canonicalConfig) return { user: [], plugins: [] }
  const user = await readRemoteAgentDirectory(sftp, request, posix.join(canonicalConfig, 'agents'))
  // Plugins live under the config folder; anything installed elsewhere is not followed.
  const json = async (path: string): Promise<Record<string, unknown>> => {
    const stat = await request<Stats>(done => sftp.lstat(path, done)).catch(error => { if (error.code === 2) return null; throw error })
    if (!stat?.isFile() || stat.size > 1024 * 1024) return {}
    try { return JSON.parse((await request<Buffer>(done => sftp.readFile(path, done))).toString('utf8')) } catch { return {} }
  }
  const installed = (await json(posix.join(canonicalConfig, 'plugins', 'installed_plugins.json'))).plugins
  const enabled = (await json(posix.join(canonicalConfig, 'settings.json'))).enabledPlugins as Record<string, unknown> | undefined
  const plugins: RemoteBoardAgents['plugins'] = []
  for (const [key, value] of Object.entries(installed && typeof installed === 'object' ? installed : {})) {
    const name = key.split('@')[0]
    const entry = (Array.isArray(value) ? value : [value]).find(row => typeof row?.installPath === 'string')
    if (enabled?.[key] !== true || !/^[\w.-]{1,100}$/.test(name) || !entry || !posix.isAbsolute(entry.installPath)) continue
    const path = await request<string>(done => sftp.realpath(entry.installPath, done)).catch(() => '')
    if (!path.startsWith(posix.join(canonicalConfig, 'plugins') + '/') || /[\x00-\x1f]/u.test(path)) continue
    plugins.push({ name, path, agents: await readRemoteAgentDirectory(sftp, request, posix.join(path, 'agents')).catch(() => []) })
  }
  return { user, plugins }
}

type SftpCall = <T>(op: (done: (err?: Error | null, value?: T) => void) => void) => Promise<T>

async function readRemoteAgentDirectory(sftp: SFTPWrapper, request: SftpCall, directory: string): Promise<string[]> {
  const definitions: string[] = []
  const directoryStat = await request<Stats>(done => sftp.lstat(directory, done)).catch(error => {
    if (error.code === 2) return null
    throw error
  })
  if (!directoryStat) return []
  if (!directoryStat.isDirectory() || await request<string>(done => sftp.realpath(directory, done)) !== directory) {
    throw new Error('원격 에이전트 폴더의 실제 경로를 확인해 주세요.')
  }
  const readSource = async ({filename, attrs}: FileEntryWithStats): Promise<string | undefined> => {
    const path = posix.join(directory, filename)
    if (await request<string>(done => sftp.realpath(path, done)) !== path) return
    const file = await request<Buffer>(done => sftp.open(path, 'r', done))
    try {
      const current = await request<Stats>(done => sftp.fstat(file, done))
      if (!current.isFile() || current.size !== attrs.size) return
      const data = Buffer.alloc(current.size)
      const bytes = await request<number>(done => sftp.read(file, data, 0, data.length, 0, done))
      if (bytes === data.length) return data.toString('utf8')
    } finally { await sftpRequest<void>(sftp, done => sftp.close(file, done), 2000) }
  }
  const handle = await request<Buffer>(done => sftp.opendir(directory, done))
  let seen = 0
  let totalBytes = 0
  try {
    for (;;) {
      const batch = await request<FileEntryWithStats[]>(done => sftp.readdir(handle, done)).catch(error => {
        if (error.code === 1) return null
        throw error
      })
      if (batch === null) break
      seen += batch.length
      if (seen > 2048) throw new Error('원격 에이전트 폴더의 파일이 너무 많습니다.')
      const files = batch.filter(({filename, attrs}) => filename.endsWith('.md') && attrs.isFile() &&
        filename === posix.basename(filename) && !filename.includes('\0') && attrs.size > 0 && attrs.size <= 256 * 1024)
      totalBytes += files.reduce((bytes, file) => bytes + file.attrs.size, 0)
      if (totalBytes > 2 * 1024 * 1024 || definitions.length + files.length > 256) throw new Error('원격 에이전트 정의 크기나 개수의 한도를 초과했습니다.')
      for (let i = 0; i < files.length; i += 4) {
        const sources = await Promise.all(files.slice(i, i + 4).map(readSource))
        for (const source of sources) if (source) definitions.push(source)
      }
    }
  } finally { await sftpRequest<void>(sftp, done => sftp.close(handle, done), 2000) }
  return definitions
}

/** Board bookkeeping uses exclusive creates and non-recursive removals on the existing SFTP channel. */
export async function rfsBoardControl(root: string) {
  const {profileId, path: directory} = parseRemote(root)
  const sftp = await getSftp(profileId)
  const path = (name: string) => {
    if (!name || name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('보드 제어 파일 경로를 확인해 주세요.')
    return posix.join(directory, name)
  }
  return {
    mkdir: (name: string) => sftpRequest<void>(sftp, done => sftp.mkdir(path(name), {mode:0o700}, done)),
    rmdir: (name: string) => sftpRequest<void>(sftp, done => sftp.rmdir(path(name), done)),
    unlink: (name: string) => sftpRequest<void>(sftp, done => sftp.unlink(path(name), done)),
    move: (from: string, to: string) => sftpRequest<void>(sftp, done => sftp.rename(path(from), path(to), done)),
    create: (name: string, data: string) => sftpRequest<void>(sftp, done => sftp.writeFile(path(name),data,{flag:'wx',mode:0o600}, done)),
    touch: (name: string) => sftpRequest<void>(sftp, done => sftp.writeFile(path(name),'1',{flag:'r+'},done)),
    names: (name: string) => sftpRequest<FileEntryWithStats[]>(sftp, done => sftp.readdir(path(name),done)).then(entries => entries.map(e => e.filename)),
  }
}

/** Keep header and page reads on the same read-only SFTP handle, bypassing whole-file caches. */
export async function rfsWithBoardDocument<T>(
  uri: string,
  readPage: (size: number, read: (buffer: Buffer, position: number) => Promise<number>) => Promise<T>
): Promise<T> {
  const {profileId, path} = parseRemote(uri)
  const sftp = await getSftp(profileId)
  const link = await sftpRequest<Stats>(sftp, done => sftp.lstat(path,done))
  if (!link.isFile()) throw new Error('일반 파일만 읽을 수 있습니다.')
  const handle = await sftpRequest<Buffer>(sftp, done => sftp.open(path,'r',done))
  try {
    const before = await sftpRequest<Stats>(sftp, done => sftp.fstat(handle,done))
    const canonical = await sftpRequest<string>(sftp, done => sftp.realpath(path,done))
    if (!before.isFile() || before.size !== link.size || before.mtime !== link.mtime || canonical !== path) throw new Error('문서 위치가 변경되었습니다. 다시 열어 주세요.')
    const result = await readPage(before.size,(buffer,position) => sftpRequest<number>(sftp, done =>
      sftp.read(handle,buffer,0,buffer.length,position,done)))
    const after = await sftpRequest<Stats>(sftp, done => sftp.fstat(handle,done))
    if (before.size !== after.size || before.mtime !== after.mtime) throw new Error('읽는 동안 문서가 변경되었습니다. 다시 열어 주세요.')
    return result
  } finally { await sftpRequest<void>(sftp, done => sftp.close(handle,done),2000) }
}

/** Uncached metadata for board files; missing is distinct from a disconnected server. */
export async function rfsBoardStat(uri: string): Promise<{size: number; directory: boolean; mtimeMs: number} | null> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  let stat: Stats
  try {
    stat = await sftpRequest<Stats>(sftp, (done) => sftp.lstat(path, done))
  } catch (error) {
    if ((error as {code?: number}).code === 2) return null
    throw error
  }
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('업무 보드에서는 일반 파일과 폴더만 사용할 수 있습니다.')
  return { size: stat.size, directory: stat.isDirectory(), mtimeMs: stat.mtime * 1000 }
}

/** Board transitions can have identical size and second-resolution mtimes. */
export async function rfsReadBoardText(uri: string): Promise<string> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  const data = await sftpRequest<Buffer>(sftp, (done) => sftp.readFile(path, done))
  return data.toString('utf8')
}

export async function rfsWriteText(
  uri: string,
  content: string,
  expected?: RemoteFileSignature | null,
  followSymlinks = true,
  beforeCommit?: () => Promise<void>
): Promise<RemoteFileSignature> {
  const { profileId, path: requestedPath } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  // Follow existing symlinks instead of replacing the link itself.
  const path = !followSymlinks || expected === null ? requestedPath : await sftpRequest<string>(sftp, (done) =>
    sftp.realpath(requestedPath, (err, resolved) => {
      if (err && (err as Error & { code?: number }).code !== 2) done(err)
      else done(undefined, err ? requestedPath : resolved)
    })
  )
  const readCurrent = (): Promise<Stats | undefined> => sftpStat(sftp, path).catch((err) => {
    if (err.code === 2) return undefined
    throw err
  })
  if (expected === null && await rfsBoardStat(uri)) throw new RemoteFileConflict()
  const original = await readCurrent()
  if (expected === null && original) throw new RemoteFileConflict(original)
  if (expected && (!original || original.size !== expected.size ||
    Math.abs(original.mtime * 1000 - (expected.mtimeMs ?? 0)) >= 1)) {
    throw new RemoteFileConflict(original)
  }
  if (original && !original.isFile()) throw new Error('일반 파일만 저장할 수 있습니다.')
  const temporary = posix.join(posix.dirname(path), `.legal-terminal-${randomUUID()}.tmp`)
  const data = Buffer.from(content, 'utf8')
  const handle = await sftpRequest<Buffer>(sftp, (done) => sftp.open(temporary, 'wx', 0o600, done))
  let uploaded: Stats
  try {
    try {
      await sftpRequest<void>(sftp, (done) =>
        sftp.write(handle, data, 0, data.length, 0, (err) => done(err))
      )
      if (original) {
        const created = await sftpRequest<Stats>(sftp, (done) => sftp.fstat(handle, done))
        if (created.uid !== original.uid || created.gid !== original.gid) {
          await sftpRequest<void>(sftp, (done) => sftp.fchown(handle, original.uid, original.gid, done))
        }
        await sftpRequest<void>(sftp, (done) => sftp.fchmod(handle, original.mode & 0o7777, done))
      }
    } finally {
      await sftpRequest<void>(sftp, (done) => sftp.close(handle, done), 2_000)
    }
    uploaded = await sftpStat(sftp, temporary)
    if (uploaded.size !== data.length) throw new Error('원격 임시 파일의 크기가 일치하지 않아 저장을 중단했습니다.')
    const current = await readCurrent()
    // ponytail: SFTP seconds/size cannot detect equal signatures or the final rename race; use server revisions/locks for that.
    if (original ? !current || current.size !== original.size || current.mtime !== original.mtime || current.mode !== original.mode || current.uid !== original.uid || current.gid !== original.gid : current) {
      throw new RemoteFileConflict(current)
    }
    await beforeCommit?.()
    await sftpRequest<void>(sftp, (done) => {
      if (original) sftp.ext_openssh_rename(temporary, path, done)
      else sftp.rename(temporary, path, done) // Standard SFTP rename refuses an existing destination.
    }).catch((error) => {
      throw new Error(`원격 파일 교체를 완료하지 못했습니다. 다른 이름으로 저장하세요. (${String(error)})`)
    })
  } finally {
    await sftpRequest<void>(sftp, (done) => sftp.unlink(temporary, done), 2_000).catch(() => {})
  }
  invalidateRemoteDirCache(profileId, posix.dirname(path))
  invalidateRemoteFileContentCache(profileId, path)
  if (path !== requestedPath) {
    invalidateRemoteDirCache(profileId, posix.dirname(requestedPath))
    invalidateRemoteFileContentCache(profileId, requestedPath)
  }
  rememberRemoteFileCache(
    REMOTE_FILE_CACHE_NAMESPACE,
    remoteFileCacheKey(profileId, path, remoteFileStatSignature(uploaded)),
    data
  )
  noteRemoteLocalMutation(posix.dirname(path))
  return { size: uploaded.size, mtimeMs: uploaded.mtime * 1000 }
}

// 바이너리 업로드: destDirUri 하위에 name으로 저장 → 저장된 URI 반환
export async function rfsWriteBytes(
  destDirUri: string,
  name: string,
  data: Buffer
): Promise<string> {
  const { profileId, path } = parseRemote(destDirUri)
  const sftp = await getSftp(profileId)
  const full = posix.join(path, name)
  await new Promise<void>((resolve, reject) =>
    sftp.writeFile(full, data, (err) => (err ? reject(err) : resolve()))
  )
  invalidateRemoteDirCache(profileId, path)
  invalidateRemoteFileContentCache(profileId, full)
  const st = await sftpStat(sftp, full).catch(() => undefined)
  if (st) {
    rememberRemoteFileCache(
      REMOTE_FILE_CACHE_NAMESPACE,
      remoteFileCacheKey(profileId, full, remoteFileStatSignature(st)),
      data
    )
  }
  noteRemoteLocalMutation(path)
  return makeRemote(profileId, full)
}

export async function rfsStat(
  uri: string
): Promise<{ size: number; isDir: boolean; mtimeMs?: number }> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  const actualPath = await resolveRemotePath(sftp, path)
  const st = await sftpStat(sftp, actualPath)
  return { size: st.size, isDir: st.isDirectory(), mtimeMs: st.mtime ? st.mtime * 1000 : undefined }
}

export async function rfsRealpath(uri: string): Promise<string> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  const actualPath = await resolveRemotePath(sftp, path)
  const resolved = await sftpRequest<string>(sftp, (done) => sftp.realpath(actualPath, done))
  return makeRemote(profileId, resolved)
}

export async function rfsMkdir(parentUri: string, name: string): Promise<void> {
  const { profileId, path } = parseRemote(parentUri)
  const sftp = await getSftp(profileId)
  const full = posix.join(path, name)
  await new Promise<void>((resolve, reject) =>
    sftp.mkdir(full, (err) => (err ? reject(err) : resolve()))
  )
  invalidateRemoteDirCache(profileId, path)
  noteRemoteLocalMutation(path)
  noteRemoteLocalMutation(full)
}

// 빈 파일 생성 (이름 충돌 시 " (n)") → 새 경로(URI) 반환
export async function rfsCreateFile(
  parentUri: string,
  name: string,
  content = ''
): Promise<string> {
  const { profileId, path } = parseRemote(parentUri)
  const sftp = await getSftp(profileId)
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  const base = ext ? name.slice(0, name.length - ext.length) : name
  let fname = name
  let i = 1
  // 충돌 회피
  while (await exists(sftp, posix.join(path, fname))) {
    fname = `${base} (${i})${ext}`
    i++
  }
  const full = posix.join(path, fname)
  await new Promise<void>((resolve, reject) =>
    sftp.writeFile(full, content, { encoding: 'utf8' }, (err) => (err ? reject(err) : resolve()))
  )
  invalidateRemoteDirCache(profileId, path)
  invalidateRemoteFileContentCache(profileId, full)
  const st = await sftpStat(sftp, full).catch(() => undefined)
  if (st) {
    rememberRemoteFileCache(
      REMOTE_FILE_CACHE_NAMESPACE,
      remoteFileCacheKey(profileId, full, remoteFileStatSignature(st)),
      Buffer.from(content)
    )
  }
  noteRemoteLocalMutation(path)
  return makeRemote(profileId, full)
}

function exists(sftp: SFTPWrapper, path: string): Promise<boolean> {
  return new Promise((resolve) => sftp.stat(path, (err) => resolve(!err)))
}

// 같은 원격 내 이동 (rename). destDirUri 하위로 옮긴다.
export async function rfsMove(
  srcUri: string,
  destDirUri: string
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const src = parseRemote(srcUri)
  const dest = parseRemote(destDirUri)
  if (src.profileId !== dest.profileId)
    return { ok: false, error: '다른 서버 간 이동은 지원하지 않습니다.' }
  const name = posix.basename(src.path)
  const target = posix.join(dest.path, name)
  if (target === src.path) return { ok: true, path: srcUri }
  const sftp = await getSftp(src.profileId)
  try {
    await new Promise<void>((resolve, reject) =>
      sftp.rename(src.path, target, (err) => (err ? reject(err) : resolve()))
    )
    invalidateRemoteDirCache(src.profileId, posix.dirname(src.path))
    invalidateRemoteDirCache(src.profileId, src.path)
    invalidateRemoteDirCache(src.profileId, dest.path)
    invalidateRemoteDirCache(src.profileId, target)
    invalidateRemoteFileContentCache(src.profileId, src.path)
    invalidateRemoteFileContentCache(src.profileId, target)
    noteRemoteLocalMutation(posix.dirname(src.path))
    noteRemoteLocalMutation(dest.path)
    noteRemoteLocalMutation(target)
    return { ok: true, path: makeRemote(src.profileId, target) }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

export async function rfsRename(
  srcUri: string,
  newName: string
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const src = parseRemote(srcUri)
  const name = newName.trim()
  if (!name) return { ok: false, error: '이름을 입력하세요.' }
  if (name.includes('/')) return { ok: false, error: '이름에 /를 사용할 수 없습니다.' }
  const target = posix.join(posix.dirname(src.path), name)
  if (target === src.path) return { ok: true, path: srcUri }
  const sftp = await getSftp(src.profileId)
  if (await exists(sftp, target)) return { ok: false, error: '같은 이름이 이미 있습니다.' }
  try {
    await new Promise<void>((resolve, reject) =>
      sftp.rename(src.path, target, (err) => (err ? reject(err) : resolve()))
    )
    invalidateRemoteDirCache(src.profileId, posix.dirname(src.path))
    invalidateRemoteDirCache(src.profileId, src.path)
    invalidateRemoteDirCache(src.profileId, target)
    invalidateRemoteFileContentCache(src.profileId, src.path)
    invalidateRemoteFileContentCache(src.profileId, target)
    noteRemoteLocalMutation(posix.dirname(src.path))
    noteRemoteLocalMutation(target)
    return { ok: true, path: makeRemote(src.profileId, target) }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

// 파일/폴더 삭제 (폴더는 재귀). lstat로 심볼릭 링크는 따라가지 않고 unlink.
export async function rfsDelete(uri: string): Promise<void> {
  const { profileId, path } = parseRemote(uri)
  const cloudPath = oneDriveCloudPath(path)
  let localError: unknown
  try {
    const sftp = await getSftp(profileId)
    const actualPath = await resolveRemotePath(sftp, path)
    await removeRec(sftp, actualPath)
    invalidateRemoteDirCache(profileId, posix.dirname(actualPath))
    invalidateRemoteDirCache(profileId, actualPath)
    invalidateRemoteFileContentCache(profileId, actualPath)
    if (actualPath !== path) {
      invalidateRemoteDirCache(profileId, posix.dirname(path))
      invalidateRemoteDirCache(profileId, path)
      invalidateRemoteFileContentCache(profileId, path)
    }
    noteRemoteLocalMutation(posix.dirname(actualPath))
    noteRemoteLocalMutation(actualPath)
    return
  } catch (e) {
    localError = e
    if (!cloudPath) throw e
  }

  try {
    await deleteRemoteOneDrivePath(profileId, cloudPath)
    invalidateRemoteDirCache(profileId, posix.dirname(path))
    invalidateRemoteDirCache(profileId, path)
    invalidateRemoteFileContentCache(profileId, path)
    noteRemoteLocalMutation(posix.dirname(path))
    noteRemoteLocalMutation(path)
  } catch (cloudError) {
    const localMessage = localError instanceof Error ? localError.message : String(localError)
    const cloudMessage = cloudError instanceof Error ? cloudError.message : String(cloudError)
    throw new Error(`OneDrive 삭제 실패: ${cloudMessage}\n로컬 삭제 오류: ${localMessage}`)
  }
}

async function removeRec(sftp: SFTPWrapper, path: string): Promise<void> {
  const st = await new Promise<{ isDirectory: () => boolean }>((resolve, reject) =>
    sftp.lstat(path, (err, s) => (err ? reject(err) : resolve(s)))
  )
  if (st.isDirectory()) {
    const list = await new Promise<{ filename: string }[]>((resolve, reject) =>
      sftp.readdir(path, (err, l) => (err ? reject(err) : resolve(l as never)))
    )
    for (const e of list) {
      if (e.filename === '.' || e.filename === '..') continue
      await removeRec(sftp, posix.join(path, e.filename))
    }
    await new Promise<void>((resolve, reject) =>
      sftp.rmdir(path, (err) => (err ? reject(err) : resolve()))
    )
  } else {
    await new Promise<void>((resolve, reject) =>
      sftp.unlink(path, (err) => (err ? reject(err) : resolve()))
    )
  }
}

// 하위 포함 모든 PDF 수집 (소송기록 폴더 분류용)
export async function rfsListPdfs(uri: string): Promise<{ name: string; path: string }[]> {
  const { profileId, path } = parseRemote(uri)
  const sftp = await getSftp(profileId)
  const cloudPath = oneDriveCloudPath(path)
  let actualPath = path
  const out: { name: string; path: string }[] = []
  let localFailed: unknown
  try {
    actualPath = await resolveRemotePath(sftp, path)
    await walk(sftp, profileId, actualPath, out, 0)
  } catch (e) {
    localFailed = e
    if (!cloudPath) throw e
  }
  if (cloudPath && (localFailed || out.length === 0)) {
    try {
      const cloudOut = await listRemoteOneDrivePdfs(profileId, cloudPath, actualPath)
      const merged = mergePdfEntries(out, cloudOut)
      prefetchRemoteOneDriveFiles(profileId, merged.map((p) => p.path))
      return merged
    } catch (e) {
      if (localFailed) throw e
    }
  }
  prefetchRemoteOneDriveFiles(profileId, out.map((p) => p.path))
  return out
}

async function walk(
  sftp: SFTPWrapper,
  profileId: string,
  dir: string,
  out: { name: string; path: string }[],
  depth: number
): Promise<void> {
  if (depth > 8) return // 폭주 방지
  let list: { filename: string; attrs: { mode: number } }[]
  try {
    list = await new Promise((resolve, reject) =>
      sftp.readdir(dir, (err, l) => (err ? reject(err) : resolve(l as never)))
    )
  } catch {
    return
  }
  for (const e of list) {
    if (e.filename.startsWith('.')) continue
    const full = posix.join(dir, e.filename)
    const isDir = (e.attrs.mode & S_IFMT) === S_IFDIR
    if (isDir) await walk(sftp, profileId, full, out, depth + 1)
    else if (e.filename.toLowerCase().endsWith('.pdf'))
      out.push({ name: e.filename, path: makeRemote(profileId, full) })
  }
}

/** The SSH account's home folder, as SFTP resolves "." for it. */
export async function rfsRemoteHome(workspace: string): Promise<string> {
  const { profileId } = parseRemote(workspace)
  const sftp = await getSftp(profileId)
  const home = await sftpRequest<string>(sftp, done => sftp.realpath('.', done))
  if (!posix.isAbsolute(home) || /[\x00-\x1f]/u.test(home)) throw new Error('원격 홈 폴더를 확인해 주세요.')
  return home
}
