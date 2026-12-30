import { app } from 'electron'
import { randomUUID } from 'crypto'
import { homedir, hostname } from 'os'
import { dirname, join, relative } from 'path'
import { constants } from 'fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'fs/promises'
import { execFile, spawn } from 'child_process'
import type { SshProfile } from './settings'
import { buildSshArgs, execPooledSsh } from './sshOptions'
import {
  extractMobileWorkspaceLiveSnapshots,
  extractOtherDeviceLiveSnapshots,
  legacyBoardSnapshots,
  mergeLiveSessionSnapshots,
  mergeSessionBoardOverrides,
  MAX_BOARD_OVERRIDE_KEYS,
  REMOTE_LIVE_BUCKET_TTL_MS,
  sanitizeLiveSnapshotsList,
  type DeviceLiveSnapshotsBucket,
  type LiveSessionSnapshot
} from '../shared/sessionBoard'
import {
  fromRemoteHostActivityState,
  mergePortableActivityMap,
  mergePortableSessionVisits,
  portableHostKey,
  sanitizePortableActivityMap,
  sanitizePortableSessionVisits,
  toRemoteHostActivityPatch,
  type PortableActivityPayload,
  type PortableSessionVisit
} from '../shared/activitySync'
import {
  computeSearchText,
  fromRemoteLocalForm,
  isSessionMetaRecord,
  mergeMetaEntries,
  toRemoteLocalForm,
  type SessionMetaRecord
} from './sessionSyncData'
import {
  buildCaseActivity,
  buildFolderActivity,
  comparablePath,
  pathLeaf,
  searchNorm,
  type CaseActivity,
  type CaseActivityMetaLike,
  type CaseActivityQuery,
  type FolderActivity
} from './caseActivityData'
import {
  cleanUserInstruction,
  daysFromAntigravityTranscriptContent,
  daysFromTranscriptContent,
  lastPromptAtFromTranscript,
  mergeDepartment,
  mergeWorkLog,
  type DepartmentSource,
  type SessionDepartment,
  type DayActivity,
  type SessionDayScan,
  type SessionEnd,
  type WorkLogBoardCard,
  type WorkLogDay,
  type WorkLogProvider,
  type WorkLogScanSource
} from './workLogData'
import { allCasePairingRecords, allJsPairings, mergeCasePairingRecords } from './caseStore'
import { tokenUsageFromTranscript, type TranscriptTokenUsage } from './agent/tokenUsage'
import {
  CASE_PAIRING_FILE_VERSION,
  MAX_CASE_PAIRING_ENTRIES,
  fromRemoteLocalCaseForm,
  isCasePairingRecord,
  toRemoteLocalCaseForm,
  type CasePairingRecord
} from './caseSyncData'
import { getSettings } from './settings'
import { MAX_TIME_BYTES, remoteTimingScript, type TimeProvider } from './advisoryTimeRemote'

// claude Code 세션 transcript: ~/.claude/projects/<인코딩폴더>/<sessionId>.jsonl
// 폴더 인코딩이 비영숫자→'-'(한글 충돌)이라, 폴더명 계산 대신 transcript 내부 cwd로 매칭한다.
const projectsDir = join(homedir(), '.claude', 'projects')
const sshBin = process.platform === 'win32' ? 'ssh.exe' : 'ssh'
type SshConn = Pick<SshProfile, 'host' | 'user' | 'port' | 'identityFile'>

interface TranscriptRef {
  file: string
  sessionId: string
  mtime: number
}

interface TranscriptHead {
  sessionId: string
  mtime: number
  head: string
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
  folderName?: string
  indexed?: boolean
}

interface ParsedHead {
  cwd?: string
  aiTitle?: string
  fallbackTitle?: string
  title?: string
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

export interface SessionMetaInput extends SessionSearchContext {
  provider?: WorkLogProvider
  originDevice?: 'android' | 'desktop'
  sessionId: string
  cwd: string
  title?: string
  transcriptTitle?: string
  // 앱이 대화 맥락으로 직접 생성한 세션 제목 (transcript ai-title이 없는 SDK 세션용)
  generatedTitle?: string
  // 앱이 자동 생성한 "한 일/다음 할 일" 요약 — 사건 대시보드 표시용
  workSummary?: string
  workSummaryAt?: number
  workSummaryAtTurn?: number
  // 날짜(로컬 YYYY-MM-DD)별 비용. Claude가 결과에 보고한 API 기준 금액을 앱이 더한다.
  costByDay?: Record<string, number>
  // 이번에 더할 비용. 저장할 때 costByDay에 합치고 이 키는 남기지 않는다.
  costDelta?: { date: string; usd: number }
  // 작업일지 부서 표시. 사람이 정한 것(direct·confirmed·none)은 추천(suggested)으로 바뀌지 않는다.
  department?: string
  departmentSource?: DepartmentSource
  departmentReason?: string
  mtime?: number
  lastPromptAt?: number
  ssh?: SshConn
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

export type SessionTranscriptProvider = 'claude' | 'codex' | 'antigravity'

interface SessionMeta extends SessionMetaInput {
  key: string
  sourceKey: string
  updatedAt: string
  searchText: string
}

interface SessionIndex {
  version: number
  entries: SessionMeta[]
}

const SESSION_INDEX_VERSION = 1
const MAX_SESSION_INDEX_ENTRIES = 600
const REMOTE_TRANSCRIPT_SCAN_LIMIT = 1000
const MAX_SESSION_TRANSCRIPT_BYTES = 6 * 1024 * 1024
const MAX_REMOTE_TRANSCRIPT_BUFFER = Math.ceil(MAX_SESSION_TRANSCRIPT_BYTES * 1.5) + 1024 * 1024
const MAX_SESSION_HISTORY_MESSAGES = 100
const MAX_SESSION_MESSAGE_CHARS = 20000

function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

// 세션 인덱스는 기기 공유 경로(~/.claude)에 둔다 — 같은 호스트에서 직접 실행한 앱과
// 다른 컴퓨터에서 SSH로 접속한 앱(원격 동기화 스크립트)이 같은 파일을 보게 하기 위함.
function sessionIndexPath(): string {
  return join(homedir(), '.claude', 'legal-terminal-sessions.json')
}

// 구버전 경로(userData/session-index.json) — 최초 1회 새 파일에 병합 후 치운다.
function legacySessionIndexPath(): string {
  return join(app.getPath('userData'), 'session-index.json')
}

function remoteSourceKey(ssh: SshConn): string {
  return `ssh:${ssh.user}@${ssh.host}:${ssh.port ?? 22}`
}

function sourceKey(ssh?: SshConn): string {
  return ssh ? remoteSourceKey(ssh) : 'local'
}

function pathMatchesAny(candidate: string | undefined, aliases: Set<string>): boolean {
  const comparable = comparablePath(candidate)
  return !!comparable && aliases.has(comparable)
}

async function localCwdAliases(cwd: string): Promise<Set<string>> {
  const aliases = new Set([comparablePath(cwd)])
  try {
    aliases.add(comparablePath(await realpath(cwd)))
  } catch {
    /* The original cwd is still useful if the folder is unavailable. */
  }
  return aliases
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}

function safeSessionId(sessionId: string): boolean {
  return /^[A-Za-z0-9._-]{8,200}$/.test(sessionId) && !sessionId.includes('..')
}

function clipTranscriptText(text: string): string {
  if (text.length <= MAX_SESSION_MESSAGE_CHARS) return text
  return `${text.slice(0, MAX_SESSION_MESSAGE_CHARS)}\n\n[이전 세션 메시지가 길어 일부만 표시됩니다.]`
}

function sessionKey(sessionId: string, ssh?: SshConn): string {
  return `${sourceKey(ssh)}:${sessionId}`
}

function sameSource(meta: SessionMeta, ssh?: SshConn): boolean {
  return meta.sourceKey === sourceKey(ssh)
}

function isSessionMeta(value: unknown): value is SessionMeta {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<SessionMeta>
  return (
    typeof v.key === 'string' &&
    typeof v.sourceKey === 'string' &&
    typeof v.sessionId === 'string' &&
    typeof v.cwd === 'string' &&
    typeof v.updatedAt === 'string' &&
    typeof v.searchText === 'string'
  )
}

function hasNoiseTranscriptTitle(meta: Pick<SessionMeta, 'transcriptTitle'>): boolean {
  return !!meta.transcriptTitle && !cleanUserInstruction(meta.transcriptTitle)
}

function parseSessionIndex(text: string): SessionMeta[] | null {
  try {
    const parsed = JSON.parse(text) as SessionIndex
    return Array.isArray(parsed.entries)
      ? parsed.entries.filter(isSessionMeta).filter((entry) => !hasNoiseTranscriptTitle(entry))
      : []
  } catch {
    return null
  }
}

async function readIndexFile(file: string): Promise<SessionMeta[]> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const direct = parseSessionIndex(raw)
  if (direct) return direct
  // 구버전의 비원자 쓰기가 겹치면 유효한 JSON 뒤에 이전 내용 조각이 남는다.
  // 최상위 닫는 중괄호(pretty-print 기준 "\n}")까지만 잘라 복구를 시도한다.
  const end = raw.indexOf('\n}')
  if (end > 0) {
    const salvaged = parseSessionIndex(raw.slice(0, end + 2))
    if (salvaged) return salvaged
  }
  return []
}

// 인덱스 읽기-수정-쓰기를 프로세스 안에서 직렬화한다. 앱 시작 시 이관·원격 풀·메타 저장이
// 동시에 돌면 늦게 끝난 쪽이 빈(또는 옛) 스냅샷 기준으로 저장해 인덱스가 통째로 유실될 수 있다.
let indexChain: Promise<unknown> = Promise.resolve()

function withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = indexChain.then(fn, fn)
  indexChain = run.catch(() => undefined)
  return run
}

// 구경로(userData) 인덱스를 공유 경로로 병합 — 프로세스당 1회.
// .migrated 백업도 함께 재병합해, 과거에 이관이 꼬여 공유 인덱스가 비었더라도 자가 복구된다.
let legacyMergePromise: Promise<void> | null = null

function mergeLegacyIndexOnce(): Promise<void> {
  if (!legacyMergePromise) {
    legacyMergePromise = withIndexLock(async () => {
      const legacyFile = legacySessionIndexPath()
      const [current, legacy, backup] = await Promise.all([
        readIndexFile(sessionIndexPath()),
        readIndexFile(legacyFile),
        readIndexFile(`${legacyFile}.migrated`)
      ])
      if (!legacy.length && !backup.length) return
      const { entries, changed } = mergeMetaEntries(current as unknown as SessionMetaRecord[], [
        ...legacy,
        ...backup
      ] as unknown as SessionMetaRecord[])
      if (changed) await writeSessionIndex(entries as unknown as SessionMeta[])
      if (legacy.length) {
        // 구파일은 삭제하지 않고 백업 이름으로 옮겨 자가 복구 재료로 남긴다.
        try {
          await rename(legacyFile, `${legacyFile}.migrated`)
        } catch {
          await unlink(legacyFile).catch(() => {})
        }
      }
    })
  }
  return legacyMergePromise
}

// 홈 폴더 사건 세션 일괄 이동(caseSessionMigration)용: 인덱스 항목 전체.
export async function readSessionIndexEntries(): Promise<SessionMetaInput[]> {
  return readSessionIndex()
}

// 주의: withIndexLock 안에서는 이 함수를 부르지 말 것(락 재진입 불가 — readIndexFile을 직접 사용).
async function readSessionIndex(): Promise<SessionMeta[]> {
  await mergeLegacyIndexOnce().catch(() => {})
  return readIndexFile(sessionIndexPath())
}

async function writeSessionIndex(entries: SessionMeta[]): Promise<void> {
  const file = sessionIndexPath()
  await mkdir(dirname(file), { recursive: true })
  const sorted = entries
    .filter((entry) => !hasNoiseTranscriptTitle(entry))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_SESSION_INDEX_ENTRIES)
  // temp+rename 원자 쓰기 — 앱 인스턴스 두 개(설치본+dev)가 동시에 쓰면
  // 파일이 부분 덮어쓰기로 깨져 인덱스 전체가 유실되는 것을 막는다.
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(
    tmp,
    JSON.stringify({ version: SESSION_INDEX_VERSION, entries: sorted }, null, 2),
    'utf8'
  )
  await rename(tmp, file)
}

function buildSessionMeta(input: SessionMetaInput): SessionMeta {
  const folderName = input.folderName || pathLeaf(input.cwd)
  const key = sessionKey(input.sessionId, input.ssh)
  return {
    ...input,
    originDevice: input.originDevice === 'android' || input.originDevice === 'desktop' ? input.originDevice : undefined,
    key,
    sourceKey: sourceKey(input.ssh),
    folderName,
    updatedAt: new Date().toISOString(),
    searchText: computeSearchText({ ...input, folderName } as Record<string, unknown>)
  }
}

function addCost(previous: Record<string, number> | undefined, delta?: { date: string; usd: number }): Record<string, number> | undefined {
  if (!delta || !/^\d{4}-\d\d-\d\d$/.test(delta.date) || !Number.isFinite(delta.usd) || delta.usd <= 0) return previous
  const next = { ...(previous ?? {}) }
  next[delta.date] = Math.round(((next[delta.date] ?? 0) + delta.usd) * 10_000) / 10_000
  // 오래된 날짜는 90일치만 남긴다.
  return Object.fromEntries(Object.entries(next).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 90))
}

export async function rememberSessionMeta(raw: SessionMetaInput): Promise<{ ok: boolean; error?: string }> {
  try {
    // undefined 필드는 "값 없음"이지 "지워라"가 아니다 — 스프레드 병합에서 기존 사건 연결
    // (caseNumber 등)을 덮어쓰지 않도록 키 자체를 제거한다.
    const input = Object.fromEntries(
      Object.entries(raw).filter(([, v]) => v !== undefined)
    ) as SessionMetaInput
    if (!input.sessionId || !input.cwd) return { ok: false, error: '세션 ID와 cwd가 필요합니다.' }
    await mergeLegacyIndexOnce().catch(() => {})
    // 읽기-병합-쓰기를 락으로 묶어 동시 저장(터미널 여러 개·원격 풀)이 서로를 덮어쓰지 않게 한다.
    await withIndexLock(async () => {
      const nextMeta = buildSessionMeta(input)
      const entries = await readIndexFile(sessionIndexPath())
      const previous = entries.find((entry) => entry.key === nextMeta.key)
      const merged: SessionMeta = previous
        ? buildSessionMeta({
            ...previous,
            ...input,
            originDevice: previous.originDevice === 'android' || previous.originDevice === 'desktop'
              ? previous.originDevice : input.originDevice,
            displayTitle: input.displayTitle || previous.displayTitle,
            title: input.title || previous.title,
            transcriptTitle: input.transcriptTitle || previous.transcriptTitle,
            generatedTitle: input.generatedTitle || previous.generatedTitle,
            workSummary: input.workSummary || previous.workSummary,
            workSummaryAt: input.workSummaryAt ?? previous.workSummaryAt,
            workSummaryAtTurn: input.workSummaryAtTurn ?? previous.workSummaryAtTurn,
            costByDay: addCost(previous.costByDay, input.costDelta),
            costDelta: undefined,
            ...mergeDepartment(previous, input),
            mtime: Math.max(input.mtime ?? 0, previous.mtime ?? 0) || undefined,
            lastPromptAt: Math.max(input.lastPromptAt ?? 0, previous.lastPromptAt ?? 0) || undefined,
            folderName: input.folderName || previous.folderName,
            ssh: input.ssh || previous.ssh
          })
        : { ...nextMeta, costByDay: addCost(undefined, input.costDelta), costDelta: undefined, ...mergeDepartment({}, input) }
      await writeSessionIndex([merged, ...entries.filter((entry) => entry.key !== merged.key)])
    })
    // 원격 세션 메타는 그 호스트의 공유 인덱스에도 반영해 다른 기기에서 보이게 한다.
    if (input.ssh) scheduleRemoteIndexPush(input.ssh)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e instanceof Error ? e.message : e) }
  }
}

function matchIndexedSession(
  meta: SessionMeta,
  cwd: string,
  context?: SessionSearchContext,
  cwdAliases = new Set([comparablePath(cwd)])
): boolean {
  if (pathMatchesAny(meta.cwd, cwdAliases)) return true
  if (context?.projectId) return false
  const needles = [
    context?.query,
    context?.caseNumber,
    context?.caseName,
    context?.folderName,
    context?.displayTitle
  ].filter((value): value is string => !!value && value.trim().length > 0)
  if (!needles.length) return false

  if (context?.caseNumber && searchNorm(meta.caseNumber) === searchNorm(context.caseNumber)) return true
  const folderNeedle = searchNorm(context?.folderName)
  if (folderNeedle.length >= 2) {
    const folder = searchNorm(meta.folderName || pathLeaf(meta.cwd))
    if (folder.length >= 2 && (folder.includes(folderNeedle) || folderNeedle.includes(folder))) return true
  }
  const haystack = searchNorm(meta.searchText)
  return needles.every((needle) => haystack.includes(searchNorm(needle)))
}

function decorateSession(
  session: { sessionId: string; title?: string; aiTitle?: string; mtime: number; lastPromptAt?: number; cwd?: string },
  meta?: SessionMeta,
  context?: SessionSearchContext
): SessionListEntry {
  const displayTitle = meta?.displayTitle || context?.displayTitle
  // 세션 고유 제목: AI 생성 제목(transcript ai-title → 앱 생성) 우선, 첫 사용자 메시지는 최후 수단
  const transcriptTitle =
    session.aiTitle || meta?.generatedTitle || session.title || meta?.transcriptTitle || meta?.title
  const title = displayTitle || meta?.title || transcriptTitle
  const lastPromptAt = Math.max(session.lastPromptAt ?? 0, meta?.lastPromptAt ?? 0) || undefined
  return {
    sessionId: session.sessionId,
    originDevice: meta?.originDevice === 'android' || meta?.originDevice === 'desktop' ? meta.originDevice : undefined,
    title,
    transcriptTitle,
    mtime: session.mtime || meta?.mtime || 0,
    ...(lastPromptAt ? { lastPromptAt } : {}),
    cwd: session.cwd || meta?.cwd,
    displayTitle,
    caseNumber: meta?.caseNumber || context?.caseNumber,
    caseName: meta?.caseName || context?.caseName,
    folderName: meta?.folderName || context?.folderName,
    indexed: !!meta
  }
}

async function remoteRealpath(ssh: SshConn, path: string): Promise<string | undefined> {
  const script = `cd ${shq(path)} 2>/dev/null && pwd -P`
  return new Promise((resolve) => {
    execFile(
      sshBin,
      [...buildSshArgs(ssh, { usage: 'oneshot' }), script],
      { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(undefined)
          return
        }
        resolve(stdout.trim() || undefined)
      }
    )
  })
}

async function remoteCwdAliases(ssh: SshConn, cwd: string): Promise<Set<string>> {
  const aliases = new Set([comparablePath(cwd)])
  const resolved = await remoteRealpath(ssh, cwd)
  if (resolved) aliases.add(comparablePath(resolved))
  return aliases
}

