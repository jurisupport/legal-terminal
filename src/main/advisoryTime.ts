import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { findAdvisorySessionFile, readRemoteAdvisoryTiming } from './sessions'
import { MAX_TIME_BYTES, MAX_TIME_LINES, timeCodes, type TimeProvider } from './advisoryTimeRemote'

export interface AdvisoryTimeInput {
  provider: string
  sessionId: string
  sourceKey: string
  discover?: boolean
}

type TimeKind = 'user' | 'assistant' | 'tool' | 'break'
export interface AdvisoryTimeEvent { at: number; kind: TimeKind }
export interface AdvisoryTimeResult {
  provider: TimeProvider
  sessionKey: string
  events: AdvisoryTimeEvent[]
}

type Entry = Record<string, unknown>
const isEntry = (v: unknown): v is Entry => typeof v === 'object' && !!v && !Array.isArray(v)
class ProjectionError extends Error {}
const fail = (): never => { throw new ProjectionError('이 세션의 형식과 식별 정보, 작업 시각을 확인하세요.') }
const tooLarge = (): never => { throw new ProjectionError('16MB, 기록 50,000줄 또는 활동 5,000건을 넘는 세션은 자동 산정하지 않습니다.') }

async function readLocal(provider: TimeProvider, id: string): Promise<unknown[]> {
  const file = await findAdvisorySessionFile(provider, id)
  if (!file) return fail()
  // Disallow symlinks at every level, including an otherwise valid JSONL entry.
  const expected = join(await realpath(homedir()), relative(homedir(), file))
  if (await realpath(file) !== expected) return fail()
  const fh = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = await fh.stat()
    if (!before.isFile() || before.nlink !== 1) return fail()
    if (before.size > MAX_TIME_BYTES) return tooLarge()
    const bytes = Buffer.alloc(before.size)
    const { bytesRead } = await fh.read(bytes, 0, bytes.length, 0)
    const after = await fh.stat()
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return fail()
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return project(raw, provider, id)
  } finally { await fh.close() }
}

