// Claude Code 대화 기록(jsonl)을 다른 작업폴더의 projects 폴더로 옮긴다.
//
// 배경: Claude Code는 시작 cwd를 이름으로 바꾼 ~/.claude/projects/<이름>/<세션id>.jsonl에
// 기록을 저장하고, --resume도 현재 cwd의 폴더에서만 찾는다. 사건 세션이 한 번 홈 폴더에서
// 시작하면 작업폴더를 다시 지정해도 홈 폴더로만 이어진다. 기록을 새 cwd의 폴더로 복사해야
// 그 cwd에서 이어 실행할 수 있다.
//
// 복사 뒤 원본은 <세션id>.jsonl.moved로 이름을 바꾼다. 같은 세션 id의 jsonl이 두 폴더에
// 남으면 세션 목록·기록 조회(find -print -quit)가 옛 사본을 고를 수 있기 때문이다.
// 원본 내용은 지우지 않는다.
//
// check: true면 옮기지 않고 기록 위치만 확인한다(needsMove, recordedCwd).

import { execFile } from 'child_process'
import { copyFile, cp, mkdir, open, readdir, realpath, rename, stat } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { buildSshArgs } from '../sshOptions.ts'
import type { AgentSshConn } from './agent-types'

export const CLAUDE_PROJECT_DIR_MAX = 200

export type TranscriptMoveResult =
  | { ok: true; moved: boolean; needsMove?: boolean; recordedCwd?: string }
  | { ok: false; error: string; code?: 'nocwd' | 'notfound' | 'longpath' | 'badid' }