// ── 원격 세션 인덱스·사건 폴더 지정 동기화 ─────────────────────────────────
// 각 SSH 호스트의 ~/.claude/legal-terminal-sessions.json(세션 메타)과
// ~/.claude/legal-terminal-cases.json(사건→폴더 지정)이 그 호스트 데이터의 원본이다.
// 이 기기가 기록한 그 호스트의 항목을 stdin으로 밀어 넣으면(푸시) 원격이 병합·저장한 뒤
// 전체 항목을 돌려주고(풀), 그것을 로컬에 합친다 — 파일당 SSH 왕복 1회로 양방향 동기화.

const REMOTE_INDEX_SYNC_TTL_MS = 45_000
const REMOTE_INDEX_PUSH_DEBOUNCE_MS = 3_000
const REMOTE_INDEX_SYNC_TIMEOUT_MS = 20_000
const MAX_REMOTE_INDEX_OUTPUT_BYTES = 8 * 1024 * 1024

// 병합 규칙은 sessionSyncData.mergeMetaPair와 동일해야 한다:
// updatedAt이 새로운 쪽 기본 + 빈 필드는 옛 항목에서 채움, 정렬·개수 제한 포함.
function remoteIndexMergeCommand(): string {
  const py = `
import json, os, sys, time
path = os.path.expanduser("~/.claude/legal-terminal-sessions.json")
REQUIRED = ("key", "sourceKey", "sessionId", "cwd", "updatedAt", "searchText")
def valid(entry):
    return isinstance(entry, dict) and all(isinstance(entry.get(k), str) for k in REQUIRED)
def load():
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return []
    entries = data.get("entries") if isinstance(data, dict) else None
    return [e for e in entries if valid(e)] if isinstance(entries, list) else []
try:
    incoming = json.load(sys.stdin)
except Exception:
    incoming = []
if not isinstance(incoming, list):
    incoming = []
os.makedirs(os.path.dirname(path), exist_ok=True)
lock = path + ".lock"
locked = False
for _ in range(120):
    try:
        os.mkdir(lock)
        locked = True
        break
    except FileExistsError:
        try:
            if time.time() - os.stat(lock).st_mtime > 120:
                os.rmdir(lock)
                continue
        except OSError:
            pass
        time.sleep(0.05)
if not locked:
    sys.exit(1)
try:
    by = {e["key"]: e for e in load()}
    for e in incoming:
        if not valid(e):
            continue
        old = by.get(e["key"])
        if old is None:
            by[e["key"]] = e
            continue
        newer, older = (e, old) if e["updatedAt"] >= old["updatedAt"] else (old, e)
        merged = dict(newer)
        for k, v in older.items():
            cur = merged.get(k)
            if (cur is None or cur == "") and v is not None:
                merged[k] = v
        origin = next((v for v in (older.get("originDevice"), newer.get("originDevice")) if v in ("android", "desktop")), None)
        if origin:
            merged["originDevice"] = origin
        else:
            merged.pop("originDevice", None)
        by[e["key"]] = merged
    entries = sorted(by.values(), key=lambda x: x["updatedAt"], reverse=True)[:${MAX_SESSION_INDEX_ENTRIES}]
    tmp = path + "." + str(os.getpid()) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"version": ${SESSION_INDEX_VERSION}, "entries": entries}, fh, ensure_ascii=False)
    os.replace(tmp, path)
    sys.stdout.write(json.dumps(entries, ensure_ascii=False))
finally:
    try:
        os.rmdir(lock)
    except OSError:
        pass
`.trim()
  return [
    'mkdir -p "$HOME/.claude" 2>/dev/null',
    'command -v python3 >/dev/null 2>&1 || exit 0',
    `python3 -c ${shq(py)}`
  ].join('\n')
}

// 사건→폴더 지정 병합 스크립트 — 규칙은 caseSyncData.mergeCasePair와 동일해야 한다:
// updatedAt이 새로운 쪽이 이기고, records는 drafts가 같을 때만 옛 항목에서 보충.
function remoteCaseMergeCommand(): string {
  const py = `
import json, os, sys, time
path = os.path.expanduser("~/.claude/legal-terminal-cases.json")
REQUIRED = ("key", "drafts", "updatedAt")
def valid(entry):
    if not (isinstance(entry, dict) and all(isinstance(entry.get(k), str) for k in REQUIRED)):
        return False
    rec = entry.get("records")
    return rec is None or isinstance(rec, str)
def load():
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return []
    entries = data.get("entries") if isinstance(data, dict) else None
    return [e for e in entries if valid(e)] if isinstance(entries, list) else []
try:
    incoming = json.load(sys.stdin)
except Exception:
    incoming = []
if not isinstance(incoming, list):
    incoming = []
os.makedirs(os.path.dirname(path), exist_ok=True)
lock = path + ".lock"
locked = False
for _ in range(120):
    try:
        os.mkdir(lock)
        locked = True
        break
    except FileExistsError:
        try:
            if time.time() - os.stat(lock).st_mtime > 120:
                os.rmdir(lock)
                continue
        except OSError:
            pass
        time.sleep(0.05)
if not locked:
    sys.exit(1)
try:
    by = {e["key"]: e for e in load()}
    for e in incoming:
        if not valid(e):
            continue
        old = by.get(e["key"])
        if old is None:
            by[e["key"]] = e
            continue
        newer, older = (e, old) if e["updatedAt"] >= old["updatedAt"] else (old, e)
        merged = dict(newer)
        if not merged.get("records") and older.get("records") and older.get("drafts") == merged.get("drafts"):
            merged["records"] = older["records"]
        by[e["key"]] = merged
    entries = sorted(by.values(), key=lambda x: x["updatedAt"], reverse=True)[:${MAX_CASE_PAIRING_ENTRIES}]
    tmp = path + "." + str(os.getpid()) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"version": ${CASE_PAIRING_FILE_VERSION}, "entries": entries}, fh, ensure_ascii=False)
    os.replace(tmp, path)
    sys.stdout.write(json.dumps(entries, ensure_ascii=False))
finally:
    try:
        os.rmdir(lock)
    except OSError:
        pass
`.trim()
  return [
    'mkdir -p "$HOME/.claude" 2>/dev/null',
    'command -v python3 >/dev/null 2>&1 || exit 0',
    `python3 -c ${shq(py)}`
  ].join('\n')
}

// 푸시 항목을 stdin으로 보내고 병합된 원격 파일 전체를 배열로 받는다.
// 실패(오프라인·python3 없음·타임아웃)는 null — 항목 검증은 호출부에서 한다.
function execRemoteJsonExchange(
  ssh: SshConn,
  command: string,
  payload: unknown
): Promise<unknown[] | null> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(sshBin, [...buildSshArgs(ssh, { usage: 'oneshot' }), command], { windowsHide: true })
    } catch {
      resolve(null)
      return
    }
    const chunks: Buffer[] = []
    let outBytes = 0
    let settled = false
    const finish = (value: unknown[] | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      proc.kill()
      finish(null)
    }, REMOTE_INDEX_SYNC_TIMEOUT_MS)
    proc.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > MAX_REMOTE_INDEX_OUTPUT_BYTES) {
        proc.kill()
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    proc.stderr?.resume()
    proc.on('error', () => finish(null))
    proc.on('close', (code) => {
      const out = Buffer.concat(chunks).toString('utf8')
      if (code !== 0 || !out.trim()) {
        finish(null)
        return
      }
      try {
        const parsed = JSON.parse(out) as unknown
        finish(Array.isArray(parsed) ? parsed : null)
      } catch {
        finish(null)
      }
    })
    proc.stdin?.on('error', () => {
      /* python3 없음 등으로 원격이 먼저 종료하면 EPIPE — close에서 처리된다. */
    })
    proc.stdin?.end(JSON.stringify(payload))
  })
}

interface RemoteIndexSyncState {
  lastSyncAt: number
  inflight: Promise<void> | null
  pushTimer: NodeJS.Timeout | null
}

const remoteIndexSyncStates = new Map<string, RemoteIndexSyncState>()

function remoteIndexSyncState(ssh: SshConn): RemoteIndexSyncState {
  const key = remoteSourceKey(ssh)
  let state = remoteIndexSyncStates.get(key)
  if (!state) {
    state = { lastSyncAt: 0, inflight: null, pushTimer: null }
    remoteIndexSyncStates.set(key, state)
  }
  return state
}

async function findSshProfile(ssh: SshConn): Promise<SshProfile | undefined> {
  const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  return settings.sshProfiles?.find(
    (p) => p.host === ssh.host && p.user === ssh.user && (p.port ?? 22) === (ssh.port ?? 22)
  )
}

async function runRemoteIndexSync(ssh: SshConn): Promise<void> {
  const profile = await findSshProfile(ssh)
  await Promise.all([
    runRemoteSessionExchange(ssh, profile),
    runRemoteCaseExchange(ssh, profile)
  ])
}

async function runRemoteSessionExchange(ssh: SshConn, profile?: SshProfile): Promise<void> {
  const srcKey = remoteSourceKey(ssh)
  const local = await readSessionIndex()
  // 매번 이 소스의 전체 항목을 푸시한다 — 이전 푸시가 유실됐어도 다음 동기화가 복구한다.
  const push = local
    .filter((meta) => meta.sourceKey === srcKey)
    .map((meta) => toRemoteLocalForm(meta as unknown as SessionMetaRecord))
  const remoteEntries = (await execRemoteJsonExchange(ssh, remoteIndexMergeCommand(), push))?.filter(
    isSessionMetaRecord
  )
  if (!remoteEntries) return
  const conn: SshConn = {
    host: ssh.host,
    user: ssh.user,
    port: ssh.port,
    identityFile: ssh.identityFile
  }
  const pulled = remoteEntries
    .map((entry) =>
      fromRemoteLocalForm(entry, {
        sourceKey: srcKey,
        ssh: conn as unknown as Record<string, unknown>,
        profileId: profile?.id,
        sshLabel: profile?.label
      })
    )
    .filter((entry): entry is SessionMetaRecord => !!entry)
  if (!pulled.length) return
  // 풀 병합도 락 안에서 — remember와 동시에 돌 때 서로의 항목을 덮어쓰지 않게 한다.
  await withIndexLock(async () => {
    const current = await readIndexFile(sessionIndexPath())
    const { entries, changed } = mergeMetaEntries(current as unknown as SessionMetaRecord[], pulled)
    if (changed) await writeSessionIndex(entries as unknown as SessionMeta[])
  })
}

// 사건→폴더 지정도 같은 왕복으로 동기화한다. remote:<프로필id>:… 키 변환에
// 프로필 id가 필요하므로, 저장된 프로필이 없는 즉석 접속은 건너뛴다.
async function runRemoteCaseExchange(ssh: SshConn, profile?: SshProfile): Promise<void> {
  if (!profile?.id) return
  const local = await allCasePairingRecords()
  const push = local
    .map((rec) => toRemoteLocalCaseForm(rec, profile.id))
    .filter((rec): rec is CasePairingRecord => !!rec)
  const remoteEntries = await execRemoteJsonExchange(ssh, remoteCaseMergeCommand(), push)
  if (!remoteEntries) return
  const pulled = remoteEntries
    .filter(isCasePairingRecord)
    .map((rec) => fromRemoteLocalCaseForm(rec, profile.id))
    .filter((rec): rec is CasePairingRecord => !!rec)
  if (pulled.length) await mergeCasePairingRecords(pulled)
}

// TTL 안이면 재사용, 동시 호출은 한 번만 실행. 실패해도 다음 TTL에 재시도한다.
export function syncRemoteSessionIndex(
  ssh: SshConn,
  maxAgeMs = REMOTE_INDEX_SYNC_TTL_MS
): Promise<void> {
  const state = remoteIndexSyncState(ssh)
  if (state.inflight) return state.inflight
  if (Date.now() - state.lastSyncAt < maxAgeMs) return Promise.resolve()
  state.lastSyncAt = Date.now()
  state.inflight = runRemoteIndexSync(ssh)
    .catch(() => {
      /* 오프라인이면 다음 TTL에 재시도 — 로컬 인덱스만으로도 동작한다. */
    })
    .finally(() => {
      state.inflight = null
    })
  return state.inflight
}

// 메타 저장 직후의 잦은 왕복을 피하려고 몇 초 모아 1회 푸시한다.
function scheduleRemoteIndexPush(ssh: SshConn): void {
  const state = remoteIndexSyncState(ssh)
  if (state.pushTimer) clearTimeout(state.pushTimer)
  const conn: SshConn = {
    host: ssh.host,
    user: ssh.user,
    port: ssh.port,
    identityFile: ssh.identityFile
  }
  state.pushTimer = setTimeout(() => {
    state.pushTimer = null
    void syncRemoteSessionIndex(conn, 0)
  }, REMOTE_INDEX_PUSH_DEBOUNCE_MS)
  state.pushTimer.unref?.()
}

// 저장된 모든 SSH 프로필과 동기화 (사건 대시보드·작업일지 조회 시 배경 갱신용).
export async function syncAllRemoteSessionIndexes(
  maxAgeMs = REMOTE_INDEX_SYNC_TTL_MS
): Promise<void> {
  const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  await Promise.all(
    (settings.sshProfiles ?? []).map((p) => syncRemoteSessionIndex(p, maxAgeMs).catch(() => {}))
  )
}

function pairingKeyProfile(id: string): Promise<SshProfile | undefined> {
  if (!id.startsWith('remote:')) return Promise.resolve(undefined)
  const profileId = id.slice('remote:'.length).split(':')[0]
  if (!profileId) return Promise.resolve(undefined)
  return getSettings()
    .then((s) => s.sshProfiles?.find((p) => p.id === profileId))
    .catch(() => undefined)
}

// 원격 사건의 폴더 지정을 읽기 전에 그 호스트와 한 번 동기화한다(TTL 안이면 즉시 반환).
// 첫 조회가 호스트 응답을 오래 기다리지 않도록 timeoutMs에서 끊는다 — 동기화는 배경에서 계속된다.
export async function ensureRemoteCasePairingFresh(id: string, timeoutMs = 4000): Promise<void> {
  const profile = await pairingKeyProfile(id)
  if (!profile) return
  await Promise.race([
    syncRemoteSessionIndex(profile).catch(() => {}),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      timer.unref?.()
    })
  ])
}

// 폴더 지정 저장 직후 해당 호스트로 푸시를 예약한다 (case:setJsPairing IPC에서 호출).
export async function scheduleCasePairingPush(id: string): Promise<void> {
  const profile = await pairingKeyProfile(id)
  if (profile) scheduleRemoteIndexPush(profile)
}

const LOCAL_TRANSCRIPT_LIST_TTL_MS = 2_000
const MAX_PARSED_TRANSCRIPT_CACHE = 48
const localSessionFileCache = new Map<string, string>()
let localTranscriptListCache: { at: number; items: TranscriptRef[] } | null = null
let localTranscriptListInflight: Promise<TranscriptRef[]> | null = null

async function scanLocalTranscripts(): Promise<TranscriptRef[]> {
  let dirs
  try {
    dirs = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const projectDirs = dirs.filter((d) => d.isDirectory()).map((d) => join(projectsDir, d.name))
  const out: TranscriptRef[] = []
  await Promise.all(
    projectDirs.map(async (dir) => {
      let files: string[]
      try {
        files = await readdir(dir)
      } catch {
        return
      }
      const jsonls = files.filter((f) => f.endsWith('.jsonl'))
      await Promise.all(
        jsonls.map(async (f) => {
          const full = join(dir, f)
          try {
            const s = await stat(full)
            const sessionId = f.replace(/\.jsonl$/, '')
            localSessionFileCache.set(sessionId, full)
            out.push({ file: full, sessionId, mtime: s.mtimeMs })
          } catch {
            /* skip */
          }
        })
      )
    })
  )
  return out.sort((a, b) => b.mtime - a.mtime)
}

async function listTranscripts(opts?: { refresh?: boolean }): Promise<TranscriptRef[]> {
  if (!opts?.refresh && localTranscriptListCache && Date.now() - localTranscriptListCache.at < LOCAL_TRANSCRIPT_LIST_TTL_MS) {
    return localTranscriptListCache.items
  }
  if (localTranscriptListInflight) return localTranscriptListInflight
  localTranscriptListInflight = scanLocalTranscripts()
    .then((items) => {
      localTranscriptListCache = { at: Date.now(), items }
      return items
    })
    .finally(() => {
      localTranscriptListInflight = null
    })
  return localTranscriptListInflight
}

// 파일 앞부분만 읽어 cwd·제목 파싱 (transcript는 클 수 있음)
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

interface TranscriptRead {
  content: string
  mtime: number
  size: number
  truncated: boolean
}

const localTranscriptReadCache = new Map<string, { file: string; mtime: number; size: number; read: TranscriptRead; sourceStamp?: string }>()
const remoteTranscriptReadCache = new Map<string, { remotePath: string; mtimeRaw: string; sizeRaw: string; read: TranscriptRead }>()
const parsedSessionTranscriptCache = new Map<string, { mtime: number; size: number; transcript: SessionTranscript }>()

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_PARSED_TRANSCRIPT_CACHE): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function sshCacheKey(ssh?: SshConn): string {
  return ssh ? `${ssh.user}@${ssh.host}:${ssh.port ?? 22}:${ssh.identityFile ?? ''}` : 'local'
}

async function execSessionSsh(
  ssh: SshConn,
  script: string,
  timeoutMs: number,
  maxBuffer: number
): Promise<string | null> {
  if (typeof execPooledSsh === 'function') {
    const pooled = await execPooledSsh(ssh, script, { timeoutMs, maxOutputBytes: maxBuffer })
    if (pooled) return pooled.code === 0 ? pooled.stdout : null
  }
  return await new Promise((resolve) => {
    execFile(
      sshBin,
      [...buildSshArgs(ssh, { usage: 'oneshot' }), script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer },
      (err, stdout) => resolve(err ? null : stdout)
    )
  })
}

async function readTail(
  file: string, bytes = MAX_SESSION_TRANSCRIPT_BYTES, preStated?: { size: number; mtimeMs: number },
  sourceStamp?: string
): Promise<TranscriptRead> {
  const s = preStated ?? await stat(file)
  const length = Math.min(s.size, bytes)
  const start = Math.max(0, s.size - length)
  const flags = sourceStamp ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : 'r'
  const fh = await open(file, flags)
  try {
    if (sourceStamp && antigravityStamp(file, await fh.stat()) !== sourceStamp) {
      throw new Error('세션 기록의 파일이 변경되었습니다.')
    }
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, start)
    return {
      content: buf.subarray(0, bytesRead).toString('utf8'),
      mtime: s.mtimeMs,
      size: s.size,
      truncated: start > 0
    }
  } finally {
    await fh.close()
  }
}