// Mirror the remote projection. Only timing pairs survive either reader.
function project(raw: string, provider: TimeProvider, id: string): unknown[] {
  const lines = raw.trim().split(/\r?\n/, MAX_TIME_LINES + 1)
  if (lines.length > MAX_TIME_LINES) return tooLarge()
  const events: unknown[] = []
  const users = new Set<string>()
  for (const line of lines) {
    if (!line.trim()) continue
    const item: unknown = JSON.parse(line)
    if (!isEntry(item)) return fail()
    const { type, message, payload, timestamp } = item
    if (item.isSidechain || item.isMeta || item.agentId || item.isCompactSummary) continue
    if ([item.sessionId, item.session_id].some(s => s != null && s !== id)) return fail()
    if (item.userId != null) {
      if (typeof item.userId !== 'string') return fail()
      users.add(item.userId)
      if (users.size > 1) return fail()
    }
    if (provider === 'codex') {
      if (type === 'session_meta') {
        if (!isEntry(payload) || payload.id !== id || payload.parent_thread_id ||
            payload.source === 'subagent' || (isEntry(payload.source) && 'subagent' in payload.source)) return fail()
      } else if (type === 'event_msg') {
        if (!isEntry(payload) || typeof payload.type !== 'string') return fail()
        if (payload.agent_id || payload.is_subagent) continue
        if (payload.session_id != null && payload.session_id !== id) return fail()
        if (payload.type === 'item_completed') {
          const item = payload.item
          if (!isEntry(item)) return fail()
          events.push([timestamp, item.type === 'UserMessage' ? 'user'
            : ['AgentMessage', 'McpToolCall', 'CommandExecution', 'Reasoning', 'Extension'].includes(String(item.type)) ? 'tool' : 'break'])
        } else if (payload.type === 'agent_message') {
          events.push([timestamp, payload.phase === 'final_answer' ? 'assistant' : 'tool'])
        } else if (!timeCodes.ignore.includes(payload.type)) {
          const k = timeCodes.user.includes(payload.type) ? 'user'
            : timeCodes.assistant.includes(payload.type) ? 'assistant'
            : timeCodes.tool.includes(payload.type) ? 'tool'
            : payload.type === 'task_started' ? 'start' : 'break'
          events.push([timestamp, k])
        }
      } else if (!timeCodes.codexIgnore.includes(String(type))) return fail()
    } else if (provider === 'claude') {
      if (type !== 'user' && type !== 'assistant') {
        if (!timeCodes.claudeIgnore.includes(String(type))) return fail()
        continue
      }
      if (!isEntry(message) || message.role !== type) return fail()
      const blocks = Array.isArray(message.content) ? message.content : []
      const tool = blocks.some(b => isEntry(b) && (b.type === 'tool_result' || b.type === 'tool_use'))
      const text = typeof message.content === 'string' ? message.content
        : blocks.filter(b => isEntry(b) && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ')
      const k = item.error || item.isApiErrorMessage ? 'break'
        : tool || 'toolUseResult' in item || message.stop_reason === 'tool_use' ? 'tool'
        : type === 'user' ? (isHuman(text) ? 'user' : 'break')
        : ['end_turn', 'stop_sequence'].includes(String(message.stop_reason)) && text.trim() ? 'assistant' : 'tool'
      events.push([timestamp, k])
    } else {
      if (type === 'USER_INPUT') {
        events.push([item.created_at, typeof item.content === 'string' && isHuman(item.content) ? 'user' : 'break'])
      } else if (type === 'PLANNER_RESPONSE') {
        const k = item.error || (item.status != null && item.status !== 'DONE') ? 'break' : Array.isArray(item.tool_calls) && item.tool_calls.length ? 'tool'
          : typeof item.content === 'string' && item.content.trim() ? 'assistant' : 'break'
        events.push([item.created_at, k])
      } else if (item.created_at != null) events.push([item.created_at, 'tool'])
    }
  }
  return events
}

function isHuman(text: string): boolean {
  return !!text.trim() && !new RegExp(timeCodes.noise, 'i').test(text.trim())
}

function verifiedEvents(pairs: unknown, provider: TimeProvider): AdvisoryTimeEvent[] {
  if (!Array.isArray(pairs) || pairs.length > MAX_TIME_LINES) return fail()
  const now = Date.now()
  const events: AdvisoryTimeEvent[] = []
  let pendingStart = false
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return fail()
    const [t, k] = pair
    if (k !== 'user' && k !== 'assistant' && k !== 'tool' && k !== 'break' && k !== 'start') return fail()
    if (typeof t !== 'string' && !(typeof t === 'number' && provider === 'antigravity')) return fail()
    if (typeof t === 'string' && !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(t)) return fail()
    const at = typeof t === 'number' ? t : Date.parse(t)
    const previous = events.at(-1)
    if (!Number.isSafeInteger(at) || at < 1000000000000 || at > now) return fail()
    if (typeof t === 'string' && new Date(t.slice(0, 10)).toISOString().slice(0, 10) !== t.slice(0, 10)) return fail()
    if (previous && at < previous.at) {
      if (provider !== 'antigravity') return fail()
      // Antigravity may append an earlier input after a newer step. Drop both
      // edges of the ambiguous interval and retain its high-water mark. This
      // prevents charging a newly adjacent pair, including on a second reversal.
      while (events.length && events[events.length - 1].at >= at) events.pop()
      events.push({ at: previous.at, kind: 'break' })
      continue
    }
    if (k === 'user' && pendingStart && previous && at - previous.at <= 5000) events.pop()
    pendingStart = k === 'start'
    const kind = k === 'start' ? 'tool' : k
    if (events.at(-1)?.at === at && events.at(-1)?.kind === kind) {
      pendingStart = false
      continue
    }
    events.push({ at, kind })
  }
  // A live Codex file can end between task_started and user_message. Never persist
  // that provisional marker in the sync prefix; the next read may collapse it.
  if (pendingStart) events.pop()
  if (events.length > 5000) return tooLarge()
  if (events.length < 2 || !events.some(e => e.kind === 'user')) {
    throw new ProjectionError('사용자 지시와 작업 시각이 충분한 세션을 선택하세요.')
  }
  return events
}

export async function readAdvisoryTime(input: AdvisoryTimeInput): Promise<AdvisoryTimeResult> {
  try {
    const { sessionId, sourceKey } = input
    if (input.provider !== 'claude' && input.provider !== 'codex' && input.provider !== 'antigravity') return fail()
    let provider: TimeProvider = input.provider
    if (typeof sessionId !== 'string' || typeof sourceKey !== 'string') return fail()
    const discover = sourceKey !== 'local' && input.discover === true
    let pairs = sourceKey === 'local' ? await readLocal(provider, sessionId)
      : await readRemoteAdvisoryTiming(sourceKey, provider, sessionId, discover)
    if (discover) {
      if (!isEntry(pairs) || (pairs.provider !== 'codex' && pairs.provider !== 'claude' && pairs.provider !== 'antigravity')) return fail()
      provider = pairs.provider
      pairs = pairs.events
    }
    const events = verifiedEvents(pairs, provider)
    const sessionKey = createHash('sha256').update(provider + ':' + sessionId).digest('hex')
    return { sessionKey, provider, events }
  } catch (error) {
    if (error instanceof ProjectionError) throw error
    // Never propagate provider, SSH, filesystem or JSON exceptions to the client.
    throw new Error('세션을 안전하게 읽을 수 없습니다. 기록과 연결 상태를 확인하세요.')
  }
}