export interface TranscriptMoveInput {
  sessionId: string
  cwd: string
  ssh?: AgentSshConn
  check?: boolean
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

// Claude Code의 경로→폴더 이름 규칙: 영숫자가 아닌 UTF-16 코드 단위를 모두 '-'로.
// 한글 한 글자는 '-' 하나가 되므로 글자 수가 같은 한글 경로는 같은 이름이 될 수 있다.
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

type MoveErrorCode = 'nocwd' | 'notfound' | 'longpath' | 'badid'

function fail(code: MoveErrorCode): { ok: false; error: string; code: MoveErrorCode } {
  return { ok: false, error: moveError(code), code }
}

function moveError(code: string, detail?: string): string {
  switch (code) {
    case 'nocwd':
      return '새 작업폴더를 찾을 수 없습니다.'
    case 'notfound':
      return '이 대화의 기록 파일을 찾지 못했습니다.'
    case 'longpath':
      return '작업폴더 경로가 길어 기록 폴더 이름을 정할 수 없습니다. 새 대화로 시작해 주세요.'
    case 'badid':
      return '대화 ID 형식이 올바르지 않습니다.'
    default:
      return detail || '대화 기록을 옮기지 못했습니다.'
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

async function resolveDestDir(root: string, name: string): Promise<string | null> {
  if (name.length <= CLAUDE_PROJECT_DIR_MAX) return join(root, name)
  // 긴 경로는 Claude Code가 해시를 덧붙인다(런타임마다 해시가 달라 계산할 수 없음).
  // 그 cwd에서 한 번이라도 실행한 폴더가 하나뿐이면 그 폴더를 쓴다.
  const prefix = `${name.slice(0, CLAUDE_PROJECT_DIR_MAX)}-`
  const matches = (await readdir(root).catch(() => [] as string[])).filter((d) => d.startsWith(prefix))
  return matches.length === 1 ? join(root, matches[0]) : null
}

async function findTranscript(root: string, sessionId: string): Promise<string | null> {
  let best: { file: string; mtime: number } | null = null
  for (const dir of await readdir(root).catch(() => [] as string[])) {
    const file = join(root, dir, `${sessionId}.jsonl`)
    const s = await stat(file).catch(() => null)
    if (s?.isFile() && (!best || s.mtimeMs > best.mtime)) best = { file, mtime: s.mtimeMs }
  }
  return best?.file ?? null
}

// 기록 앞부분에서 처음 실행한 cwd를 읽는다(안내 창 표시용).
export function recordedCwdFromHead(head: string): string | undefined {
  for (const line of head.split('\n')) {
    if (!line.includes('"cwd"')) continue
    try {
      const value = (JSON.parse(line) as { cwd?: unknown }).cwd
      if (typeof value === 'string' && value) return value
    } catch {
      /* 잘린 줄은 건너뛴다. */
    }
  }
  return undefined
}

async function readHead(file: string, bytes = 65536): Promise<string> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

async function backupName(file: string): Promise<string> {
  const base = `${file}.moved`
  return (await exists(base)) ? `${base}-${Date.now()}` : base
}

export async function moveLocalClaudeTranscript(sessionId: string, cwd: string, check = false): Promise<TranscriptMoveResult> {
  if (!SESSION_ID.test(sessionId)) return fail('badid')
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  try {
    // claude는 chdir 뒤 getcwd()로 cwd를 정한다 — 디스크에 저장된 실제 경로와 같게 맞춘다.
    const real = await realpath(cwd).catch(() => null)
    if (!real) return fail('nocwd')
    const destDir = await resolveDestDir(root, claudeProjectDirName(real))
    if (!destDir) return fail('longpath')
    const src = await findTranscript(root, sessionId)
    if (!src) return fail('notfound')
    const srcDir = join(src, '..')
    const needsMove = srcDir !== destDir
    if (check) {
      const recordedCwd = recordedCwdFromHead(await readHead(src).catch(() => ''))
      return { ok: true, moved: false, needsMove, recordedCwd }
    }
    if (!needsMove) return { ok: true, moved: false }
    await mkdir(destDir, { recursive: true })
    const dest = join(destDir, `${sessionId}.jsonl`)
    const [srcStat, destStat] = await Promise.all([stat(src), stat(dest).catch(() => null)])
    if (!destStat || srcStat.mtimeMs > destStat.mtimeMs) {
      const tmp = `${dest}.${process.pid}.tmp`
      await copyFile(src, tmp)
      await rename(tmp, dest)
    }
    // 하위 에이전트 기록·도구 결과가 <세션id>/ 폴더에 있으면 함께 복사한다.
    const sideDir = join(srcDir, sessionId)
    if ((await stat(sideDir).catch(() => null))?.isDirectory()) {
      await cp(sideDir, join(destDir, sessionId), { recursive: true, force: false, errorOnExist: false })
    }
    await rename(src, await backupName(src))
    return { ok: true, moved: true }
  } catch (error) {
    return { ok: false, error: moveError('', `대화 기록을 옮기지 못했습니다: ${String(error)}`) }
  }
}

// 원격 호스트에서 실행하는 같은 동작(파이썬). 원격 브로커가 이미 python3를 요구한다.
// 출력 마지막 줄: OK moved | OK same | NEED <base64 cwd> | SAME <base64 cwd> | ERR <code>
const REMOTE_MOVE_SCRIPT = String.raw`
import os, sys, shutil, time, json, base64
sid, target, check = sys.argv[1], sys.argv[2], sys.argv[3] == '1'
root = os.path.join(os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude'), 'projects')
def done(code, status=0):
    print(code); sys.exit(status)
try:
    os.chdir(os.path.expanduser(target))
    real = os.getcwd()
except Exception:
    done('ERR nocwd', 3)
def name_of(p):
    out = []
    for ch in p:
        if ch.isascii() and ch.isalnum(): out.append(ch)
        else: out.append('--' if ord(ch) > 0xFFFF else '-')
    return ''.join(out)
entries = os.listdir(root) if os.path.isdir(root) else []
name = name_of(real)
if len(name) > ${CLAUDE_PROJECT_DIR_MAX}:
    prefix = name[:${CLAUDE_PROJECT_DIR_MAX}] + '-'
    found = [d for d in entries if d.startswith(prefix)]
    if len(found) != 1: done('ERR longpath', 4)
    name = found[0]
dest_dir = os.path.join(root, name)
src, best = None, -1.0
for d in entries:
    f = os.path.join(root, d, sid + '.jsonl')
    if os.path.isfile(f):
        m = os.path.getmtime(f)
        if m > best: src, best = f, m
if not src: done('ERR notfound', 5)
src_dir = os.path.dirname(src)
same = os.path.abspath(src_dir) == os.path.abspath(dest_dir)
if check:
    cwd = ''
    try:
        with open(src, 'r', encoding='utf-8', errors='replace') as fh:
            for i, line in enumerate(fh):
                if i > 80: break
                if '"cwd"' not in line: continue
                try:
                    value = json.loads(line).get('cwd')
                except Exception:
                    continue
                if isinstance(value, str) and value:
                    cwd = value; break
    except Exception:
        pass
    done(('SAME ' if same else 'NEED ') + base64.b64encode(cwd.encode('utf-8')).decode('ascii'))
if same: done('OK same')
os.makedirs(dest_dir, exist_ok=True)
dest = os.path.join(dest_dir, sid + '.jsonl')
if not os.path.exists(dest) or os.path.getmtime(src) > os.path.getmtime(dest):
    tmp = dest + '.%d.tmp' % os.getpid()
    shutil.copy2(src, tmp)
    os.replace(tmp, dest)
side = os.path.join(src_dir, sid)
if os.path.isdir(side):
    shutil.copytree(side, os.path.join(dest_dir, sid), dirs_exist_ok=True)
backup = src + '.moved'
if os.path.exists(backup): backup = backup + '-%d' % int(time.time())
os.replace(src, backup)
done('OK moved')
`.trim()

function shq(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

const sshBin = process.platform === 'win32' ? 'ssh.exe' : 'ssh'

export function remoteTranscriptMoveCommand(sessionId: string, cwd: string, check = false): string {
  return `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" python3 -I -c ${shq(REMOTE_MOVE_SCRIPT)} ${shq(sessionId)} ${shq(cwd)} ${check ? '1' : '0'}`
}

export function parseRemoteTranscriptMoveOutput(stdout: string, stderr = '', err?: unknown): TranscriptMoveResult {
  const line = String(stdout).trim().split('\n').pop()?.trim() ?? ''
  if (line === 'OK moved') return { ok: true, moved: true }
  if (line === 'OK same') return { ok: true, moved: false }
  const status = /^(NEED|SAME)(?: (\S*))?$/.exec(line)
  if (status) {
    let recordedCwd: string | undefined
    try {
      recordedCwd = status[2] ? Buffer.from(status[2], 'base64').toString('utf8') || undefined : undefined
    } catch {
      recordedCwd = undefined
    }
    return { ok: true, moved: false, needsMove: status[1] === 'NEED', recordedCwd }
  }
  const code = line.startsWith('ERR ') ? line.slice(4) : ''
  if (code === 'nocwd' || code === 'notfound' || code === 'longpath' || code === 'badid') return fail(code)
  return { ok: false, error: moveError('', `원격 대화 기록을 옮기지 못했습니다: ${String(stderr).trim() || String(err ?? '')}`) }
}

export function moveRemoteClaudeTranscript(ssh: AgentSshConn, sessionId: string, cwd: string, check = false): Promise<TranscriptMoveResult> {
  if (!SESSION_ID.test(sessionId)) return Promise.resolve(fail('badid'))
  return new Promise((resolve) => {
    execFile(
      sshBin,
      [...buildSshArgs(ssh, { usage: 'oneshot' }), remoteTranscriptMoveCommand(sessionId, cwd, check)],
      { timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve(parseRemoteTranscriptMoveOutput(String(stdout), String(stderr), err))
    )
  })
}

export function moveClaudeTranscript(input: TranscriptMoveInput): Promise<TranscriptMoveResult> {
  const sessionId = String(input?.sessionId ?? '')
  const cwd = String(input?.cwd ?? '')
  if (!cwd.trim()) return Promise.resolve(fail('nocwd'))
  return input.ssh
    ? moveRemoteClaudeTranscript(input.ssh, sessionId, cwd, !!input.check)
    : moveLocalClaudeTranscript(sessionId, cwd, !!input.check)
}