async function listRemoteTranscriptHeads(ssh: SshConn, bytes = 32768): Promise<TranscriptHead[]> {
  const script = `
root="$HOME/.claude/projects"
[ -d "$root" ] || exit 0
find "$root" -type f -name '*.jsonl' -print 2>/dev/null | while IFS= read -r f; do
  m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)
  id=\${f##*/}
  id=\${id%.jsonl}
  printf '%s\\t%s\\t%s\\n' "$m" "$id" "$f"
done | sort -rn | head -${REMOTE_TRANSCRIPT_SCAN_LIMIT} | while IFS="$(printf '\\t')" read -r m id f; do
  b64=$(head -c ${bytes} "$f" | base64 | tr -d '\\n\\r')
  printf '%s\\t%s\\t%s\\n' "$m" "$id" "$b64"
done
`.trim()
  const stdout = await execSessionSsh(ssh, script, 25000, 64 * 1024 * 1024)
  if (!stdout) return []
  const out: TranscriptHead[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw.trim()) continue
    const [mtimeRaw, sessionId, b64] = raw.split('\t')
    if (!sessionId || !b64) continue
    const mtime = Number(mtimeRaw) * 1000
    try {
      out.push({
        sessionId,
        mtime: Number.isFinite(mtime) ? mtime : 0,
        head: Buffer.from(b64, 'base64').toString('utf8')
      })
    } catch {
      /* skip malformed line */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

async function readRemoteTranscript(ssh: SshConn, sessionId: string): Promise<TranscriptRead | null> {
  if (!safeSessionId(sessionId)) return null
  const cacheKey = `${sshCacheKey(ssh)}:${sessionId}`
  const cached = remoteTranscriptReadCache.get(cacheKey)
  const script = `
sid=${shq(sessionId)}
cached_f=${shq(cached?.remotePath ?? '')}
cached_m=${shq(cached?.mtimeRaw ?? '')}
cached_s=${shq(cached?.sizeRaw ?? '')}
root="$HOME/.claude/projects"
[ -d "$root" ] || exit 0
if [ -n "$cached_f" ] && [ -f "$cached_f" ]; then
  f="$cached_f"
else
  f=$(find "$root" -type f -name "$sid.jsonl" -print -quit 2>/dev/null)
fi
[ -n "$f" ] || exit 0
size=$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]')
size=\${size:-0}
m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)
if [ -n "$cached_f" ] && [ "$f" = "$cached_f" ] && [ "$m" = "$cached_m" ] && [ "$size" = "$cached_s" ]; then
  printf 'U\\n'
  exit 0
fi
if [ "$size" -gt ${MAX_SESSION_TRANSCRIPT_BYTES} ]; then
  printf '1\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  tail -c ${MAX_SESSION_TRANSCRIPT_BYTES} "$f" | base64 | tr -d '\\n\\r'
else
  printf '0\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  cat "$f" | base64 | tr -d '\\n\\r'
fi
printf '\\n'
`.trim()
  const stdout = await execSessionSsh(ssh, script, 20000, MAX_REMOTE_TRANSCRIPT_BUFFER)
  if (!stdout || !stdout.trim()) return null
  const trimmed = stdout.trim()
  if (trimmed === 'U' && cached) return cached.read
  const [truncatedRaw, mtimeRaw, sizeRaw, pathB64, b64] = trimmed.split('\t')
  if (!b64) return null
  const mtime = Number(mtimeRaw) * 1000
  const size = Number(sizeRaw)
  try {
    const remotePath = pathB64 ? Buffer.from(pathB64, 'base64').toString('utf8') : (cached?.remotePath ?? '')
    const read: TranscriptRead = {
      content: Buffer.from(b64, 'base64').toString('utf8'),
      mtime: Number.isFinite(mtime) ? mtime : 0,
      size: Number.isFinite(size) ? size : 0,
      truncated: truncatedRaw === '1'
    }
    if (remotePath) {
      setBoundedCache(remoteTranscriptReadCache, cacheKey, { remotePath, mtimeRaw, sizeRaw, read })
    }
    return read
  } catch {
    return null
  }
}

function extractTranscriptText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const record = recordValue(block)
      if (!record) return ''
      const type = typeof record.type === 'string' ? record.type : ''
      if (type !== 'text') return ''
      return typeof record.text === 'string' ? record.text : ''
    })
    .filter((text) => text.trim().length > 0)
    .join('\n')
}

function parseTranscriptMessages(
  content: string,
  sessionId: string
): { messages: SessionTranscriptMessage[]; model?: string } {
  const messages: SessionTranscriptMessage[] = []
  let model: string | undefined
  let lineIndex = 0
  for (const line of content.split('\n')) {
    lineIndex += 1
    if (!line.trim() || !line.includes('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    // API request blobs embed past messages but are not conversation entries.
    if (entry.type !== 'user' && entry.type !== 'assistant') continue
    if (entry.isMeta === true || entry.isSidechain === true) continue
    const message = recordValue(entry.message)
    const roleValue = typeof message?.role === 'string' ? message.role : entry.type
    const role = roleValue === 'user' || roleValue === 'assistant' ? roleValue : undefined
    if (!role || !message) continue
    if (role === 'assistant') model = typeof message.model === 'string' ? message.model : model
    const text = extractTranscriptText(message.content).trim()
    const visibleText = role === 'user'
      ? cleanUserInstruction(text, true) ?? (text.includes('[legal-terminal attachments]') ? '[첨부 자료]' : undefined)
      : text
    if (!visibleText) continue
    const timestamp = typeof entry.timestamp === 'number'
      ? entry.timestamp
      : typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
    messages.push({
      id: typeof entry.uuid === 'string' && entry.uuid
        ? entry.uuid
        : `${sessionId}-history-${lineIndex}`,
      role,
      text: clipTranscriptText(visibleText),
      ...(Number.isFinite(timestamp) ? { timestamp } : {})
    })
  }
  return { messages: messages.slice(-MAX_SESSION_HISTORY_MESSAGES), model }
}

const antigravityRoots = ['antigravity-cli', 'antigravity'].map(name => join(homedir(), '.gemini', name, 'brain'))

type AntigravityRef = TranscriptRef & { info: import('fs').Stats; sourceStamp: string }

function antigravityStamp(file: string, info: import('fs').Stats): string | undefined {
  if (!info.isFile() || info.nlink !== 1) return
  return [relative(homedir(), file), info.dev, info.ino, info.size, info.ctimeMs].join(':')
}

// One local identity per ID. Never combine the full log from one root with a preview from another.
async function localAntigravityRef(sessionId: string): Promise<AntigravityRef | undefined> {
  if (!safeSessionId(sessionId) || sessionId.startsWith('.')) return
  let result: AntigravityRef | undefined
  for (const root of antigravityRoots) {
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = join(root, sessionId, '.system_generated', 'logs', name)
      try {
        const info = await lstat(file)
        const sourceStamp = antigravityStamp(file, info)
        if (result || !sourceStamp || await realpath(file) !== join(await realpath(homedir()), relative(homedir(), file))) return
        result = { sessionId, file, mtime: info.mtimeMs, info, sourceStamp }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
    }
  }
  return result
}

function unquoteToolArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim() || undefined
    } catch {
      /* keep raw string */
    }
  }
  return trimmed
}

function isInternalAntigravityPath(filePath: string): boolean {
  return /[\\/]\.gemini[\\/]antigravity(?:-cli)?[\\/]brain[\\/]/i.test(filePath)
}

function extractAntigravityUserText(raw: string): string | undefined {
  const requestMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw)
  const inner = requestMatch
    ? requestMatch[1]
    : raw
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
        .replace(/<\/?USER_REQUEST>/gi, '')
  return (
    cleanUserInstruction(inner, true) ??
    (inner.includes('[legal-terminal attachments]') ? '[첨부 자료]' : undefined)
  )
}

export function parseAntigravityTranscriptMessages(
  content: string,
  sessionId: string
): { messages: SessionTranscriptMessage[]; model?: string; files?: { path: string; kind: 'write' | 'edit' }[] } {
  const messages: SessionTranscriptMessage[] = []
  const fileMap = new Map<string, { path: string; kind: 'write' | 'edit' }>()
  let model: string | undefined
  let lineIndex = 0
  for (const line of content.split('\n')) {
    lineIndex += 1
    if (!line.trim() || !line.includes('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof entry.type === 'string' ? entry.type : ''
    const stepKey = typeof entry.step_index === 'number' ? String(entry.step_index) : String(lineIndex)
    const timestamp =
      typeof entry.created_at === 'number'
        ? entry.created_at
        : typeof entry.created_at === 'string'
          ? Date.parse(entry.created_at)
          : NaN

    if (type === 'USER_INPUT' && typeof entry.content === 'string') {
      const visibleText = extractAntigravityUserText(entry.content)
      if (!visibleText) continue
      messages.push({
        id: `${sessionId}-ag-${stepKey}`,
        role: 'user',
        text: clipTranscriptText(visibleText),
        ...(Number.isFinite(timestamp) ? { timestamp } : {})
      })
      continue
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof entry.model === 'string' && entry.model) model = entry.model
      if (Array.isArray(entry.tool_calls)) {
        for (const rawCall of entry.tool_calls) {
          const call = recordValue(rawCall)
          const name = typeof call?.name === 'string' ? call.name : ''
          if (name !== 'write_file' && name !== 'edit_file') continue
          const args = recordValue(call?.args)
          const targetPath = unquoteToolArg(args?.Path ?? args?.path)
          if (!targetPath || isInternalAntigravityPath(targetPath)) continue
          const kind: 'write' | 'edit' = name === 'write_file' ? 'write' : 'edit'
          if (!fileMap.has(targetPath) && fileMap.size >= 30) continue
          fileMap.set(targetPath, { path: targetPath, kind })
        }
      }
      if (typeof entry.content === 'string') {
        const text = entry.content.trim()
        if (!text) continue
        messages.push({
          id: `${sessionId}-ag-${stepKey}`,
          role: 'assistant',
          text: clipTranscriptText(text),
          ...(Number.isFinite(timestamp) ? { timestamp } : {})
        })
      }
    }
  }
  const files = [...fileMap.values()]
  return {
    messages: messages.slice(-MAX_SESSION_HISTORY_MESSAGES),
    model,
    ...(files.length > 0 ? { files } : {})
  }
}

async function readRemoteAntigravityTranscript(ssh: SshConn, sessionId: string): Promise<TranscriptRead | null> {
  if (!safeSessionId(sessionId)) return null
  const cacheKey = `antigravity:${sshCacheKey(ssh)}:${sessionId}`
  const cached = remoteTranscriptReadCache.get(cacheKey)
  const pyFilter = [
    'import base64, json, sys',
    'path = sys.argv[1]',
    'out = []',
    'file_entries = []',
    'seen_files = set()',
    'with open(path, "r", encoding="utf-8", errors="replace") as fh:',
    '    for line in fh:',
    '        if not line.strip() or "{" not in line: continue',
    '        try: d = json.loads(line)',
    '        except Exception: continue',
    '        t = d.get("type")',
    '        if t == "USER_INPUT" and isinstance(d.get("content"), str):',
    '            out.append({"step_index": d.get("step_index"), "type": t, "created_at": d.get("created_at"), "content": d["content"][-120000:]})',
    '        elif t == "PLANNER_RESPONSE":',
    '            tcs = []',
    '            for tc in (d.get("tool_calls") or []):',
    '                if isinstance(tc, dict) and tc.get("name") in ("write_file", "edit_file"):',
    '                    args = tc.get("args") or {}',
    '                    p = args.get("Path") or args.get("path")',
    '                    if isinstance(p, str) and p.strip():',
    '                        tcs.append({"name": tc["name"], "args": {"Path": p}})',
    '            content = d.get("content") if isinstance(d.get("content"), str) and d.get("content").strip() else None',
    '            if content:',
    '                item = {"step_index": d.get("step_index"), "type": t, "created_at": d.get("created_at"), "model": d.get("model"), "content": content[:40000]}',
    '                if tcs: item["tool_calls"] = tcs',
    '                out.append(item)',
    '            elif tcs:',
    '                for tc in tcs:',
    '                    p = tc["args"]["Path"]',
    '                    if p not in seen_files and len(seen_files) < 30:',
    '                        seen_files.add(p)',
    '                        file_entries.append({"step_index": d.get("step_index"), "type": t, "model": d.get("model"), "tool_calls": [tc]})',
    'payload = "\\n".join(json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in (file_entries + out[-100:]))',
    'sys.stdout.write(base64.b64encode(payload.encode("utf-8")).decode("ascii"))'
  ].join('\n')
  const script = `
sid=${shq(sessionId)}
cached_f=${shq(cached?.remotePath ?? '')}
cached_m=${shq(cached?.mtimeRaw ?? '')}
cached_s=${shq(cached?.sizeRaw ?? '')}
f=''
if [ -n "$cached_f" ] && [ -f "$cached_f" ]; then
  f="$cached_f"
else
  for cand in \
    "$HOME/.gemini/antigravity-cli/brain/$sid/.system_generated/logs/transcript_full.jsonl" \
    "$HOME/.gemini/antigravity/brain/$sid/.system_generated/logs/transcript_full.jsonl" \
    "$HOME/.gemini/antigravity-cli/brain/$sid/.system_generated/logs/transcript.jsonl" \
    "$HOME/.gemini/antigravity/brain/$sid/.system_generated/logs/transcript.jsonl"; do
    if [ -f "$cand" ]; then
      f="$cand"
      break
    fi
  done
fi
[ -n "$f" ] || exit 0
size=$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]')
size=\${size:-0}
m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)
if [ -n "$cached_f" ] && [ "$f" = "$cached_f" ] && [ "$m" = "$cached_m" ] && [ "$size" = "$cached_s" ]; then
  printf 'U\\n'
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  printf '0\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  python3 -c ${shq(pyFilter)} "$f" 2>/dev/null
elif [ "$size" -gt ${MAX_SESSION_TRANSCRIPT_BYTES} ]; then
  printf '1\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  tail -c ${MAX_SESSION_TRANSCRIPT_BYTES} "$f" | base64 | tr -d '\\n\\r'
else
  printf '0\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  cat "$f" | base64 | tr -d '\\n\\r'
fi
printf '\\n'
`.trim()
  const stdout = await execSessionSsh(ssh, script, 20000, MAX_REMOTE_TRANSCRIPT_BUFFER)
  if (!stdout || !stdout.trim()) return null
  const trimmed = stdout.trim()
  if (trimmed === 'U' && cached) return cached.read
  const [truncatedRaw, mtimeRaw, sizeRaw, pathB64, b64] = trimmed.split('\t')
  if (b64 === undefined) return null
  const mtime = Number(mtimeRaw) * 1000
  const size = Number(sizeRaw)
  try {
    const remotePath = pathB64 ? Buffer.from(pathB64, 'base64').toString('utf8') : (cached?.remotePath ?? '')
    const read: TranscriptRead = {
      content: b64 ? Buffer.from(b64, 'base64').toString('utf8') : '',
      mtime: Number.isFinite(mtime) ? mtime : 0,
      size: Number.isFinite(size) ? size : 0,
      truncated: truncatedRaw === '1'
    }
    if (remotePath) {
      setBoundedCache(remoteTranscriptReadCache, cacheKey, { remotePath, mtimeRaw, sizeRaw, read })
    }
    return read
  } catch {
    return null
  }
}

async function readLocalAntigravityTranscript(sessionId: string): Promise<TranscriptRead | null> {
  const ref = await localAntigravityRef(sessionId)
  if (!ref) return null
  const cacheKey = `antigravity:${sessionId}`
  const cached = localTranscriptReadCache.get(cacheKey)
  if (cached?.sourceStamp === ref.sourceStamp && cached.mtime === ref.mtime) return cached.read
  const read = await readTail(ref.file, MAX_SESSION_TRANSCRIPT_BYTES, ref.info, ref.sourceStamp)
  // The parsed cache otherwise only compares size and mtime, which can match across copies.
  parsedSessionTranscriptCache.delete(`antigravity:local:${sessionId}`)
  setBoundedCache(localTranscriptReadCache, cacheKey, {
    file: ref.file, mtime: ref.mtime, size: ref.info.size, sourceStamp: ref.sourceStamp, read
  })
  return read
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const record = recordValue(block)
      if (!record) return ''
      const type = typeof record.type === 'string' ? record.type : ''
      if (type !== 'input_text' && type !== 'output_text' && type !== 'text') return ''
      return typeof record.text === 'string' ? record.text : ''
    })
    .filter((text) => text.trim().length > 0)
    .join('\n')
}

function isCodexBootstrapUserMessage(raw: string): boolean {
  if (/<legal-terminal-user-request>/i.test(raw)) return false
  const trimmed = raw.trimStart()
  return (
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('<recommended_plugins>') ||
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<collaboration_mode>') ||
    trimmed.startsWith('<INSTRUCTIONS>')
  )
}

export function parseCodexTranscriptMessages(
  content: string,
  sessionId: string
): { messages: SessionTranscriptMessage[]; model?: string } {
  const messages: SessionTranscriptMessage[] = []
  let model: string | undefined
  let lineIndex = 0
  for (const line of content.split('\n')) {
    lineIndex += 1
    if (!line.trim() || !line.includes('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof entry.type === 'string' ? entry.type : ''
    if (type === 'turn_context') {
      const payload = recordValue(entry.payload)
      if (typeof payload?.model === 'string' && payload.model) model = payload.model
      continue
    }
    if (type !== 'response_item') continue
    const payload = recordValue(entry.payload)
    if (!payload || payload.type !== 'message') continue
    const role = payload.role === 'user' || payload.role === 'assistant' ? payload.role : undefined
    if (!role) continue
    const text = extractCodexMessageText(payload.content).trim()
    if (!text) continue
    if (role === 'user' && isCodexBootstrapUserMessage(text)) continue
    const visibleText =
      role === 'user'
        ? cleanUserInstruction(text, true) ?? (text.includes('[legal-terminal attachments]') ? '[첨부 자료]' : undefined)
        : text
    if (!visibleText) continue
    const timestamp =
      typeof entry.timestamp === 'number'
        ? entry.timestamp
        : typeof entry.timestamp === 'string'
          ? Date.parse(entry.timestamp)
          : NaN
    messages.push({
      id: typeof payload.id === 'string' && payload.id ? payload.id : `${sessionId}-codex-${lineIndex}`,
      role,
      text: clipTranscriptText(visibleText),
      ...(Number.isFinite(timestamp) ? { timestamp } : {})
    })
  }
  return { messages: messages.slice(-MAX_SESSION_HISTORY_MESSAGES), model }
}

// Visit filenames only. Recovering an old index entry must never open other Codex chats.
async function visitCodexFiles(visit: (name: string, file: string) => boolean): Promise<void> {
  const root = join(homedir(), '.codex', 'sessions')
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > 4) return false
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith('.jsonl') && visit(ent.name, join(dir, ent.name))) return true
    }
    for (const ent of entries) {
      if (ent.isDirectory() && await walk(join(dir, ent.name), depth + 1)) return true
    }
    return false
  }
  await walk(root, 0)
}

