import * as pty from '@lydell/node-pty'
import type { WebContents } from 'electron'
import { execFile } from 'child_process'
import os from 'os'
import { buildSshArgs as buildCliSshArgs } from '../sshOptions'

interface Session {
  proc: pty.IPty
  inputClosed?: boolean
  viewers: Map<number, WebContents>
  bufferChunks: string[]
  bufferChars: number
  pendingOut: string
  flushTimer: ReturnType<typeof setTimeout> | null
}

const sessions = new Map<string, Session>()
const MAX_REPLAY_CHARS = 200_000
const PTY_FLUSH_INTERVAL_MS = 8
const PTY_FLUSH_IMMEDIATE_CHARS = 16_384

function appendReplayBuffer(session: Session, data: string): void {
  if (!data) return
  session.bufferChunks.push(data)
  session.bufferChars += data.length
  if (session.bufferChars > MAX_REPLAY_CHARS * 1.25) {
    const joined = session.bufferChunks.join('').slice(-MAX_REPLAY_CHARS)
    session.bufferChunks = joined ? [joined] : []
    session.bufferChars = joined.length
  }
}

function readReplayBuffer(session: Session): string {
  if (session.bufferChunks.length === 0) return ''
  if (session.bufferChunks.length > 1 || session.bufferChars > MAX_REPLAY_CHARS) {
    const joined = session.bufferChunks.join('').slice(-MAX_REPLAY_CHARS)
    session.bufferChunks = joined ? [joined] : []
    session.bufferChars = joined.length
  }
  return session.bufferChunks[0] ?? ''
}

function flushPendingPtyData(id: string, session: Session): void {
  if (session.flushTimer) {
    clearTimeout(session.flushTimer)
    session.flushTimer = null
  }
  const data = session.pendingOut
  if (!data) return
  session.pendingOut = ''
  for (const [viewerId, viewer] of session.viewers) {
    if (viewer.isDestroyed()) {
      session.viewers.delete(viewerId)
      continue
    }
    viewer.send('pty:data', { id, data })
  }
}

const defaultShell =
  process.platform === 'win32'
    ? 'powershell.exe'
    : process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
const defaultShellArgs = process.platform === 'darwin' ? ['-l'] : []

/**
 * pty에 넘길 깨끗한 환경을 만든다.
 * 이 앱이 Claude Code 세션 안에서 실행되면 CLAUDECODE / CLAUDE_CODE_SSE_PORT /
 * ENABLE_IDE_INTEGRATION 등 바깥 세션 마커가 상속되어, 터미널 안의 claude가
 * 바깥 세션의 IDE 통합에 붙으려다 비정상 종료한다. 이런 변수는 제거한다.
 * (M3에서 우리 앱의 IDE 통합 변수를 여기서 다시 주입할 예정)
 */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k === 'CLAUDECODE') continue
    if (k.startsWith('CLAUDE_CODE_')) continue
    if (k === 'ENABLE_IDE_INTEGRATION') continue
    env[k] = v
  }
  return env
}

/** SSH 접속에 필요한 최소 정보 (settings의 SshProfile에서 추려 전달) */
export interface SshConn {
  host: string
  user: string
  port?: number
  identityFile?: string
  remoteControl?: boolean
}

export interface CreatePtyOptions {
  id: string
  cwd?: string
  cols: number
  rows: number
  autoLaunchAgent?: 'claude' | 'codex' | 'antigravity'
  autoLaunchClaude?: boolean
  resumeSessionId?: string // 주어지면 `claude --resume <id>`로 과거 세션 이어서 실행
  ssh?: SshConn // 주어지면 로컬 셸 대신 ssh로 원격 접속 (cwd는 원격 경로)
}

const sshBin = process.platform === 'win32' ? 'ssh.exe' : 'ssh'

// 원격 셸 명령에 안전하게 끼워넣기 위한 single-quote 이스케이프 (POSIX)
function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