async function findLocalCodexTranscriptFile(sessionId: string, requireUnique = false): Promise<string | undefined> {
  let candidate: string | undefined
  const suffix = '-'+sessionId+'.jsonl'
  const exact = sessionId+'.jsonl'
  await visitCodexFiles((name, file) => {
    if (name !== exact && !name.endsWith(suffix)) return false
    if (candidate) throw new Error('세션 기록이 중복됩니다.')
    candidate = file
    return !requireUnique
  })
  return candidate
}

// Only classify provider-less, locally indexed sessions not already matched by a transcript scan.
// Preserve the original index, and refuse ambiguous filenames. No title or cwd heuristics.
async function recoverCodexProvider(entries: SessionMeta[], scans: WorkLogScanSource[]): Promise<void> {
  const scanned = new Set(scans.find(s => s.sourceKey === 'local')?.sessions.map(s => s.sessionId))
  const candidates = new Map(entries.filter(e =>
    e.sourceKey === 'local' && !e.provider && !e.ssh && !e.sshLabel && !e.profileId &&
    safeSessionId(e.sessionId) && !scanned.has(e.sessionId)
  ).map(e => [e.sessionId, e]))
  if (!candidates.size) return
  const matches = new Map<string, number>()
  await visitCodexFiles(name => {
    const id = name.slice(0, -6).replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, '')
    if (candidates.has(id)) matches.set(id, (matches.get(id) ?? 0) + 1)
    return false
  })
  for (const [id, entry] of candidates) if (matches.get(id) === 1) entry.provider = 'codex'
}

// Billing reads accept only a session ID and a saved source. No caller-supplied path or SSH command.
export async function findAdvisorySessionFile(provider: TimeProvider, id: string): Promise<string | undefined> {
  if (!safeSessionId(id) || id.startsWith('.')) return
  if (provider === 'codex') return findLocalCodexTranscriptFile(id, true)
  if (provider === 'antigravity') return (await localAntigravityRef(id))?.file
  if (provider !== 'claude') return
  const refs = (await listTranscripts()).filter(ref => ref.sessionId === id)
  return refs.length === 1 ? refs[0].file : undefined
}

export async function readRemoteAdvisoryTiming(source: string, provider: TimeProvider, id: string, discover = false): Promise<unknown> {
  if (!safeSessionId(id) || !/^profile:[A-Za-z0-9._-]{1,160}$/.test(source)) return null
  const profiles = ((await getSettings()).sshProfiles ?? []).filter(p => p.id === source.slice(8))
  if (profiles.length !== 1 || !/^[^\s@-][^\s@]*$/.test(profiles[0].user) || !profiles[0].host) return null
  const raw = await execSessionSsh(profiles[0], remoteTimingScript(provider, id, discover), 30000, 3 * 1024 * 1024)
  return raw ? JSON.parse(raw) : null
}

async function readLocalCodexTranscript(sessionId: string): Promise<TranscriptRead | null> {
  if (!safeSessionId(sessionId)) return null
  const cacheKey = `codex:${sessionId}`
  let file = localSessionFileCache.get(cacheKey)
  let fileStat: { size: number; mtimeMs: number } | undefined
  if (file) {
    try {
      fileStat = await stat(file)
    } catch {
      localSessionFileCache.delete(cacheKey)
      file = undefined
    }
  }
  if (!file) {
    file = await findLocalCodexTranscriptFile(sessionId)
    if (!file) return null
    fileStat = await stat(file).catch(() => undefined)
  }
  if (!fileStat) return null
  setBoundedCache(localSessionFileCache, cacheKey, file, 256)
  const cached = localTranscriptReadCache.get(cacheKey)
  if (cached && cached.file === file && cached.mtime === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.read
  }
  const read = await readTail(file, MAX_SESSION_TRANSCRIPT_BYTES, fileStat)
  setBoundedCache(localTranscriptReadCache, cacheKey, {
    file,
    mtime: fileStat.mtimeMs,
    size: fileStat.size,
    read
  })
  return read
}

async function readRemoteCodexTranscript(ssh: SshConn, sessionId: string): Promise<TranscriptRead | null> {
  if (!safeSessionId(sessionId)) return null
  const cacheKey = `codex:${sshCacheKey(ssh)}:${sessionId}`
  const cached = remoteTranscriptReadCache.get(cacheKey)
  const pyFilter = [
    'import base64, json, sys',
    'path = sys.argv[1]',
    'out = []',
    'model_entry = None',
    'with open(path, "r", encoding="utf-8", errors="replace") as fh:',
    '    for line in fh:',
    '        if not line.strip() or "{" not in line: continue',
    '        try: d = json.loads(line)',
    '        except Exception: continue',
    '        t = d.get("type")',
    '        if t == "turn_context":',
    '            pl = d.get("payload") or {}',
    '            m = pl.get("model")',
    '            if isinstance(m, str) and m:',
    '                model_entry = {"type": "turn_context", "payload": {"model": m}}',
    '        elif t == "response_item":',
    '            pl = d.get("payload") or {}',
    '            if pl.get("type") != "message": continue',
    '            role = pl.get("role")',
    '            if role not in ("user", "assistant"): continue',
    '            parts = []',
    '            for blk in (pl.get("content") or []):',
    '                if isinstance(blk, dict) and blk.get("type") in ("input_text", "output_text", "text") and isinstance(blk.get("text"), str):',
    '                    parts.append(blk["text"])',
    '            txt = "\\n".join(p for p in parts if p.strip()).strip()',
    '            if not txt: continue',
    '            limit = 120000 if role == "user" else 40000',
    '            clipped = txt[-limit:] if role == "user" else txt[:limit]',
    '            out.append({"type": "response_item", "timestamp": d.get("timestamp"), "payload": {"type": "message", "id": pl.get("id"), "role": role, "content": [{"type": "text", "text": clipped}]}})',
    'items = ([model_entry] if model_entry else []) + out[-100:]',
    'payload = "\\n".join(json.dumps(x, ensure_ascii=False, separators=(",", ":")) for x in items)',
    'sys.stdout.write(base64.b64encode(payload.encode("utf-8")).decode("ascii"))'
  ].join('\n')
  const script = `
sid=${shq(sessionId)}
cached_f=${shq(cached?.remotePath ?? '')}
cached_m=${shq(cached?.mtimeRaw ?? '')}
cached_s=${shq(cached?.sizeRaw ?? '')}
root="$HOME/.codex/sessions"
[ -d "$root" ] || exit 0
if [ -n "$cached_f" ] && [ -f "$cached_f" ]; then
  f="$cached_f"
else
  f=$(find "$root" -type f \\( -name "*-$sid.jsonl" -o -name "$sid.jsonl" \\) -print -quit 2>/dev/null)
fi
[ -n "$f" ] || exit 0
size=$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]')
size=\${size:-0}
m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)
if [ -n "$cached_f" ] && [ "$f" = "$cached_f" ] && [ "$m" = "$cached_m" ] && [ "$size" = "$cached_s" ]; then
  printf 'U\\n'
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  printf '0\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  python3 -c ${shq(pyFilter)} "$f" 2>/dev/null
elif [ "$size" -gt ${MAX_SESSION_TRANSCRIPT_BYTES} ]; then
  printf '1\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  tail -c ${MAX_SESSION_TRANSCRIPT_BYTES} "$f" | base64 | tr -d '\\n\\r'
else
  printf '0\\t%s\\t%s\\t%s\\t' "$m" "$size" "$(printf '%s' "$f" | base64 | tr -d '\\n\\r')"
  cat "$f" | base64 | tr -d '\\n\\r'
fi
printf '\\n'
`.trim()
  const stdout = await execSessionSsh(ssh, script, 20000, MAX_REMOTE_TRANSCRIPT_BUFFER)
  if (!stdout || !stdout.trim()) return null
  const trimmed = stdout.trim()
  if (trimmed === 'U' && cached) return cached.read
  const [truncatedRaw, mtimeRaw, sizeRaw, pathB64, b64] = trimmed.split('\t')
  if (b64 === undefined) return null
  const mtime = Number(mtimeRaw) * 1000
  const size = Number(sizeRaw)
  try {
    const remotePath = pathB64 ? Buffer.from(pathB64, 'base64').toString('utf8') : (cached?.remotePath ?? '')
    const read: TranscriptRead = {
      content: b64 ? Buffer.from(b64, 'base64').toString('utf8') : '',
      mtime: Number.isFinite(mtime) ? mtime : 0,
      size: Number.isFinite(size) ? size : 0,
      truncated: truncatedRaw === '1'
    }
    if (remotePath) {
      setBoundedCache(remoteTranscriptReadCache, cacheKey, { remotePath, mtimeRaw, sizeRaw, read })
    }
    return read
  } catch {
    return null
  }
}

export async function readSessionTranscript(
  sessionId: string,
  ssh?: SshConn,
  provider: SessionTranscriptProvider = 'claude'
): Promise<SessionTranscript | null> {
  if (!sessionId || !safeSessionId(sessionId)) return null
  const transcript =
    provider === 'antigravity'
      ? ssh
        ? await readRemoteAntigravityTranscript(ssh, sessionId)
        : await readLocalAntigravityTranscript(sessionId)
      : provider === 'codex'
        ? ssh
          ? await readRemoteCodexTranscript(ssh, sessionId)
          : await readLocalCodexTranscript(sessionId)
        : await readTranscript(sessionId, ssh)
  if (!transcript) return null
  const cacheKey = `${provider}:${sshCacheKey(ssh)}:${sessionId}`
  const cached = parsedSessionTranscriptCache.get(cacheKey)
  if (cached && cached.mtime === transcript.mtime && cached.size === transcript.size) {
    return cached.transcript
  }
  const parsed: SessionTranscript = {
    sessionId,
    ...(provider === 'antigravity'
      ? parseAntigravityTranscriptMessages(transcript.content, sessionId)
      : provider === 'codex'
        ? parseCodexTranscriptMessages(transcript.content, sessionId)
        : parseTranscriptMessages(transcript.content, sessionId)),
    mtime: transcript.mtime,
    truncated: transcript.truncated
  }
  setBoundedCache(parsedSessionTranscriptCache, cacheKey, {
    mtime: transcript.mtime,
    size: transcript.size,
    transcript: parsed
  })
  return parsed
}

async function readTranscript(sessionId: string, ssh?: SshConn): Promise<TranscriptRead | null> {
  if (!safeSessionId(sessionId)) return null
  if (ssh) return readRemoteTranscript(ssh, sessionId)
  let file = localSessionFileCache.get(sessionId)
  let fileStat: { size: number; mtimeMs: number } | undefined
  if (file) {
    try {
      fileStat = await stat(file)
    } catch {
      localSessionFileCache.delete(sessionId)
      file = undefined
    }
  }
  if (!file) {
    const ref = (await listTranscripts()).find((item) => item.sessionId === sessionId)
    if (!ref) return null
    file = ref.file
    fileStat = await stat(file).catch(() => undefined)
  }
  if (!fileStat) return null
  const cached = localTranscriptReadCache.get(sessionId)
  if (cached && cached.file === file && cached.mtime === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.read
  }
  const read = await readTail(file, MAX_SESSION_TRANSCRIPT_BYTES, fileStat)
  setBoundedCache(localTranscriptReadCache, sessionId, {
    file,
    mtime: fileStat.mtimeMs,
    size: fileStat.size,
    read
  })
  return read
}

export async function readSessionTokenUsage(
  sessionId: string,
  ssh?: SshConn
): Promise<TranscriptTokenUsage | undefined> {
  const transcript = await readTranscript(sessionId, ssh)
  return transcript ? tokenUsageFromTranscript(transcript.content, transcript.mtime) : undefined
}

const TITLE_MAX_CHARS = 48

function truncateTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= TITLE_MAX_CHARS) return oneLine
  return `${oneLine.slice(0, TITLE_MAX_CHARS)}…`
}

// 첫 사용자 메시지에서 제목 후보 추출. 내부 태그·명령 래퍼·fork 프리앰블은
// 건너뛰거나(undefined) 정리해서, "<local-command-caveat>…" 같은 원문이 제목이 되지 않게 한다.
function userTitleCandidate(raw: string): string | undefined {
  const text = cleanUserInstruction(raw)
  return text ? truncateTitle(text) : undefined
}

function transcriptEntryUserText(d: Record<string, unknown>): string | undefined {
  const m = d.message as { content?: unknown } | undefined
  const c = m?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c))
    return c
      .filter((x) => x && typeof x === 'object' && (x as { type?: string }).type === 'text')
      .map((x) => (x as { text?: string }).text ?? '')
      .join(' ')
  return undefined
}

function parseHead(content: string): ParsedHead {
  let cwd: string | undefined
  let aiTitle: string | undefined
  let fallbackTitle: string | undefined
  for (const line of content.split('\n')) {
    if (!line.trim() || !line.includes('{')) continue
    let d: Record<string, unknown>
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (!cwd && typeof d.cwd === 'string') cwd = d.cwd
    if (d.type === 'ai-title' && typeof d.aiTitle === 'string') aiTitle = d.aiTitle
    if (!fallbackTitle && d.type === 'user' && d.isMeta !== true) {
      const text = transcriptEntryUserText(d)
      if (text) fallbackTitle = userTitleCandidate(text)
    }
  }
  return { cwd, aiTitle, fallbackTitle, title: aiTitle || fallbackTitle }
}

// 주어진 cwd의 모든 과거 claude 세션 목록 (최신순). 제목·시각 포함.
const LOCAL_LAST_PROMPT_TAIL_BYTES = 131_072
const localLastPromptCache = new Map<string, { mtime: number; lastPromptAt?: number }>()

async function readLocalLastPromptAt(file: string, mtime: number, head: string): Promise<number | undefined> {
  const cached = localLastPromptCache.get(file)
  if (cached && cached.mtime === mtime) return cached.lastPromptAt
  let lastPromptAt: number | undefined
  try {
    const tail = await readTail(file, LOCAL_LAST_PROMPT_TAIL_BYTES)
    lastPromptAt = lastPromptAtFromTranscript(tail.content)
  } catch {
    lastPromptAt = undefined
  }
  if (!lastPromptAt) lastPromptAt = lastPromptAtFromTranscript(head)
  localLastPromptCache.set(file, { mtime, lastPromptAt })
  if (localLastPromptCache.size > 1500) {
    const oldest = localLastPromptCache.keys().next().value
    if (oldest) localLastPromptCache.delete(oldest)
  }
  return lastPromptAt
}

export async function listSessions(
  cwd: string,
  limit = 40,
  ssh?: SshConn,
  context?: SessionSearchContext
): Promise<SessionListEntry[]> {
  // 목록을 열 때 원격 인덱스와 동기화해, 다른 기기가 기록한 제목·사건 연결·요약을 먼저 당겨온다.
  // transcript 헤더 스캔과 병렬이라 추가 대기는 거의 없다. 인덱스는 동기화 후에 읽는다.
  const remoteHeads = ssh
    ? await Promise.all([listRemoteTranscriptHeads(ssh), syncRemoteSessionIndex(ssh), loadRemoteWorkLogCache()]).then(
        ([heads]) => heads
      )
    : []
  const indexed = await readSessionIndex()
  const cwdAliases = ssh ? await remoteCwdAliases(ssh, cwd) : await localCwdAliases(cwd)
  const indexedByKey = new Map(
    indexed.filter((meta) => sameSource(meta, ssh)).map((meta) => [meta.sessionId, meta])
  )
  const out: SessionListEntry[] = []
  const seen = new Set<string>()
  const hidden = new Set<string>()
  const push = (entry: SessionListEntry): void => {
    if (seen.has(entry.sessionId) || out.length >= limit) return
    seen.add(entry.sessionId)
    out.push(entry)
  }

  if (ssh) {
    const cachedScanPromptBySession = new Map<string, number>()
    for (const scan of remoteWorkLogCache.get(remoteSourceKey(ssh))?.sessions ?? []) {
      const promptDays = scan.days.filter((day) => day.count > 0)
      const latest = promptDays.length ? promptDays[promptDays.length - 1].lastTs : 0
      if (latest > 0) cachedScanPromptBySession.set(scan.sessionId, latest)
    }
    for (const t of remoteHeads) {
      if (out.length >= limit) break
      const p = parseHead(t.head)
      if (p.cwd && pathMatchesAny(p.cwd, cwdAliases)) {
        if (!p.title) {
          hidden.add(t.sessionId)
          continue
        }
        const headPromptAt = lastPromptAtFromTranscript(t.head) ?? 0
        const cachedPromptAt = cachedScanPromptBySession.get(t.sessionId) ?? 0
        const lastPromptAt = Math.max(headPromptAt, cachedPromptAt) || undefined
        push(
          decorateSession(
            { sessionId: t.sessionId, title: p.fallbackTitle, aiTitle: p.aiTitle, mtime: t.mtime, lastPromptAt, cwd: p.cwd },
            indexedByKey.get(t.sessionId),
            context
          )
        )
      }
    }
    for (const meta of indexed) {
      if (out.length >= limit) break
      if (
        hidden.has(meta.sessionId) ||
        !sameSource(meta, ssh) ||
        !matchIndexedSession(meta, cwd, context, cwdAliases)
      ) continue
      push(
        decorateSession(
          {
            sessionId: meta.sessionId,
            title: meta.generatedTitle || meta.transcriptTitle || meta.title,
            mtime: meta.mtime ?? Date.parse(meta.updatedAt),
            lastPromptAt: meta.lastPromptAt,
            cwd: meta.cwd
          },
          meta,
          context
        )
      )
    }
    return out.sort((a, b) => b.mtime - a.mtime)
  }
  const ts = await listTranscripts()
  for (const t of ts) {
    if (out.length >= limit) break
    let head: string
    try {
      head = await readHead(t.file)
    } catch {
      continue
    }
    const p = parseHead(head)
    if (p.cwd && pathMatchesAny(p.cwd, cwdAliases)) {
      if (!p.title) {
        hidden.add(t.sessionId)
        continue
      }
      const meta = indexedByKey.get(t.sessionId)
      const lastPromptAt = await readLocalLastPromptAt(t.file, t.mtime, head)
      push(
        decorateSession(
          { sessionId: t.sessionId, title: p.fallbackTitle, aiTitle: p.aiTitle, mtime: t.mtime, lastPromptAt, cwd: p.cwd },
          meta,
          context
        )
      )
    }
  }
  for (const meta of indexed) {
    if (out.length >= limit) break
    if (
      hidden.has(meta.sessionId) ||
      !sameSource(meta, ssh) ||
      !matchIndexedSession(meta, cwd, context, cwdAliases)
    ) continue
    push(
      decorateSession(
        {
          sessionId: meta.sessionId,
          title: meta.generatedTitle || meta.transcriptTitle || meta.title,
          mtime: meta.mtime ?? Date.parse(meta.updatedAt),
          lastPromptAt: meta.lastPromptAt,
          cwd: meta.cwd
        },
        meta,
        context
      )
    )
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

// 사건 대시보드용: 세션 인덱스를 사건별로 그룹핑해 최근 작업을 돌려준다.
// 인덱스 + transcript 스캔(로컬 mtime 캐시, 원격 TTL 캐시)을 합쳐 작업일지와 같은 범위를 다룬다.
export async function listSessionsByCase(q: CaseActivityQuery): Promise<Record<string, CaseActivity>> {
  if (!q?.cases?.length) return {}
  // 원격 인덱스 동기화는 배경에서 — 이번 응답은 로컬 인덱스로 즉시, 다음 조회(TTL)가 신선해진다.
  void syncAllRemoteSessionIndexes()
  const [entries, pairings, scans] = await Promise.all([
    readSessionIndex(),
    allJsPairings(),
    collectWorkLogScans(30, false)
  ])
  // 인덱스에 없는 세션도 transcript 스캔에서 보완해 작업일지와 같은 범위를 다룬다.
  return buildCaseActivity([...entries, ...syntheticScanMetas(scans, entries)], pairings, q)
}

// 사건 대시보드: 어떤 사건에도 안 붙은 세션을 폴더별로 묶어 돌려준다.
export async function listFolderActivity(q: CaseActivityQuery): Promise<FolderActivity[]> {
  void syncAllRemoteSessionIndexes()
  const [entries, pairings, scans] = await Promise.all([
    readSessionIndex(),
    allJsPairings(),
    collectWorkLogScans(30, false)
  ])
  return buildFolderActivity(
    [...entries, ...syntheticScanMetas(scans, entries)],
    pairings,
    q ?? { cases: [] }
  )
}

// ── 날짜별 작업일지: 트랜스크립트 타임스탬프를 스캔해 세션을 날짜별로 쪼갠다 ──
// 세션 인덱스(마지막 활동 시각)만으로는 여러 날에 걸친 작업이 마지막 날에만 보이고,
// 인덱스가 유실돼도 트랜스크립트는 남아 있으므로 파일을 직접 스캔한다.

const WORK_LOG_SCAN_VERSION = 5 // 지시 정리 규칙이 바뀌면 올린다 (캐시 전체 재스캔). 3: 바뀐 파일·마지막 상태, 4: 원격도 작업 범위 블록 제거, 5: Antigravity 스캔·모바일 출처 감지
const REMOTE_WORK_LOG_TTL_MS = 60_000
const REMOTE_WORK_LOG_TIMEOUT_MS = 45_000 // 서버 캐시가 비어 있으면 전체를 읽는다 (5천 개 기준 약 10초)

interface WorkLogScanCacheEntry {
  mtime: number
  sourceStamp?: string
  cwd?: string
  provider?: WorkLogProvider
  originDevice?: 'android' | 'desktop'
  days: DayActivity[]
  end?: SessionEnd
}

async function listLocalAntigravityTranscripts(): Promise<AntigravityRef[]> {
  const ids = new Set<string>()
  for (const root of antigravityRoots) {
    try {
      if (await realpath(root) !== join(await realpath(homedir()), relative(homedir(), root))) continue
      for (const dir of await readdir(root, { withFileTypes: true })) {
        if (dir.isDirectory()) ids.add(dir.name)
      }
    } catch {
      // Desktop and CLI are independently optional.
    }
  }
  const out: AntigravityRef[] = []
  for (const id of ids) {
    const ref = await localAntigravityRef(id)
    if (ref) out.push(ref)
  }
  return out
}

function workLogCachePath(): string {
  return join(app.getPath('userData'), 'worklog-scan.json')
}

async function readWorkLogScanCache(): Promise<Record<string, WorkLogScanCacheEntry>> {
  try {
    const parsed = JSON.parse(await readFile(workLogCachePath(), 'utf8')) as {
      version?: number
      local?: Record<string, WorkLogScanCacheEntry>
    }
    return parsed.version === WORK_LOG_SCAN_VERSION && parsed.local ? parsed.local : {}
  } catch {
    return {}
  }
}

async function writeWorkLogScanCache(local: Record<string, WorkLogScanCacheEntry>): Promise<void> {
  try {
    const file = workLogCachePath()
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ version: WORK_LOG_SCAN_VERSION, local }), 'utf8')
    await rename(tmp, file)
  } catch {
    /* 캐시 저장 실패는 다음 스캔이 조금 느려질 뿐이다. */
  }
}

// 로컬 트랜스크립트 스캔 — 파일 mtime이 안 바뀐 세션은 캐시를 재사용한다.
async function scanLocalWorkLog(days: number): Promise<SessionDayScan[]> {
  const cutoff = Date.now() - days * 86_400_000
  const [refs, agRefs, cache] = await Promise.all([
    listTranscripts(),
    listLocalAntigravityTranscripts(),
    readWorkLogScanCache()
  ])
  const nextCache: Record<string, WorkLogScanCacheEntry> = {}
  const out: SessionDayScan[] = []
  let changed = false
  for (const ref of refs) {
    if (ref.mtime < cutoff) continue
    const cached = cache[ref.sessionId]
    if (cached && cached.mtime === ref.mtime) {
      nextCache[ref.sessionId] = cached
      if (cached.days.length) {
        out.push({
          sessionId: ref.sessionId,
          cwd: cached.cwd,
          provider: cached.provider,
          originDevice: cached.originDevice,
          days: cached.days,
          end: cached.end
        })
      }
      continue
    }
    try {
      const read = await readTail(ref.file)
      const scan = daysFromTranscriptContent(read.content)
      const entry: WorkLogScanCacheEntry = {
        mtime: ref.mtime,
        cwd: scan.cwd,
        provider: 'claude',
        ...(scan.originDevice ? { originDevice: scan.originDevice } : {}),
        days: scan.days,
        end: scan.end
      }
      nextCache[ref.sessionId] = entry
      changed = true
      if (scan.days.length) {
        out.push({
          sessionId: ref.sessionId,
          cwd: scan.cwd,
          provider: 'claude',
          ...(scan.originDevice ? { originDevice: scan.originDevice } : {}),
          days: scan.days,
          end: scan.end
        })
      }
    } catch {
      /* 깨진 파일은 건너뛴다 */
    }
  }
  // mergeWorkLog includes the full local calendar day of the cutoff.
  const firstDay = new Date(cutoff).setHours(0, 0, 0, 0)
  for (const ref of agRefs) {
    if (ref.mtime < firstDay) continue
    const cacheKey = `antigravity:${ref.sessionId}`
    const cached = cache[cacheKey]
    if (cached && cached.mtime === ref.mtime && cached.sourceStamp === ref.sourceStamp) {
      nextCache[cacheKey] = cached
      if (cached.days.length) {
        out.push({
          sessionId: ref.sessionId,
          cwd: cached.cwd,
          provider: 'antigravity',
          originDevice: cached.originDevice,
          days: cached.days,
          end: cached.end
        })
      }
      continue
    }
    try {
      const read = await readTail(ref.file, MAX_TIME_BYTES, ref.info, ref.sourceStamp)
      const scan = daysFromAntigravityTranscriptContent(read.content)
      const entry: WorkLogScanCacheEntry = {
        mtime: ref.mtime,
        sourceStamp: ref.sourceStamp,
        cwd: scan.cwd,
        provider: 'antigravity',
        ...(scan.originDevice ? { originDevice: scan.originDevice } : {}),
        days: scan.days,
        end: scan.end
      }
      nextCache[cacheKey] = entry
      changed = true
      if (scan.days.length) {
        out.push({
          sessionId: ref.sessionId,
          cwd: scan.cwd,
          provider: 'antigravity',
          ...(scan.originDevice ? { originDevice: scan.originDevice } : {}),
          days: scan.days,
          end: scan.end
        })
      }
    } catch {
      /* 깨진 파일은 건너뛴다 */
    }
  }
  if (changed || Object.keys(cache).length !== Object.keys(nextCache).length) {
    await writeWorkLogScanCache(nextCache)
  }
  return out
}

// 원격 트랜스크립트 스캔 — 파일을 내려받지 않고 원격에서 python3로 집계해 JSON만 받는다.
// 서버 쪽은 ~/.cache/legal-terminal에 파일별 결과를 기억해 바뀐 파일만 다시 읽는다.
// 받은 결과는 앱 쪽에도 디스크로 남겨, 앱을 다시 켠 직후에도 작업일지가 바로 뜬다.
interface RemoteWorkLogCacheEntry {
  fetchedAt: number
  days: number
  sessions: SessionDayScan[]
}
const remoteWorkLogCache = new Map<string, RemoteWorkLogCacheEntry>()
let remoteWorkLogCacheLoaded: Promise<void> | null = null
let remoteWorkLogCacheWrite: Promise<void> = Promise.resolve()

function remoteWorkLogCachePath(): string {
  return join(app.getPath('userData'), 'worklog-remote.json')
}

function loadRemoteWorkLogCache(): Promise<void> {
  remoteWorkLogCacheLoaded ??= readFile(remoteWorkLogCachePath(), 'utf8')
    .then((raw) => {
      const parsed = JSON.parse(raw) as { version?: number; remote?: Record<string, RemoteWorkLogCacheEntry> }
      if (parsed.version !== WORK_LOG_SCAN_VERSION || !parsed.remote) return
      for (const [key, entry] of Object.entries(parsed.remote)) {
        if (remoteWorkLogCache.has(key)) continue
        if (typeof entry?.fetchedAt === 'number' && typeof entry.days === 'number' && Array.isArray(entry.sessions)) {
          remoteWorkLogCache.set(key, entry)
        }
      }
    })
    .catch(() => {})
  return remoteWorkLogCacheLoaded
}