function agentLaunchCommand(opts: CreatePtyOptions): string {
  const agent = opts.autoLaunchAgent ?? (opts.autoLaunchClaude ? 'claude' : undefined)
  if (agent === 'antigravity') {
    const command = opts.ssh ? 'env PATH="$HOME/.local/bin:$PATH" agy' : 'agy'
    if (!opts.resumeSessionId) return command
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(opts.resumeSessionId) ? `${command} --conversation ${opts.resumeSessionId}` : ''
  }
  const remoteControl = agent === 'claude' && opts.ssh?.remoteControl
  const name = opts.cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || opts.id
  if (opts.resumeSessionId) {
    return `claude${remoteControl ? ` --remote-control ${shq(name)}` : ''} --resume ${shq(opts.resumeSessionId)}`
  }
  if (agent === 'claude' && remoteControl) return `claude --remote-control ${shq(name)}`
  return agent ?? ''
}

/**
 * ssh 인자 + 원격 시작 명령을 만든다.
 * 비밀번호/키 프롬프트는 터미널(xterm)에 그대로 표시되어 사용자가 응답한다.
 * 원격 명령은 인증 성공 후에만 실행되므로 stdin 주입과 달리 프롬프트와 충돌하지 않는다.
 */
function buildPtySshArgs(opts: CreatePtyOptions): string[] {
  const ssh = opts.ssh!
  const args = buildCliSshArgs(ssh, {
    usage: 'interactive',
    tty: true,
    batchMode: false
  })

  // 원격 시작 명령 (inner): (cd 사건폴더 →) claude 실행 → 끝나면 로그인 셸 유지.
  // cd 실패 시에도(&&) claude는 건너뛰되 셸은 유지(;)되어 사용자가 상황을 본다.
  const launch = agentLaunchCommand(opts)
  let inner: string
  if (opts.cwd && opts.cwd.length > 0) {
    inner = launch ? `cd ${shq(opts.cwd)} && ${launch}; ` : `cd ${shq(opts.cwd)}; `
  } else {
    inner = launch ? `${launch}; ` : ''
  }
  inner += 'exec $SHELL -l' // claude 종료 후에도 원격 셸 유지 (로컬 동작과 동일)

  // 대화형 로그인 셸(-ilc)로 감싸 원격 PATH(claude 등)를 로드한 뒤 실행한다.
  // -i가 있어야 zsh/bash가 .zshrc/.bashrc(claude PATH가 흔히 여기 있음)를 읽는다.
  // ssh는 이 단일 인자를 원격 셸에 그대로 전달하므로 nested single-quote는 shq로 이중 이스케이프됨.
  // ($SHELL은 큰따옴표 없이 — Windows ConPTY 커맨드라인 인용을 단순화)
  args.push(`exec $SHELL -ilc ${shq(inner)}`)
  return args
}

const NO_CWD_AGENT_NOTICE =
  '\r\n\x1b[33m[작업폴더가 지정되지 않아 AI를 자동 실행하지 않았습니다. 홈 폴더에서 시작하면 대화 기록이 홈 폴더에 쌓이고, 이후 작업폴더를 지정해도 홈 폴더로 이어집니다. 사건 작업폴더를 지정한 뒤 다시 열어 주세요.]\x1b[0m\r\n'