function saveRemoteWorkLogCache(): void {
  remoteWorkLogCacheWrite = remoteWorkLogCacheWrite.then(async () => {
    try {
      const file = remoteWorkLogCachePath()
      const tmp = `${file}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify({ version: WORK_LOG_SCAN_VERSION, remote: Object.fromEntries(remoteWorkLogCache) }), 'utf8')
      await rename(tmp, file)
    } catch {
      /* 저장 실패는 다음 실행의 첫 화면이 조금 늦어질 뿐이다. */
    }
  })
}

function freshRemoteWorkLog(entry: RemoteWorkLogCacheEntry | undefined, days: number): boolean {
  return !!entry && entry.days >= days && Date.now() - entry.fetchedAt < REMOTE_WORK_LOG_TTL_MS
}

function remoteWorkLogScript(days: number): string {
  const windowDays = Math.max(1, Math.min(365, Math.floor(days)))
  return `
command -v python3 >/dev/null 2>&1 || exit 0
python3 - <<'PY'
import json, os, glob, re, datetime
ROOT = os.path.expanduser('~/.claude/projects')
CUTOFF = datetime.datetime.now().timestamp() - ${windowDays} * 86400
VERSION = ${WORK_LOG_SCAN_VERSION}
NOISE = {'/usage','/context','/cost','/compact','/clear','/exit','/login','/logout','/model','/status','/help','/doctor','/resume'}
def clean(t):
    t = (t or '').strip()
    if not t: return None
    if t.lower() in NOISE: return None
    m = re.search(r'<command-name>\\s*([^<\\n]+?)\\s*</command-name>', t)
    if m:
        if m.group(1).strip().lower() in NOISE: return None
        a = re.search(r'<command-args>\\s*([^<\\n]*?)\\s*</command-args>', t)
        arg = a.group(1).strip() if a else ''
        return (m.group(1) + (' ' + arg if arg else '')).strip()
    if re.search(r'<local-command-caveat>|<local-command-stdout>|<command-message>', t): return None
    if t.startswith('[Request interrupted'): return None
    if '원본 대화 transcript입니다' in t: return None
    # 앱이 덧붙인 작업 범위·규칙 블록은 빼고 사용자가 실제로 쓴 지시만 남긴다 (workLogData.cleanUserInstruction과 같은 규칙).
    m = re.search(r'<legal-terminal-user-request>\\s*([\\s\\S]*?)\\s*</legal-terminal-user-request>', t, re.I)
    if m: t = m.group(1)
    t = re.sub(r'^사용자가 진행 중인 작업을 중단하고 방향 전환을 요청했습니다\\. 아래 지시를 최우선으로 반영하세요\\.\\s*', '', t)
    if '진행하던 대화 transcript입니다' in t:
        i = t.rfind('지금 처리할 사용자 지시:')
        if i >= 0: t = t[i + len('지금 처리할 사용자 지시:'):]
    if '다음은 사용자가 인용한 이전 에이전트 답변입니다' in t:
        i = t.rfind('</quoted-agent-response>')
        if i >= 0: t = t[i + len('</quoted-agent-response>'):]
    t = re.sub(r'(?:^|(?:\\r?\\n){2,})\\[legal-terminal attachments\\][\\s\\S]*$', '', t)
    t = re.sub(r'<system-reminder>[\\s\\S]*?</system-reminder>', ' ', t)
    t = re.sub(r'<ide_selection>[\\s\\S]*?</ide_selection>', ' ', t)
    t = re.sub(r'</?[A-Za-z][A-Za-z0-9_-]*>', ' ', t)
    t = re.sub(r'\\s+', ' ', t).strip()
    return t or None
def text_of(msg):
    c = (msg or {}).get('content')
    if isinstance(c, str): return c
    if isinstance(c, list):
        return ' '.join(x.get('text', '') for x in c if isinstance(x, dict) and x.get('type') == 'text')
    return None
FILE_TOOLS = {'Write': 'write', 'Edit': 'edit', 'MultiEdit': 'edit', 'NotebookEdit': 'edit'}
def parse_ts(ts):
    try: return datetime.datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone()
    except Exception: return None
def day_of(days, dt):
    key = dt.strftime('%Y-%m-%d')
    ms = int(dt.timestamp() * 1000)
    e = days.get(key)
    if not e:
        e = {'date': key, 'count': 0, 'lastTs': ms}
        days[key] = e
    return e, ms
def end_of(d):
    ts = d.get('timestamp')
    dt = parse_ts(ts) if isinstance(ts, str) else None
    if dt is None: return None
    ms = int(dt.timestamp() * 1000)
    if d.get('type') == 'user':
        t = (text_of(d.get('message')) or '').strip()
        return {'state': 'interrupted' if t.startswith('[Request interrupted') else 'open', 'ts': ms}
    if d.get('type') != 'assistant': return None
    if d.get('isApiErrorMessage') is True or isinstance(d.get('error'), str): return {'state': 'error', 'ts': ms}
    c = (d.get('message') or {}).get('content')
    tool = isinstance(c, list) and any(isinstance(x, dict) and x.get('type') == 'tool_use' for x in c)
    return {'state': 'open' if tool else 'done', 'ts': ms}
def scan(f):
    sid = os.path.basename(f)[:-6]
    cwd = None
    origin = None
    last = None
    days = {}
    with open(f, encoding='utf-8', errors='ignore') as fh:
        for line in fh:
            is_user = '"type":"user"' in line
            is_asst = (not is_user) and '"type":"assistant"' in line
            command_only = is_user and ('<local-command' in line or '<command-name>' in line)
            if (is_user or is_asst) and not command_only and '"isSidechain":true' not in line and '"isMeta":true' not in line: last = line
            file_line = is_asst and any(('"name":"' + n + '"') in line for n in FILE_TOOLS)
            if not is_user and not file_line and (cwd or '"cwd"' not in line): continue
            try: d = json.loads(line)
            except Exception: continue
            if cwd is None and isinstance(d.get('cwd'), str): cwd = d['cwd']
            if d.get('isMeta') is True or d.get('isSidechain') is True: continue
            ts = d.get('timestamp')
            if not isinstance(ts, str): continue
            dt = parse_ts(ts)
            if dt is None: continue
            if file_line and d.get('type') == 'assistant':
                c = (d.get('message') or {}).get('content')
                if not isinstance(c, list): continue
                for b in c:
                    if not isinstance(b, dict) or b.get('type') != 'tool_use': continue
                    kind = FILE_TOOLS.get(b.get('name'))
                    inp = b.get('input') or {}
                    p = inp.get('file_path') or inp.get('notebook_path')
                    if not kind or not isinstance(p, str) or not p: continue
                    e, ms = day_of(days, dt)
                    fl = e.setdefault('files', [])
                    k = next((x for x in fl if x['path'] == p), None)
                    if k:
                        if kind == 'write': k['kind'] = 'write'
                    elif len(fl) < 30: fl.append({'path': p, 'kind': kind})
                    e['lastTs'] = max(e['lastTs'], ms)
                continue
            if d.get('type') != 'user': continue
            raw_u = text_of(d.get('message')) or ''
            if origin is None and '앱에서 선택한 사건의 작업 범위 데이터입니다' in raw_u: origin = 'android'
            t = clean(raw_u)
            if not t: continue
            e, ms = day_of(days, dt)
            e['count'] += 1
            if 'firstText' not in e or ms < e.get('firstTs', ms + 1):
                e['firstText'] = t[:200]
                e['firstTs'] = ms
            e['lastTs'] = max(e['lastTs'], ms)
    end = None
    if last:
        try: end = end_of(json.loads(last))
        except Exception: end = None
    if not days: return None
    res = {'sessionId': sid, 'cwd': cwd, 'provider': 'claude', 'days': sorted(days.values(), key=lambda x: x['date']), 'end': end}
    if origin: res['originDevice'] = origin
    return res
def extract_ctx_cwd(raw):
    m = re.search(r'<legal-terminal-case-context>([\\s\\S]*?)</legal-terminal-case-context>', raw, re.I)
    if not m: return None
    fm = re.search(r'"(?:draftsFolder|workingDirectory|workFolder|cwd)"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"', m.group(1))
    if not fm: return None
    try:
        v = json.loads('"' + fm.group(1) + '"')
        return v.strip() if isinstance(v, str) and v.strip() else None
    except Exception:
        return fm.group(1) or None
def unquote_ag(v):
    if not isinstance(v, str): return None
    s = v.strip()
    if not s: return None
    if s.startswith('"') and s.endswith('"'):
        try:
            p = json.loads(s)
            if isinstance(p, str): return p.strip() or None
        except Exception:
            pass
    return s
def extract_ag_text(raw):
    m = re.search(r'<USER_REQUEST>\\s*([\\s\\S]*?)\\s*</USER_REQUEST>', raw, re.I)
    inner = m.group(1) if m else re.sub(r'</?USER_REQUEST>', '', re.sub(r'<USER_SETTINGS_CHANGE>[\\s\\S]*?</USER_SETTINGS_CHANGE>', '', re.sub(r'<ADDITIONAL_METADATA>[\\s\\S]*?</ADDITIONAL_METADATA>', '', raw, flags=re.I), flags=re.I), flags=re.I)
    return clean(inner) or ('[첨부 자료]' if '[legal-terminal attachments]' in inner else None)
def scan_ag(f, sid):
    cwd = None
    origin = None
    end = None
    days = {}
    with open(f, encoding='utf-8', errors='ignore') as fh:
        for line in fh:
            if '"USER_INPUT"' not in line and '"PLANNER_RESPONSE"' not in line: continue
            try: d = json.loads(line)
            except Exception: continue
            tp = d.get('type')
            ts = d.get('created_at')
            if isinstance(ts, (int, float)):
                dt = datetime.datetime.fromtimestamp(ts / 1000.0).astimezone()
            elif isinstance(ts, str):
                dt = parse_ts(ts)
            else:
                dt = None
            if dt is None: continue
            ms = int(dt.timestamp() * 1000)
            if tp == 'USER_INPUT' and isinstance(d.get('content'), str):
                raw_u = d['content']
                if origin is None and '앱에서 선택한 사건의 작업 범위 데이터입니다' in raw_u: origin = 'android'
                if cwd is None: cwd = extract_ctx_cwd(raw_u)
                t = extract_ag_text(raw_u)
                if t:
                    e, _ = day_of(days, dt)
                    e['count'] += 1
                    if 'firstText' not in e or ms < e.get('firstTs', ms + 1):
                        e['firstText'] = t[:200]
                        e['firstTs'] = ms
                    e['lastTs'] = max(e['lastTs'], ms)
                end = {'state': 'open', 'ts': ms}
                continue
            if tp == 'PLANNER_RESPONSE':
                tcs = d.get('tool_calls') if isinstance(d.get('tool_calls'), list) else []
                for tc in tcs:
                    if not isinstance(tc, dict): continue
                    nm = tc.get('name')
                    if nm not in ('write_file', 'edit_file'): continue
                    args = tc.get('args') if isinstance(tc.get('args'), dict) else {}
                    p = unquote_ag(args.get('Path') or args.get('path'))
                    if not p or re.search(r'[\\\\/]\\.gemini[\\\\/]antigravity(?:-cli)?[\\\\/]brain[\\\\/]', p, re.I): continue
                    kind = 'write' if nm == 'write_file' else 'edit'
                    e, _ = day_of(days, dt)
                    fl = e.setdefault('files', [])
                    k = next((x for x in fl if x['path'] == p), None)
                    if k:
                        if kind == 'write': k['kind'] = 'write'
                    elif len(fl) < 30: fl.append({'path': p, 'kind': kind})
                    e['lastTs'] = max(e['lastTs'], ms)
                if isinstance(d.get('error'), str) and d['error'].strip():
                    end = {'state': 'error', 'ts': ms}
                elif len(tcs) > 0:
                    end = {'state': 'open', 'ts': ms}
                elif isinstance(d.get('content'), str) and d['content'].strip():
                    end = {'state': 'done', 'ts': ms}
    if not days: return None
    res = {'sessionId': sid, 'cwd': cwd, 'provider': 'antigravity', 'days': sorted(days.values(), key=lambda x: x['date']), 'end': end}
    if origin: res['originDevice'] = origin
    return res
CACHE = os.path.expanduser('~/.cache/legal-terminal/worklog-scan-v%d.json' % VERSION)
try:
    with open(CACHE, encoding='utf-8') as fh: cache = json.load(fh)
    if not isinstance(cache, dict): cache = {}
except Exception:
    cache = {}
next_cache = {}
changed = False
out = []
for f in glob.glob(ROOT + '/*/*.jsonl'):
    try:
        st = os.stat(f)
        if st.st_mtime < CUTOFF: continue
        c = cache.get(f)
        if isinstance(c, dict) and c.get('m') == st.st_mtime and c.get('s') == st.st_size:
            r = c.get('r')
        else:
            r = scan(f)
            changed = True
        next_cache[f] = {'m': st.st_mtime, 's': st.st_size, 'r': r}
        if r: out.append(r)
    except Exception:
        pass
AG_ROOT = os.path.expanduser('~/.gemini/antigravity-cli/brain')
if os.path.isdir(AG_ROOT):
    for sid in os.listdir(AG_ROOT):
        if not re.match(r'^[A-Za-z0-9._-]{1,128}$', sid): continue
        logs_dir = os.path.join(AG_ROOT, sid, '.system_generated', 'logs')
        f = None
        for nm in ('transcript.jsonl', 'transcript_full.jsonl'):
            cand = os.path.join(logs_dir, nm)
            if os.path.isfile(cand):
                f = cand
                break
        if not f: continue
        try:
            st = os.stat(f)
            if st.st_mtime < CUTOFF: continue
            c = cache.get(f)
            if isinstance(c, dict) and c.get('m') == st.st_mtime and c.get('s') == st.st_size:
                r = c.get('r')
            else:
                r = scan_ag(f, sid)
                changed = True
            next_cache[f] = {'m': st.st_mtime, 's': st.st_size, 'r': r}
            if r: out.append(r)
        except Exception:
            pass
if changed or len(next_cache) != len(cache):
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        tmp = CACHE + '.' + str(os.getpid()) + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh: json.dump(next_cache, fh, ensure_ascii=False)
        os.replace(tmp, CACHE)
    except Exception:
        pass
print(json.dumps(out, ensure_ascii=False))
PY
`.trim()
}

const remoteWorkLogInflight = new Map<string, Promise<SessionDayScan[]>>()

async function scanRemoteWorkLog(ssh: SshConn, days: number, force = false): Promise<SessionDayScan[]> {
  const key = remoteSourceKey(ssh)
  await loadRemoteWorkLogCache()
  const cached = remoteWorkLogCache.get(key)
  if (!force && cached && freshRemoteWorkLog(cached, days)) return cached.sessions
  const inflightKey = `${key}#${days}${force ? '#force' : ''}`
  const inflight = remoteWorkLogInflight.get(inflightKey)
  if (inflight) return inflight
  const run = execSessionSsh(
    ssh,
    remoteWorkLogScript(days),
    REMOTE_WORK_LOG_TIMEOUT_MS,
    64 * 1024 * 1024
  )
    .then((stdout): SessionDayScan[] | null => {
      if (stdout === null) return null
      try {
        const parsed = JSON.parse(stdout.trim() || '[]') as SessionDayScan[]
        return Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    })
    .then((sessions) => {
      // 연결 실패면 옛 결과라도 돌려준다 — 서버가 잠깐 끊겼다고 원격 기록이 통째로 사라지지 않게.
      if (!sessions) return remoteWorkLogCache.get(key)?.sessions ?? []
      remoteWorkLogCache.set(key, { fetchedAt: Date.now(), days, sessions })
      saveRemoteWorkLogCache()
      return sessions
    })
    .finally(() => {
      remoteWorkLogInflight.delete(inflightKey)
    })
  remoteWorkLogInflight.set(inflightKey, run)
  return run
}

// 캐시가 신선하면 그대로, 아니면 배경에서 갱신을 시작하고 옛 캐시(없으면 빈 목록)를 즉시 돌려준다.
// 사건 대시보드처럼 응답 지연이 곤란한 호출자용.
async function cachedRemoteWorkLog(ssh: SshConn, days: number): Promise<SessionDayScan[]> {
  await loadRemoteWorkLogCache()
  const cached = remoteWorkLogCache.get(remoteSourceKey(ssh))
  if (cached && freshRemoteWorkLog(cached, days)) return cached.sessions
  void scanRemoteWorkLog(ssh, days).catch(() => {})
  return cached?.sessions ?? []
}

// 작업일지·사건별 이력 공용 transcript 스캔 수집.
// waitRemote=false면 원격 스캔은 캐시만 쓰고 만료 시 배경 갱신한다.
async function collectWorkLogScans(days: number, waitRemote: boolean, force = false): Promise<WorkLogScanSource[]> {
  const [settings, local] = await Promise.all([
    getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] }),
    scanLocalWorkLog(days)
  ])
  const scans: WorkLogScanSource[] = [{ sourceKey: 'local', sessions: local }]
  const hosts = dedupeSshProfilesByHost(settings.sshProfiles ?? [])
  const remotes = await Promise.all(
    hosts.map(async ({ profile: p }) => {
      // 트랜스크립트 스캔과 병렬로 원격 인덱스도 동기화 — 제목·요약·사건 연결이 함께 온다.
      const sessions = waitRemote
        ? await Promise.all([
            scanRemoteWorkLog(p, days, force).catch(() => [] as SessionDayScan[]),
            syncRemoteSessionIndex(p, force ? 0 : REMOTE_INDEX_SYNC_TTL_MS).catch(() => {})
          ]).then(([s]) => s)
        : await cachedRemoteWorkLog(p, days)
      return { sourceKey: remoteSourceKey(p), profileId: p.id, sshLabel: p.label, sessions }
    })
  )
  // Index-only sessions (including Codex) still need the saved profile for this source.
  scans.push(...remotes)
  return scans
}

// 작업일지 스캔에는 있는데 인덱스에는 없는 세션(인덱스 유실분·앱 밖에서 돌린 세션)을
// 사건 매칭용 합성 메타로 만든다 — "작업일지엔 보이는데 사건 아래엔 없다"를 없앤다.
function syntheticScanMetas(
  scans: WorkLogScanSource[],
  indexed: SessionMeta[]
): CaseActivityMetaLike[] {
  const known = new Set(indexed.map((meta) => meta.sessionId))
  const out: CaseActivityMetaLike[] = []
  for (const source of scans) {
    for (const scan of source.sessions) {
      if (!scan.cwd || !scan.days.length || known.has(scan.sessionId)) continue
      const last = scan.days[scan.days.length - 1]
      out.push({
        sessionId: scan.sessionId,
        cwd: scan.cwd,
        updatedAt: new Date(last.lastTs).toISOString(),
        mtime: last.lastTs,
        title: last.firstText,
        folderName: pathLeaf(scan.cwd),
        profileId: source.profileId,
        sshLabel: source.sshLabel,
        matchByFolder: true
      })
    }
  }
  return out
}

// 날짜별 작업일지: 로컬+원격 트랜스크립트 스캔을 합치고, 스캔이 닿지 못한 세션은 인덱스로 폴백.
// quick이면 원격은 기억해 둔 결과로 바로 답하고 갱신은 배경에서 한다 (작업일지를 다시 열 때 첫 화면용).
export async function listWorkLog(
  days = 30,
  cards: WorkLogBoardCard[] = [],
  options: { quick?: boolean; force?: boolean } = {}
): Promise<WorkLogDay[]> {
  const scans = await collectWorkLogScans(days, !options.quick, options.force === true)
  // 인덱스는 원격 동기화(collectWorkLogScans 내)가 끝난 뒤 읽어야 방금 당겨온 제목·요약이 보인다.
  const entries = await readSessionIndex()
  await recoverCodexProvider(entries, scans)
  return mergeWorkLog(scans, entries, Date.now(), days, cards)
}

// 주어진 cwd의 claude 세션 제목. since가 주어지면 그 시각 이후 갱신된 transcript만 본다
// (터미널을 연 뒤 시작된 세션 = 현재 세션. 과거 세션 제목이 잡히는 것을 방지).
// ai-title 없는 SDK 세션은 앱이 생성해 인덱스에 저장한 제목으로 보완한다.
async function resolveSessionTitle(
  sessionId: string,
  parsed: ParsedHead,
  ssh?: SshConn
): Promise<string | undefined> {
  if (parsed.aiTitle) return parsed.aiTitle
  const indexed = await readSessionIndex()
  const meta = indexed.find((m) => m.sessionId === sessionId && sameSource(m, ssh))
  return meta?.generatedTitle || parsed.fallbackTitle || meta?.transcriptTitle
}

export async function currentSession(
  cwd: string,
  since = 0,
  ssh?: SshConn
): Promise<{ sessionId: string; title?: string } | null> {
  const cwdAliases = ssh ? await remoteCwdAliases(ssh, cwd) : await localCwdAliases(cwd)
  if (ssh) {
    const ts = await listRemoteTranscriptHeads(ssh)
    for (const t of ts) {
      if (since && t.mtime < since) continue
      const p = parseHead(t.head)
      if (p.title && p.cwd && pathMatchesAny(p.cwd, cwdAliases)) {
        return { sessionId: t.sessionId, title: await resolveSessionTitle(t.sessionId, p, ssh) }
      }
    }
    return null
  }
  const ts = await listTranscripts()
  for (const t of ts) {
    if (since && t.mtime < since) continue // 과거 세션 제외
    let head: string
    try {
      head = await readHead(t.file)
    } catch {
      continue
    }
    const p = parseHead(head)
    if (p.title && p.cwd && pathMatchesAny(p.cwd, cwdAliases)) {
      return { sessionId: t.sessionId, title: await resolveSessionTitle(t.sessionId, p) }
    }
  }
  return null
}

// ── 작업일지 부서 표시 ──

export async function sessionDepartment(sessionId: string, ssh?: SshConn): Promise<SessionDepartment> {
  const meta = (await readSessionIndex()).find((m) => m.sessionId === sessionId && sameSource(m, ssh))
  return { department: meta?.department, departmentSource: meta?.departmentSource, departmentReason: meta?.departmentReason }
}

function sshProfileConn(profiles: SshProfile[] | undefined, profileId?: string): SshConn | undefined {
  if (!profileId) return undefined
  const profile = profiles?.find((p) => p.id === profileId)
  if (!profile) throw new Error('SSH 연결 프로필을 찾을 수 없습니다.')
  return { host: profile.host, user: profile.user, port: profile.port, identityFile: profile.identityFile }
}

// 작업일지에서 사람이 부서를 정한다: 직접 지정, 추천 확정, 해당 부서 없음.
export async function setSessionDepartment(input: {
  sessionId: string
  cwd: string
  profileId?: string
  department?: string
  source: 'direct' | 'confirmed' | 'none'
}): Promise<{ ok: boolean; error?: string }> {
  if (!input?.sessionId || !input.cwd || !['direct', 'confirmed', 'none'].includes(input.source)) return { ok: false, error: '부서 지정 형식을 확인해 주세요.' }
  if (input.source !== 'none' && !input.department?.trim()) return { ok: false, error: '부서를 골라 주세요.' }
  const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  const ssh = sshProfileConn(settings.sshProfiles, input.profileId)
  return rememberSessionMeta({
    sessionId: input.sessionId,
    cwd: input.cwd,
    ssh,
    department: input.source === 'none' ? undefined : input.department!.trim(),
    departmentSource: input.source,
    departmentReason: input.source === 'none' ? '직접 지정' : undefined
  })
}

export interface WorkLogDepartment {
  name: string
  color: string
  description?: string
}

// 작업일지 부서 필터용: 이 컴퓨터와 각 SSH 서버의 사무소 부서를 이름으로 합친다. 못 읽은 곳은 건너뛴다.
export async function listWorkLogDepartments(): Promise<WorkLogDepartment[]> {
  const { Departments } = await import('./departments')
  const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  const sources = ['', ...(settings.sshProfiles ?? []).map((p) => `ssh://${p.id}/`)]
  const lists = await Promise.all(
    sources.map(async (workspace) => {
      try {
        const office = await Departments.forWorkspace(workspace || homedir())
        return await Promise.race([office.teams(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 15_000))])
      } catch {
        return []
      }
    })
  )
  const byName = new Map<string, WorkLogDepartment>()
  for (const team of lists.flat()) if (!byName.has(team.name)) byName.set(team.name, { name: team.name, color: team.color, description: team.description })
  return [...byName.values()]
}

// ── PC↔모바일·다중 기기 세션 보드 상태(오버라이드 + 실시간 열린 탭 현황) 공용 파일 동기화 ──

let cachedSyncDeviceId: string | null = null
let syncDeviceIdPromise: Promise<string> | null = null

async function getSyncDeviceId(): Promise<string> {
  if (cachedSyncDeviceId) return cachedSyncDeviceId
  if (!syncDeviceIdPromise) {
    syncDeviceIdPromise = (async () => {
      try {
        const file = join(app.getPath('userData'), 'device-id.txt')
        try {
          const existing = (await readFile(file, 'utf8')).trim()
          if (/^[a-zA-Z0-9._-]{8,128}$/.test(existing)) {
            cachedSyncDeviceId = existing
            return existing
          }
        } catch {
          /* create below */
        }
        const created = `${hostname().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'device'}-${randomUUID()}`
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, created, { encoding: 'utf8', mode: 0o600 })
        cachedSyncDeviceId = created
        return created
      } catch {
        const fallback = `${hostname().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'device'}-${randomUUID()}`
        cachedSyncDeviceId = fallback
        return fallback
      }
    })()
  }
  return syncDeviceIdPromise
}

function dedupeSshProfilesByHost(profiles: SshProfile[]): { profile: SshProfile; profileIds: Set<string>; hostKey: string }[] {
  const byHost = new Map<string, { profile: SshProfile; profileIds: Set<string>; hostKey: string }>()
  for (const p of profiles) {
    if (!p?.host || !p?.user) continue
    const hostKey = portableHostKey(p)
    const existing = byHost.get(hostKey)
    if (existing) existing.profileIds.add(p.id)
    else byHost.set(hostKey, { profile: p, profileIds: new Set([p.id]), hostKey })
  }
  return [...byHost.values()]
}

function sharedBoardStatePath(): string {
  return join(homedir(), '.claude', 'legal-terminal-board-state.json')
}

function extractOverrideSid(key: string): string | undefined {
  if (key.startsWith('sid:')) return key.slice(4) || undefined
  if (key.startsWith('session:')) {
    const idx = key.lastIndexOf(':')
    if (idx > 'session:'.length) return key.slice(idx + 1) || undefined
  }
  return undefined
}

function sanitizeBoardOverrides(raw: unknown): Record<string, { state: 'done' | 'review'; at: number }> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, { state: 'done' | 'review'; at: number }> = {}
  const put = (k: string, v: { state: 'done' | 'review'; at: number }): void => {
    const prev = out[k]
    if (!prev || v.at >= prev.at) out[k] = v
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object') continue
    const rec = v as { state?: unknown; at?: unknown }
    if ((rec.state === 'done' || rec.state === 'review') && typeof rec.at === 'number' && Number.isFinite(rec.at)) {
      const entry: { state: 'done' | 'review'; at: number } = { state: rec.state, at: Math.trunc(rec.at) }
      put(k, entry)
      const sid = extractOverrideSid(k)
      if (sid) put(`sid:${sid}`, entry)
    }
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_BOARD_OVERRIDE_KEYS))
}

function mergeBoardOverridesMap(
  a: Record<string, { state: 'done' | 'review'; at: number }>,
  b: Record<string, { state: 'done' | 'review'; at: number }>
): Record<string, { state: 'done' | 'review'; at: number }> {
  return mergeSessionBoardOverrides(a, b)
}

async function withSharedFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  await mkdir(dirname(file), { recursive: true })
  let acquired = false
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      await mkdir(lock)
      acquired = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const info = await stat(lock).catch(() => undefined)
      if (info && Date.now() - info.mtimeMs > 120_000) {
        await rmdir(lock).catch(() => {})
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  if (!acquired) throw new Error('공유 상태 파일 잠금을 얻지 못했습니다.')
  try {
    return await fn()
  } finally {
    await rmdir(lock).catch(() => {})
  }
}

function sanitizeDeviceBuckets(raw: unknown, now = Date.now()): Record<string, DeviceLiveSnapshotsBucket> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: [string, DeviceLiveSnapshotsBucket][] = []
  for (const [devId, bucket] of Object.entries(raw as Record<string, unknown>)) {
    if (!devId || !bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    const b = bucket as { updatedAt?: unknown; snapshots?: unknown }
    const updatedAt = typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? Math.trunc(b.updatedAt) : 0
    if (updatedAt > 0 && now - updatedAt > 24 * 60 * 60_000) continue
    entries.push([devId, { updatedAt, snapshots: sanitizeLiveSnapshotsList(b.snapshots, 300) }])
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return Object.fromEntries(entries.slice(0, 16))
}

function combineDeviceBucketsToLiveSnapshots(
  buckets: Record<string, DeviceLiveSnapshotsBucket>, overrides: LocalBoardStateFile['overrides']
): LiveSessionSnapshot[] {
  const ordered = Object.values(buckets).sort((a, b) => b.updatedAt - a.updatedAt)
  return legacyBoardSnapshots(ordered.flatMap(bucket => bucket.snapshots), overrides)
}

function dedupeRemoteLiveSnapshots(lists: LiveSessionSnapshot[][]): LiveSessionSnapshot[] {
  return mergeLiveSessionSnapshots([], lists.flat()).slice(0, 300)
}

interface LocalBoardStateFile {
  version: 1
  updatedAt: number
  overrides: Record<string, { state: 'done' | 'review'; at: number }>
  liveSnapshots?: LiveSessionSnapshot[]
  liveSnapshotsByDevice?: Record<string, DeviceLiveSnapshotsBucket>
  remoteLiveSnapshots: LiveSessionSnapshot[]
}

async function readLocalMobileWorkspaceLiveSnapshots(): Promise<LiveSessionSnapshot[]> {
  const dir = join(homedir(), '.claude', 'legal-terminal-workspaces')
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return []
  }
  const cutoff = Date.now() - REMOTE_LIVE_BUCKET_TTL_MS
  const workspaces: unknown[] = []
  for (const name of files) {
    if (!name.endsWith('.json')) continue
    const full = join(dir, name)
    try {
      const info = await stat(full)
      if (!info.isFile() || info.mtimeMs < cutoff) continue
      const text = await readFile(full, 'utf8')
      if (!text.includes('"android"') && !text.includes('mobile-') && !text.includes('"Android"')) continue
      workspaces.push(JSON.parse(text))
    } catch {
      /* ignore corrupt or racing files */
    }
  }
  return extractMobileWorkspaceLiveSnapshots(workspaces)
}

async function readLocalBoardState(localDeviceId: string): Promise<LocalBoardStateFile> {
  const mobileWorkspaceLive = await readLocalMobileWorkspaceLiveSnapshots().catch(() => [] as LiveSessionSnapshot[])
  try {
    const raw = JSON.parse(await readFile(sharedBoardStatePath(), 'utf8')) as {
      version?: number
      updatedAt?: number
      overrides?: unknown
      liveSnapshots?: unknown
      liveSnapshotsByDevice?: unknown
    }
    const buckets = sanitizeDeviceBuckets(raw?.liveSnapshotsByDevice)
    const ownSnapshots = buckets[localDeviceId]?.snapshots
    const otherLive = extractOtherDeviceLiveSnapshots(raw, localDeviceId)
    return {
      version: 1,
      updatedAt: typeof raw?.updatedAt === 'number' ? raw.updatedAt : 0,
      overrides: sanitizeBoardOverrides(raw?.overrides),
      liveSnapshots: ownSnapshots ?? (Array.isArray(raw?.liveSnapshots) ? sanitizeLiveSnapshotsList(raw.liveSnapshots) : undefined),
      liveSnapshotsByDevice: Object.keys(buckets).length ? buckets : undefined,
      remoteLiveSnapshots: dedupeRemoteLiveSnapshots([otherLive, mobileWorkspaceLive])
    }
  } catch {
    return { version: 1, updatedAt: 0, overrides: {}, remoteLiveSnapshots: mobileWorkspaceLive }
  }
}

function remoteBoardReadCommand(): string {
  const py = [
    'import glob, json, os, time',
    'now = time.time()',
    'cutoff = now - 86400',
    'board = None',
    "bp = os.path.expanduser('~/.claude/legal-terminal-board-state.json')",
    'try:',
    "    with open(bp, encoding='utf-8') as fh: board = json.load(fh)",
    'except Exception: board = None',
    'mobile_ws = []',
    "wdir = os.path.expanduser('~/.claude/legal-terminal-workspaces')",
    'if os.path.isdir(wdir):',
    "    for f in glob.glob(os.path.join(wdir, '*.json')):",
    '        try:',
    '            if os.stat(f).st_mtime < cutoff: continue',
    "            with open(f, encoding='utf-8', errors='ignore') as fh: txt = fh.read()",
    "            if '\"android\"' not in txt and 'mobile-' not in txt and '\"Android\"' not in txt: continue",
    '            w = json.loads(txt)',
    '            if isinstance(w, dict):',
    '                mobile_ws.append({',
    "                    'savedAt': w.get('savedAt'),",
    "                    'workspaceDevice': w.get('workspaceDevice'),",
    "                    'workspaceLabel': w.get('workspaceLabel'),",
    "                    'workspaceOpen': w.get('workspaceOpen'),",
    "                    'currentCase': w.get('currentCase'),",
    "                    'terminals': w.get('terminals'),",
    "                    'closedAgentTabs': w.get('closedAgentTabs')",
    '                })',
    '        except Exception: pass',
    "print(json.dumps({'boardState': board, 'mobileWorkspaces': mobile_ws}, ensure_ascii=False))"
  ].join('\n')
  return `if command -v python3 >/dev/null 2>&1; then python3 -c ${shq(py)}; else cat "$HOME/.claude/legal-terminal-board-state.json" 2>/dev/null || true; fi`
}

async function readRemoteBoardStateOverSsh(
  profile: SshProfile,
  localDeviceId: string
): Promise<{ overrides: Record<string, { state: 'done' | 'review'; at: number }>; remoteLiveSnapshots: LiveSessionSnapshot[] }> {
  const stdout = await execSessionSsh(profile, remoteBoardReadCommand(), 12_000, 6 * 1024 * 1024)
  if (!stdout || !stdout.trim()) return { overrides: {}, remoteLiveSnapshots: [] }
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      boardState?: unknown
      mobileWorkspaces?: unknown
      overrides?: unknown
      updatedAt?: unknown
      liveSnapshots?: unknown
      liveSnapshotsByDevice?: unknown
    }
    const isEnvelope =
      parsed && typeof parsed === 'object' && ('boardState' in parsed || 'mobileWorkspaces' in parsed)
    const boardState = (isEnvelope ? parsed.boardState : parsed) as
      | {
          overrides?: unknown
          updatedAt?: unknown
          liveSnapshots?: unknown
          liveSnapshotsByDevice?: unknown
        }
      | null
      | undefined
    const opts = { profileId: profile.id, sshLabel: profile.label }
    const fromBoard = boardState ? extractOtherDeviceLiveSnapshots(boardState, localDeviceId, opts) : []
    const fromMobileWorkspaces = isEnvelope
      ? extractMobileWorkspaceLiveSnapshots(parsed.mobileWorkspaces, opts)
      : []
    return {
      overrides: sanitizeBoardOverrides(boardState?.overrides),
      remoteLiveSnapshots: dedupeRemoteLiveSnapshots([fromBoard, fromMobileWorkspaces])
    }
  } catch {
    return { overrides: {}, remoteLiveSnapshots: [] }
  }
}

function remoteBoardMergeCommand(): string {
  const py = [
    'import glob, json, os, sys, time',
    "incoming = json.loads(sys.stdin.read() or '{}')",
    "path = os.path.expanduser('~/.claude/legal-terminal-board-state.json')",
    'os.makedirs(os.path.dirname(path), exist_ok=True)',
    "lock = path + '.lock'",
    'locked = False',
    'for _ in range(120):',
    '    try:',
    '        os.mkdir(lock); locked = True; break',
    '    except FileExistsError:',
    '        try:',
    '            if time.time() - os.stat(lock).st_mtime > 120:',
    '                os.rmdir(lock); continue',
    '        except OSError: pass',
    '        time.sleep(0.05)',
    'if not locked: sys.exit(1)',
    'out_payload = None',
    'try:',
    "    cur = {'version': 1, 'updatedAt': 0, 'overrides': {}}",
    '    try:',
    "        with open(path, encoding='utf-8') as fh:",
    '            loaded = json.load(fh)',
    '            if isinstance(loaded, dict): cur = loaded',
    '    except Exception: pass',
    '    now_ms = int(time.time() * 1000)',
    '    merged = {}',
    '    def put(k, v):',
    '        prev = merged.get(k)',
    "        if not prev or v['at'] >= prev['at']: merged[k] = v",
    "    for src in (cur.get('overrides'), incoming.get('overrides')):",
    '        if not isinstance(src, dict): continue',
    '        for k, v in src.items():',
    '            if not isinstance(k, str) or not k or not isinstance(v, dict): continue',
    "            st = v.get('state'); at = v.get('at')",
    "            if st not in ('done', 'review') or not isinstance(at, (int, float)): continue",
    "            entry = {'state': st, 'at': int(at)}",
    '            put(k, entry)',
    "            if k.startswith('session:') and k.rfind(':') > 8: put('sid:' + k[k.rfind(':')+1:], entry)",
    `    top = dict(sorted(merged.items(), key=lambda kv: kv[1]['at'], reverse=True)[:${MAX_BOARD_OVERRIDE_KEYS}])`,
    "    cur['version'] = 1",
    "    cur['updatedAt'] = now_ms",
    "    cur['overrides'] = top",
    "    dev_id = incoming.get('deviceId') if isinstance(incoming.get('deviceId'), str) and incoming.get('deviceId') else 'legacy'",
    "    buckets = cur.get('liveSnapshotsByDevice') if isinstance(cur.get('liveSnapshotsByDevice'), dict) else {}",
    "    if not buckets and isinstance(cur.get('liveSnapshots'), list) and cur.get('liveSnapshots'):",
    "        prev_at = int(cur.get('updatedAt') or now_ms)",
    "        if now_ms - prev_at <= 86400000: buckets['legacy'] = {'updatedAt': prev_at, 'snapshots': cur['liveSnapshots'][:300]}",
    '    clean_buckets = {}',
    '    for dk, bv in buckets.items():',
    '        if not isinstance(dk, str) or not dk or not isinstance(bv, dict): continue',
    "        bat = bv.get('updatedAt'); bsnaps = bv.get('snapshots')",
    '        if not isinstance(bat, (int, float)) or not isinstance(bsnaps, list): continue',
    '        if now_ms - int(bat) > 86400000: continue',
    "        clean_buckets[dk] = {'updatedAt': int(bat), 'snapshots': bsnaps[:300]}",
    "    if isinstance(incoming.get('liveSnapshots'), list):",
    "        clean_buckets[dev_id] = {'updatedAt': now_ms, 'snapshots': incoming['liveSnapshots'][:300]}",
    "    sorted_buckets = dict(sorted(clean_buckets.items(), key=lambda kv: kv[1]['updatedAt'], reverse=True)[:16])",
    "    cur['liveSnapshotsByDevice'] = sorted_buckets",
    '    combined = []; seen = set()',
    '    for bv in sorted_buckets.values():',
    "        for s in bv['snapshots']:",
    '            if not isinstance(s, dict): continue',
    "            sid = s.get('sessionId'); tid = s.get('tabId')",
    "            k = ('sid:' + str(sid)) if isinstance(sid, str) and sid else ('tab:' + str(s.get('deviceId') or '') + ':' + str(tid or ''))",
    '            if k in seen: continue',
    '            seen.add(k); combined.append(s)',
    '            if len(combined) >= 300: break',
    '        if len(combined) >= 300: break',
    "    cur['liveSnapshots'] = combined",
    "    tmp = path + '.' + str(os.getpid()) + '.tmp'",
    "    with open(tmp, 'w', encoding='utf-8') as fh: json.dump(cur, fh, ensure_ascii=False)",
    '    os.replace(tmp, path)',
    "    out_payload = {'overrides': top, 'updatedAt': now_ms, 'liveSnapshotsByDevice': sorted_buckets}",
    'finally:',
    '    try: os.rmdir(lock)',
    '    except OSError: pass',
    'mobile_ws = []',
    'cutoff = time.time() - 86400',
    "wdir = os.path.expanduser('~/.claude/legal-terminal-workspaces')",
    'if os.path.isdir(wdir):',
    "    for f in glob.glob(os.path.join(wdir, '*.json')):",
    '        try:',
    '            if os.stat(f).st_mtime < cutoff: continue',
    "            with open(f, encoding='utf-8', errors='ignore') as fh: txt = fh.read()",
    "            if '\"android\"' not in txt and 'mobile-' not in txt and '\"Android\"' not in txt: continue",
    '            w = json.loads(txt)',
    '            if isinstance(w, dict):',
    '                mobile_ws.append({',
    "                    'savedAt': w.get('savedAt'),",
    "                    'workspaceDevice': w.get('workspaceDevice'),",
    "                    'workspaceLabel': w.get('workspaceLabel'),",
    "                    'workspaceOpen': w.get('workspaceOpen'),",
    "                    'currentCase': w.get('currentCase'),",
    "                    'terminals': w.get('terminals'),",
    "                    'closedAgentTabs': w.get('closedAgentTabs')",
    '                })',
    '        except Exception: pass',
    "out_payload['mobileWorkspaces'] = mobile_ws",
    'print(json.dumps(out_payload, ensure_ascii=False))'
  ].join('\n')
  return [
    'mkdir -p "$HOME/.claude" 2>/dev/null',
    'command -v python3 >/dev/null 2>&1 || exit 0',
    `python3 -c ${shq(py)}`
  ].join('\n')
}

function pushRemoteBoardStateOverSsh(
  profile: SshProfile,
  payload: {
    deviceId: string
    overrides: Record<string, { state: 'done' | 'review'; at: number }>
    liveSnapshots?: LiveSessionSnapshot[]
  }
): Promise<{ overrides: Record<string, { state: 'done' | 'review'; at: number }>; remoteLiveSnapshots: LiveSessionSnapshot[] }> {
  return new Promise((resolve) => {
    const child = execFile(
      sshBin,
      [...buildSshArgs(profile, { usage: 'oneshot' }), remoteBoardMergeCommand()],
      { timeout: 15_000, windowsHide: true, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve({ overrides: {}, remoteLiveSnapshots: [] })
          return
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as {
            overrides?: unknown
            updatedAt?: unknown
            liveSnapshotsByDevice?: unknown
            mobileWorkspaces?: unknown
          }
          const opts = { profileId: profile.id, sshLabel: profile.label }
          const fromBoard = extractOtherDeviceLiveSnapshots(parsed, payload.deviceId, opts)
          const fromMobileWorkspaces = extractMobileWorkspaceLiveSnapshots(parsed.mobileWorkspaces, opts)
          resolve({
            overrides: sanitizeBoardOverrides(parsed?.overrides),
            remoteLiveSnapshots: dedupeRemoteLiveSnapshots([fromBoard, fromMobileWorkspaces])
          })
        } catch {
          resolve({ overrides: {}, remoteLiveSnapshots: [] })
        }
      }
    )
    child.stdin?.on('error', () => resolve({ overrides: {}, remoteLiveSnapshots: [] }))
    child.stdin?.end(JSON.stringify(payload))
  })
}

export interface PersistedActivityTimestamps {
  updatedAt?: number
  lastPromptAt?: number
}

export interface PersistedActivityState {
  version: 1
  updatedAt: number
  sidebarActivity: {
    cases: Record<string, PersistedActivityTimestamps>
    tasks: Record<string, PersistedActivityTimestamps>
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
}

let boardStateWriteChain: Promise<void> = Promise.resolve()
let activityStateWriteChain: Promise<void> = Promise.resolve()

function sharedActivityStatePath(): string {
  return join(homedir(), '.claude', 'legal-terminal-activity-state.json')
}

async function writeAtomicJson(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  await rename(tmp, file)
}

function sanitizeBoardUiState(raw: unknown): PersistedActivityState['boardUi'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const view = rec.view === 'kanban' || rec.view === 'cases' || rec.view === 'timeline' ? rec.view : undefined
  const period = rec.period === 'today' || rec.period === 'week' || rec.period === 'month' ? rec.period : undefined
  const sourceFilter =
    rec.sourceFilter === 'all' ||
    rec.sourceFilter === 'live' ||
    rec.sourceFilter === 'local' ||
    rec.sourceFilter === 'ssh' ||
    rec.sourceFilter === 'android'
      ? rec.sourceFilter
      : undefined
  const quickFilter =
    rec.quickFilter === 'all' ||
    rec.quickFilter === 'running' ||
    rec.quickFilter === 'review' ||
    rec.quickFilter === 'done'
      ? rec.quickFilter
      : undefined
  const caseFilter = typeof rec.caseFilter === 'string' ? rec.caseFilter.slice(0, 200) : undefined
  let collapsedCases: Record<string, boolean> | undefined
  if (rec.collapsedCases && typeof rec.collapsedCases === 'object' && !Array.isArray(rec.collapsedCases)) {
    collapsedCases = {}
    for (const [k, v] of Object.entries(rec.collapsedCases as Record<string, unknown>).slice(0, 200)) {
      if (typeof v === 'boolean') collapsedCases[k] = v
    }
  }
  if (!view && !period && !sourceFilter && !quickFilter && caseFilter === undefined && !collapsedCases) return undefined
  return {
    ...(view ? { view } : {}),
    ...(period ? { period } : {}),
    ...(sourceFilter ? { sourceFilter } : {}),
    ...(quickFilter ? { quickFilter } : {}),
    ...(caseFilter !== undefined ? { caseFilter } : {}),
    ...(collapsedCases ? { collapsedCases } : {})
  }
}

async function readLocalActivityState(): Promise<PersistedActivityState> {
  try {
    const raw = JSON.parse(await readFile(sharedActivityStatePath(), 'utf8')) as {
      updatedAt?: unknown
      sidebarActivity?: { cases?: unknown; tasks?: unknown }
      sessionVisits?: unknown
      boardUi?: unknown
    }
    return {
      version: 1,
      updatedAt: typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
      sidebarActivity: {
        cases: sanitizePortableActivityMap(raw?.sidebarActivity?.cases),
        tasks: sanitizePortableActivityMap(raw?.sidebarActivity?.tasks)
      },
      sessionVisits: Array.isArray(raw?.sessionVisits) ? sanitizePortableSessionVisits(raw.sessionVisits, 80) : undefined,
      boardUi: sanitizeBoardUiState(raw?.boardUi)
    }
  } catch {
    return { version: 1, updatedAt: 0, sidebarActivity: { cases: {}, tasks: {} } }
  }
}

async function readRemoteActivityStateOverSsh(
  profile: SshProfile,
  hostKey: string
): Promise<PortableActivityPayload | null> {
  const cmd = 'cat "$HOME/.claude/legal-terminal-activity-state.json" 2>/dev/null || true'
  const stdout = await execSessionSsh(profile, cmd, 12_000, 4 * 1024 * 1024)
  if (!stdout || !stdout.trim()) return null
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      sidebarActivity?: { cases?: unknown; tasks?: unknown }
      sessionVisits?: unknown
    }
    return fromRemoteHostActivityState(parsed, hostKey)
  } catch {
    return null
  }
}