export function createPty(opts: CreatePtyOptions, webContents: WebContents): void {
  const { id, cols, rows, ssh } = opts
  const hasCwd = !!opts.cwd && opts.cwd.length > 0
  // 작업폴더 없이 AI(claude 등)를 자동 실행하면 홈 폴더에서 세션이 시작된다 — 셸만 연다.
  const agentBlocked = !hasCwd && !!agentLaunchCommand(opts)
  if (agentBlocked) opts = { ...opts, autoLaunchAgent: undefined, autoLaunchClaude: false, resumeSessionId: undefined }
  // 셸만 여는 터미널은 홈 폴더에서 시작해도 된다(대화 기록이 생기지 않음).
  const cwd = hasCwd ? opts.cwd! : os.homedir()

  const existing = sessions.get(id)
  if (existing) {
    attachPty(id, webContents)
    resizePty(id, cols, rows)
    return
  }

  let proc: pty.IPty
  try {
    proc = ssh
      ? pty.spawn(sshBin, buildPtySshArgs(opts), {
          name: 'xterm-256color',
          // 로컬 cwd는 ssh 실행에만 쓰임(원격 경로는 위 명령의 cd가 처리)
          cwd: os.homedir(),
          cols: Math.max(cols, 2),
          rows: Math.max(rows, 1),
          env: cleanEnv()
        })
      : pty.spawn(defaultShell, defaultShellArgs, {
          name: 'xterm-256color',
          cwd,
          cols: Math.max(cols, 2),
          rows: Math.max(rows, 1),
          env: cleanEnv()
        })
  } catch (e) {
    if (!webContents.isDestroyed()) {
      webContents.send('pty:data', { id, data: `\r\n\x1b[31m[터미널 시작 실패: ${String(e)}]\x1b[0m\r\n` })
      webContents.send('pty:exit', { id, exitCode: 1 })
    }
    return
  }
  const initialBuffer = agentBlocked ? NO_CWD_AGENT_NOTICE : ''
  const session: Session = {
    proc,
    viewers: new Map(),
    bufferChunks: initialBuffer ? [initialBuffer] : [],
    bufferChars: initialBuffer.length,
    pendingOut: '',
    flushTimer: null
  }
  sessions.set(id, session)
  attachPty(id, webContents)

  const onData = (data: string): void => {
    appendReplayBuffer(session, data)
    session.pendingOut += data
    if (session.pendingOut.length >= PTY_FLUSH_IMMEDIATE_CHARS) {
      flushPendingPtyData(id, session)
      return
    }
    if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => flushPendingPtyData(id, session), PTY_FLUSH_INTERVAL_MS)
    }
  }
  proc.onData(onData)
  if (process.platform === 'win32') {
    // @lydell/node-pty exposes no IPty event for its separate ConPTY input socket.
    const { _agent } = proc as pty.IPty & { _agent?: { inSocket?: NodeJS.WritableStream } }
    _agent?.inSocket?.on('error', () => {
      if (sessions.get(id) !== session || session.inputClosed) return
      session.inputClosed = true
      onData('\r\n[터미널 입력 연결이 끊겼습니다. 터미널을 다시 열어 주세요.]\r\n')
    })
  }
  proc.onExit(({ exitCode }) => {
    flushPendingPtyData(id, session)
    for (const [viewerId, viewer] of session.viewers) {
      if (viewer.isDestroyed()) {
        session.viewers.delete(viewerId)
        continue
      }
      viewer.send('pty:exit', { id, exitCode })
    }
    sessions.delete(id)
  })

  // ssh는 원격 시작 명령(buildSshArgs)으로 claude를 실행하므로 여기서 따로 주입하지 않는다.
  if (ssh) return

  const launch = agentLaunchCommand(opts)
  if (launch) proc.write(`${launch}\r`)
}

export function attachPty(id: string, webContents: WebContents): boolean {
  const session = sessions.get(id)
  if (!session || webContents.isDestroyed()) return false
  flushPendingPtyData(id, session)
  session.viewers.set(webContents.id, webContents)
  webContents.once('destroyed', () => detachPty(id, webContents))
  const replay = readReplayBuffer(session)
  if (replay) webContents.send('pty:data', { id, data: replay })
  return true
}

export function detachPty(id: string, webContents: WebContents): void {
  sessions.get(id)?.viewers.delete(webContents.id)
}

export function writePty(id: string, data: string): void {
  const session = sessions.get(id)
  if (session && !session.inputClosed) session.proc.write(data)
}

export function resizePty(id: string, cols: number, rows: number): void {
  try {
    sessions.get(id)?.proc.resize(cols, rows)
  } catch {
    /* 리사이즈 중 종료된 세션 무시 */
  }
}

export function killPty(id: string): void {
  const s = sessions.get(id)
  if (s) {
    if (s.flushTimer) {
      clearTimeout(s.flushTimer)
      s.flushTimer = null
    }
    s.pendingOut = ''
    const pid = s.proc.pid
    try {
      s.proc.kill()
    } catch {
      /* 이미 종료됨 */
    }
    // Windows: 셸 종료가 자식(claude.exe 등)으로 전파되지 않으므로 트리 종료
    if (process.platform === 'win32' && pid) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
        /* 이미 종료된 트리는 무시 */
      })
    }
    sessions.delete(id)
  }
}

export function killAllPty(): void {
  for (const id of [...sessions.keys()]) killPty(id)
}