function remoteActivityMergeCommand(): string {
  const py = [
    'import json, os, sys, time',
    "incoming = json.loads(sys.stdin.read() or '{}')",
    "path = os.path.expanduser('~/.claude/legal-terminal-activity-state.json')",
    'os.makedirs(os.path.dirname(path), exist_ok=True)',
    "lock = path + '.lock'",
    'locked = False',
    'for _ in range(120):',
    '    try:',
    '        os.mkdir(lock); locked = True; break',
    '    except FileExistsError:',
    '        try:',
    '            if time.time() - os.stat(lock).st_mtime > 120:',
    '                os.rmdir(lock); continue',
    '        except OSError: pass',
    '        time.sleep(0.05)',
    'if not locked: sys.exit(1)',
    'try:',
    "    cur = {'version': 1, 'updatedAt': 0, 'sidebarActivity': {'cases': {}, 'tasks': {}}}",
    '    try:',
    "        with open(path, encoding='utf-8') as fh:",
    '            loaded = json.load(fh)',
    '            if isinstance(loaded, dict): cur = loaded',
    '    except Exception: pass',
    '    def merge_map(base, inc):',
    '        out = {}',
    '        for src in (base, inc):',
    '            if not isinstance(src, dict): continue',
    '            for k, v in src.items():',
    '                if not isinstance(k, str) or not k or not isinstance(v, dict): continue',
    "                u = v.get('updatedAt'); p = v.get('lastPromptAt')",
    '                u = int(u) if isinstance(u, (int, float)) and u > 0 else 0',
    '                p = int(p) if isinstance(p, (int, float)) and p > 0 else 0',
    '                if not u and not p: continue',
    '                prev = out.get(k) or {}',
    "                nu = max(prev.get('updatedAt', 0), u)",
    "                np = max(prev.get('lastPromptAt', 0), p)",
    '                rec = {}',
    "                if nu: rec['updatedAt'] = nu",
    "                if np: rec['lastPromptAt'] = np",
    '                out[k] = rec',
    "        items = sorted(out.items(), key=lambda kv: max(kv[1].get('updatedAt', 0), kv[1].get('lastPromptAt', 0)), reverse=True)[:400]",
    '        return dict(items)',
    '    def visit_key(v):',
    "        sc = v.get('portableScope') or v.get('scope') or ''",
    "        t = v.get('task') if isinstance(v.get('task'), dict) else {}",
    "        tid = t.get('sessionId') or t.get('id') or ''",
    '        return (str(sc), str(tid))',
    '    def valid_visit(v):',
    '        if not isinstance(v, dict): return False',
    "        t = v.get('task')",
    "        return isinstance(v.get('scope'), str) and bool(v.get('scope')) and isinstance(v.get('openedAt'), (int, float)) and isinstance(t, dict) and isinstance(t.get('id'), str) and isinstance(t.get('title'), str)",
    "    cur_sa = cur.get('sidebarActivity') if isinstance(cur.get('sidebarActivity'), dict) else {}",
    "    inc_sa = incoming.get('sidebarActivity') if isinstance(incoming.get('sidebarActivity'), dict) else {}",
    "    cases = merge_map(cur_sa.get('cases'), inc_sa.get('cases'))",
    "    tasks = merge_map(cur_sa.get('tasks'), inc_sa.get('tasks'))",
    '    visits = [v for v in (cur.get("sessionVisits") if isinstance(cur.get("sessionVisits"), list) else []) if valid_visit(v)]',
    '    for iv in (incoming.get("sessionVisits") if isinstance(incoming.get("sessionVisits"), list) else []):',
    '        if not valid_visit(iv): continue',
    '        ik = visit_key(iv)',
    '        matched = -1',
    '        for idx, ev in enumerate(visits):',
    '            if visit_key(ev) == ik: matched = idx; break',
    '        if matched == -1: visits.append(iv)',
    "        elif not visits[matched].get('hidden') and not iv.get('hidden') and iv['openedAt'] > visits[matched]['openedAt']:",
    '            keep_scope = visits[matched]["scope"] if visits[matched]["scope"].startswith("{") else iv["scope"]',
    '            nv = dict(iv); nv["scope"] = keep_scope',
    '            visits[matched] = nv',
    "    visible = sorted([v for v in visits if not v.get('hidden')], key=lambda x: x['openedAt'], reverse=True)[:80]",
    "    hidden = [v for v in visits if v.get('hidden')][:80]",
    '    merged_visits = visible + hidden',
    "    cur['version'] = 1",
    "    cur['updatedAt'] = int(time.time() * 1000)",
    "    cur['sidebarActivity'] = {'cases': cases, 'tasks': tasks}",
    "    cur['sessionVisits'] = merged_visits",
    "    tmp = path + '.' + str(os.getpid()) + '.tmp'",
    "    with open(tmp, 'w', encoding='utf-8') as fh: json.dump(cur, fh, ensure_ascii=False)",
    '    os.replace(tmp, path)',
    "    print(json.dumps({'sidebarActivity': cur['sidebarActivity'], 'sessionVisits': merged_visits}, ensure_ascii=False))",
    'finally:',
    '    try: os.rmdir(lock)',
    '    except OSError: pass'
  ].join('\n')
  return [
    'mkdir -p "$HOME/.claude" 2>/dev/null',
    'command -v python3 >/dev/null 2>&1 || exit 0',
    `python3 -c ${shq(py)}`
  ].join('\n')
}

function pushRemoteActivityStateOverSsh(
  profile: SshProfile,
  hostKey: string,
  payload: PortableActivityPayload
): Promise<PortableActivityPayload | null> {
  return new Promise((resolve) => {
    const child = execFile(
      sshBin,
      [...buildSshArgs(profile, { usage: 'oneshot' }), remoteActivityMergeCommand()],
      { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as {
            sidebarActivity?: { cases?: unknown; tasks?: unknown }
            sessionVisits?: unknown
          }
          resolve(fromRemoteHostActivityState(parsed, hostKey))
        } catch {
          resolve(null)
        }
      }
    )
    child.stdin?.on('error', () => resolve(null))
    child.stdin?.end(JSON.stringify(payload))
  })
}

export async function loadTaskActivityState(): Promise<PersistedActivityState> {
  const [local, settings] = await Promise.all([
    readLocalActivityState(),
    getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  ])
  const hosts = dedupeSshProfilesByHost(settings.sshProfiles ?? [])
  if (!hosts.length) return local
  const remotes = await Promise.all(
    hosts.map(({ profile, hostKey }) => readRemoteActivityStateOverSsh(profile, hostKey).catch(() => null))
  )
  let cases = local.sidebarActivity.cases
  let tasks = local.sidebarActivity.tasks
  let visits: PortableSessionVisit[] = sanitizePortableSessionVisits(local.sessionVisits, 80)
  for (const remote of remotes) {
    if (!remote) continue
    cases = mergePortableActivityMap(cases, remote.sidebarActivity.cases)
    tasks = mergePortableActivityMap(tasks, remote.sidebarActivity.tasks)
    if (remote.sessionVisits.length) {
      visits = mergePortableSessionVisits(visits, remote.sessionVisits, 80)
    }
  }
  return {
    version: 1,
    updatedAt: Math.max(local.updatedAt, Date.now()),
    sidebarActivity: { cases, tasks },
    sessionVisits: visits.length ? visits : local.sessionVisits,
    boardUi: local.boardUi
  }
}

export function saveTaskActivityState(patch: {
  sidebarActivity?: {
    cases?: Record<string, PersistedActivityTimestamps>
    tasks?: Record<string, PersistedActivityTimestamps>
  }
  sessionVisits?: unknown[]
  boardUi?: PersistedActivityState['boardUi']
}): Promise<{ ok: boolean; state: PersistedActivityState }> {
  const run = async (): Promise<{ ok: boolean; state: PersistedActivityState }> => {
    const file = sharedActivityStatePath()
    const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
    let nextCases: Record<string, PersistedActivityTimestamps> = {}
    let nextTasks: Record<string, PersistedActivityTimestamps> = {}
    let nextVisits: PortableSessionVisit[] = []
    let next: PersistedActivityState = {
      version: 1,
      updatedAt: Date.now(),
      sidebarActivity: { cases: {}, tasks: {} }
    }
    let localOk = false
    try {
      await withSharedFileLock(file, async () => {
        const current = await readLocalActivityState()
        nextCases = mergePortableActivityMap(
          current.sidebarActivity.cases,
          sanitizePortableActivityMap(patch?.sidebarActivity?.cases)
        )
        nextTasks = mergePortableActivityMap(
          current.sidebarActivity.tasks,
          sanitizePortableActivityMap(patch?.sidebarActivity?.tasks)
        )
        nextVisits = Array.isArray(patch?.sessionVisits)
          ? sanitizePortableSessionVisits(patch.sessionVisits, 80)
          : sanitizePortableSessionVisits(current.sessionVisits, 80)
        next = {
          version: 1,
          updatedAt: Date.now(),
          sidebarActivity: { cases: nextCases, tasks: nextTasks },
          sessionVisits: nextVisits.length || Array.isArray(patch?.sessionVisits) ? nextVisits : current.sessionVisits,
          boardUi: patch && 'boardUi' in patch ? sanitizeBoardUiState(patch.boardUi) : current.boardUi
        }
        await writeAtomicJson(file, next)
        localOk = true
      })
    } catch {
      localOk = false
    }
    const syncablePatch = Boolean(patch?.sidebarActivity || Array.isArray(patch?.sessionVisits))
    const hosts = syncablePatch ? dedupeSshProfilesByHost(settings.sshProfiles ?? []) : []
    if (hosts.length) {
      const remoteResults = await Promise.all(
        hosts.map(({ profile, hostKey }) => {
          const hostPatch = toRemoteHostActivityPatch(next, hostKey)
          const hasData =
            Object.keys(hostPatch.sidebarActivity.cases).length > 0 ||
            Object.keys(hostPatch.sidebarActivity.tasks).length > 0 ||
            hostPatch.sessionVisits.length > 0
          if (!hasData) return Promise.resolve(null)
          return pushRemoteActivityStateOverSsh(profile, hostKey, hostPatch).catch(() => null)
        })
      )
      const beforeJson = JSON.stringify([nextCases, nextTasks, nextVisits])
      for (const remote of remoteResults) {
        if (!remote) continue
        nextCases = mergePortableActivityMap(nextCases, remote.sidebarActivity.cases)
        nextTasks = mergePortableActivityMap(nextTasks, remote.sidebarActivity.tasks)
        if (remote.sessionVisits.length) {
          nextVisits = mergePortableSessionVisits(nextVisits, remote.sessionVisits, 80)
        }
      }
      if (JSON.stringify([nextCases, nextTasks, nextVisits]) !== beforeJson) {
        try {
          await withSharedFileLock(file, async () => {
            const latest = await readLocalActivityState()
            nextCases = mergePortableActivityMap(latest.sidebarActivity.cases, nextCases)
            nextTasks = mergePortableActivityMap(latest.sidebarActivity.tasks, nextTasks)
            nextVisits = mergePortableSessionVisits(
              sanitizePortableSessionVisits(latest.sessionVisits, 80),
              nextVisits,
              80
            )
            next = {
              version: 1,
              updatedAt: Date.now(),
              sidebarActivity: { cases: nextCases, tasks: nextTasks },
              sessionVisits: nextVisits,
              boardUi: latest.boardUi ?? next.boardUi
            }
            await writeAtomicJson(file, next)
            localOk = true
          })
        } catch {
          /* keep previous localOk */
        }
      }
    }
    return { ok: localOk, state: next }
  }
  const queued = activityStateWriteChain.then(run, run)
  activityStateWriteChain = queued.then(() => undefined, () => undefined)
  return queued
}

export async function loadSharedBoardState(): Promise<{
  version: 1
  updatedAt: number
  overrides: Record<string, { state: 'done' | 'review'; at: number }>
  liveSnapshots?: LiveSessionSnapshot[]
  remoteLiveSnapshots?: LiveSessionSnapshot[]
}> {
  const deviceId = await getSyncDeviceId()
  const [local, settings] = await Promise.all([
    readLocalBoardState(deviceId),
    getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
  ])
  const hosts = dedupeSshProfilesByHost(settings.sshProfiles ?? [])
  const remoteResults = await Promise.all(
    hosts.map(({ profile }) =>
      readRemoteBoardStateOverSsh(profile, deviceId).catch(() => ({ overrides: {}, remoteLiveSnapshots: [] }))
    )
  )
  let mergedOverrides = local.overrides
  const remoteLiveLists: LiveSessionSnapshot[][] = [local.remoteLiveSnapshots]
  for (const r of remoteResults) {
    mergedOverrides = mergeBoardOverridesMap(mergedOverrides, r.overrides)
    if (r.remoteLiveSnapshots.length) remoteLiveLists.push(r.remoteLiveSnapshots)
  }
  return {
    version: 1,
    updatedAt: Math.max(local.updatedAt, Date.now()),
    overrides: mergedOverrides,
    liveSnapshots: local.liveSnapshots,
    remoteLiveSnapshots: dedupeRemoteLiveSnapshots(remoteLiveLists)
  }
}

export function saveSharedBoardState(patch: {
  overrides?: Record<string, { state: 'done' | 'review'; at: number }>
  liveSnapshots?: unknown[]
}): Promise<{
  ok: boolean
  state: {
    version: 1
    updatedAt: number
    overrides: Record<string, { state: 'done' | 'review'; at: number }>
    liveSnapshots?: LiveSessionSnapshot[]
    remoteLiveSnapshots?: LiveSessionSnapshot[]
  }
}> {
  const run = async (): Promise<{
    ok: boolean
    state: {
      version: 1
      updatedAt: number
      overrides: Record<string, { state: 'done' | 'review'; at: number }>
      liveSnapshots?: LiveSessionSnapshot[]
      remoteLiveSnapshots?: LiveSessionSnapshot[]
    }
  }> => {
    const deviceId = await getSyncDeviceId()
    const settings = await getSettings().catch(() => ({}) as { sshProfiles?: SshProfile[] })
    const file = sharedBoardStatePath()
    const hasLivePatch = Array.isArray(patch?.liveSnapshots)
    const sanitizedPatchOverrides = patch?.overrides ? sanitizeBoardOverrides(patch.overrides) : undefined
    const sanitizedPatchLive = hasLivePatch
      ? sanitizeLiveSnapshotsList(patch.liveSnapshots, 300).map((s) => ({ ...s, deviceId }))
      : undefined
    let nextOverrides: Record<string, { state: 'done' | 'review'; at: number }> = sanitizedPatchOverrides ?? {}
    let nextOwnLive: LiveSessionSnapshot[] | undefined = sanitizedPatchLive
    let localOtherLive: LiveSessionSnapshot[] = []
    let localOk = false
    // Persist locally immediately under cross-process lock BEFORE waiting on SSH so a crash or concurrent SSH push never drops board state.
    try {
      await withSharedFileLock(file, async () => {
        const current = await readLocalBoardState(deviceId)
        const now = Date.now()
        nextOverrides = sanitizedPatchOverrides
          ? mergeBoardOverridesMap(current.overrides, sanitizedPatchOverrides)
          : current.overrides
        nextOwnLive = sanitizedPatchLive ?? current.liveSnapshots
        localOtherLive = current.remoteLiveSnapshots
        const nextBuckets: Record<string, DeviceLiveSnapshotsBucket> = { ...(current.liveSnapshotsByDevice ?? {}) }
        if (hasLivePatch && nextOwnLive) {
          nextBuckets[deviceId] = { updatedAt: now, snapshots: nextOwnLive }
        }
        const combinedLocalLive = Object.keys(nextBuckets).length
          ? combineDeviceBucketsToLiveSnapshots(nextBuckets, nextOverrides)
          : nextOwnLive
        await writeAtomicJson(file, {
          version: 1 as const,
          updatedAt: now,
          overrides: nextOverrides,
          liveSnapshots: combinedLocalLive,
          ...(Object.keys(nextBuckets).length ? { liveSnapshotsByDevice: nextBuckets } : {})
        })
        localOk = true
      })
    } catch {
      localOk = false
    }
    const hosts = dedupeSshProfilesByHost(settings.sshProfiles ?? [])
    const remoteLiveLists: LiveSessionSnapshot[][] = [localOtherLive]
    if (hosts.length) {
      const remoteMerged = await Promise.all(
        hosts.map(({ profile, profileIds }) => {
          // Only push sessions that actually belong to this SSH host, in host-canonical plain-path form.
          const hostLive =
            hasLivePatch && nextOwnLive
              ? nextOwnLive
                  .filter((item) => Boolean(item.profileId && profileIds.has(item.profileId)))
                  .map(({ profileId: _pid, sshLabel: _lbl, remoteLive: _rl, ...rest }) => ({
                    ...rest,
                    deviceId
                  }))
              : undefined
          return pushRemoteBoardStateOverSsh(profile, {
            deviceId,
            overrides: nextOverrides,
            ...(hostLive !== undefined ? { liveSnapshots: hostLive } : {})
          }).catch(() => ({ overrides: {}, remoteLiveSnapshots: [] }))
        })
      )
      const beforeRemoteJson = JSON.stringify(nextOverrides)
      for (const r of remoteMerged) {
        nextOverrides = mergeBoardOverridesMap(nextOverrides, r.overrides)
        if (r.remoteLiveSnapshots.length) remoteLiveLists.push(r.remoteLiveSnapshots)
      }
      if (JSON.stringify(nextOverrides) !== beforeRemoteJson) {
        try {
          await withSharedFileLock(file, async () => {
            const latest = await readLocalBoardState(deviceId)
            const now = Date.now()
            nextOverrides = mergeBoardOverridesMap(latest.overrides, nextOverrides)
            const latestBuckets: Record<string, DeviceLiveSnapshotsBucket> = { ...(latest.liveSnapshotsByDevice ?? {}) }
            const combinedLocalLive = Object.keys(latestBuckets).length
              ? combineDeviceBucketsToLiveSnapshots(latestBuckets, nextOverrides)
              : latest.liveSnapshots
            await writeAtomicJson(file, {
              version: 1 as const,
              updatedAt: now,
              overrides: nextOverrides,
              liveSnapshots: combinedLocalLive,
              ...(Object.keys(latestBuckets).length ? { liveSnapshotsByDevice: latestBuckets } : {})
            })
            if (latest.remoteLiveSnapshots.length) remoteLiveLists[0] = latest.remoteLiveSnapshots
            localOk = true
          })
        } catch {
          // keep previous localOk
        }
      }
    }
    return {
      ok: localOk,
      state: {
        version: 1 as const,
        updatedAt: Date.now(),
        overrides: nextOverrides,
        liveSnapshots: nextOwnLive,
        remoteLiveSnapshots: dedupeRemoteLiveSnapshots(remoteLiveLists)
      }
    }
  }
  const queued = boardStateWriteChain.then(run, run)
  boardStateWriteChain = queued.then(() => undefined, () => undefined)
  return queued
}
