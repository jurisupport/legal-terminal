import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { WorkLogDay, WorkLogItem, WorkLogProvider } from './workLogData'

type Ref = { discover?: boolean; sessionId: string; sourceKey: string; provider: WorkLogProvider }
type Event = { at: number; kind: 'user' | 'assistant' | 'tool' | 'work' | 'break' }
type Projection = { sessionKey: string; provider: WorkLogProvider; events: Event[] }
type Scope = { accountId: string; contractId: string }
type Contract = { id: string; caseId: string; caseName: string; clientName: string; title: string; startDate: string; endDate: string }
type Totals = { created: number; minutes: number; duplicates: number; locked: number }
type Grant = Scope & { digest: string; length: number }
type Connection = {
  list: unknown
  sync: (payload: Scope & Projection, allowed: () => boolean) => Promise<unknown>
}
export type WorkTimeRequest = Ref & (
  | { action: 'status' | 'contracts' | 'unlink' }
  | ({ action: 'once' | 'link' } & Scope)
)
export type WorkTimeResult = {
  linked: boolean
  error?: string
  accountId?: string
  contractId?: string
  contracts?: Contract[]
  result?: Totals
  unchanged?: boolean
}
export type WorkTimeApi = (request: WorkTimeRequest) => Promise<WorkTimeResult>

const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const keyOf = (ref: Ref) => hash([ref.provider, ref.sourceKey, ref.sessionId])
const failure = '쥬리서포트 계정과 자문계약 접근 권한, 연동 버전을 확인해 주세요.'
const tooLong = '16MB, 50,000줄 또는 활동 5,000건을 넘는 세션은 전송하지 않습니다.'
const invalid = '세션 기록을 읽을 수 없습니다. 기록 형식과 연결 상태를 확인하세요.'
const saveFailed = '연동 해제를 저장하지 못했습니다. 이 기기의 전송은 멈췄지만 다음 실행 전까지 다시 해제해 주세요.'
const timeSpent = '같은 세션의 전송이 진행 중입니다. 잠시 후 확인하세요.'
const changed = '기존 활동의 순서나 시각이 달라졌습니다. 자동 연동을 해제하고 기록을 확인하세요.'
const kind = new Set(['user', 'assistant', 'tool', 'work', 'break'])

function refFrom(item: WorkLogItem): Ref | undefined {
  if (item.board || !item.sessionId || (item.sshLabel && !item.profileId)) return
  return { ...(!item.provider && item.profileId ? { discover: true } : {}), sessionId: item.sessionId, sourceKey: item.profileId ? 'profile:' + item.profileId : 'local', provider: item.provider ?? 'claude' }
}

function normalizeList(value: unknown) {
  const data = value as { accountId: string; contracts: Contract[] }
  if (!uuid(data?.accountId) || !Array.isArray(data.contracts)) throw new Error()
  const contracts = data.contracts.map(c => {
    if (!uuid(c?.id) || !uuid(c.caseId) || typeof c.title !== 'string' || typeof c.clientName !== 'string' ||
        ![c.startDate, c.endDate].every(v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v))) throw new Error()
    return { id: c.id, caseId: c.caseId, caseName: typeof c.caseName === 'string' ? c.caseName : '',
      clientName: c.clientName, title: c.title, startDate: c.startDate, endDate: c.endDate }
  })
  return { accountId: data.accountId, contracts }
}

function totals(raw: unknown): Totals {
  const t = raw as Totals
  if (![t?.created, t?.minutes, t?.duplicates, t?.locked].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error()
  return { created: t.created, minutes: t.minutes, duplicates: t.duplicates, locked: t.locked }
}

/** Only this computer remembers explicit grants. No names, prompts, file paths, tokens or event lists on disk. */
export class WorkTimeLinks {
  private readonly grants = new Map<string, Grant>()
  private readonly visible = new Map<string, Ref>()
  private readonly running = new Set<string>()
  private readonly once = new Set<string>()
  private readonly messages = new Map<string, string>()
  private generation = 0
  private refreshAt = 0
  private refreshing = false
  private loaded = false

  private readonly file: () => string
  private readonly connect: () => Promise<Connection>
  private readonly extract: (ref: Ref) => Promise<Projection>

  constructor(file: () => string, connect: () => Promise<Connection>, extract: (ref: Ref) => Promise<Projection>) {
    this.file = file
    this.connect = connect
    this.extract = extract
  }

  private load() {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.file())) return
    try {
      const rows: [string, Grant][] = JSON.parse(readFileSync(this.file(), 'utf8'))
      if (!Array.isArray(rows)) return
      for (const [key, row] of rows) {
        if (!hex(key) || !uuid(row?.accountId) || !uuid(row.contractId) || !hex(row.digest) ||
            !Number.isSafeInteger(row.length) || row.length < 1 || row.length > 5000) continue
        this.grants.set(key, { accountId: row.accountId, contractId: row.contractId, digest: row.digest, length: row.length })
      }
    } catch { this.grants.clear() }
  }

  private persist() {
    const file = this.file()
    const tmp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify([...this.grants]), { flag: 'wx', mode: 0o600 })
      renameSync(tmp, file)
    } finally { rmSync(tmp, { force: true }) }
  }

  reset() {
    this.generation++
    this.grants.clear()
    this.visible.clear()
    this.once.clear()
    this.messages.clear()
    this.loaded = true
    this.refreshAt = 0
    try { rmSync(this.file(), { force: true }) } catch { /* Do not allow a storage failure to interrupt credential rotation. */ }
  }

  private async account() {
    const generation = this.generation
    const connection = await this.connect()
    if (this.generation !== generation) throw new Error()
    const { accountId, contracts } = normalizeList(connection.list)
    if ([...this.grants.values()].some(g => g.accountId !== accountId)) {
      this.reset()
      throw new Error()
    }
    return { accountId, contracts, sync: connection.sync, generation }
  }

  async request(req: WorkTimeRequest): Promise<WorkTimeResult> {
    this.load()
    const key = keyOf(req)
    if (req.action === 'unlink') {
      this.generation++ // cancel queued reads and writes before the next MCP dispatch
      this.grants.delete(key)
      this.messages.delete(key)
      try { this.persist() }
      catch {
        this.messages.set(key, saveFailed)
        return { linked: true, error: saveFailed }
      }
      return { linked: false }
    }
    if (this.messages.get(key) === saveFailed) return { linked: true, error: saveFailed }
    const ref = this.visible.get(key)
    const grant = this.grants.get(key)
    if (!ref) return { linked: !!grant, error: '날짜별 기록에서 세션을 다시 선택하세요.' }
    if (req.action === 'status') return { linked: !!grant, error: this.messages.get(key) }
    try {
      const account = await this.account()
      if (req.action === 'contracts') return { linked: !!grant, accountId: account.accountId,
        contracts: account.contracts, contractId: grant?.contractId }
      if ((req.action !== 'link' && req.action !== 'once') || !uuid(req.contractId) ||
          req.accountId !== account.accountId || !account.contracts.some(c => c.id === req.contractId)) throw new Error()
      if (grant && grant.contractId !== req.contractId) return { linked: true, error: '기존 계약 연결을 먼저 해제하세요.' }
      return await this.push(ref, req.contractId, account, req.action === 'link' || !!grant)
    } catch { return { linked: this.grants.has(key), error: failure } }
  }

  private async push(ref: Ref, contractId: string, account: Awaited<ReturnType<WorkTimeLinks['account']>>, link: boolean): Promise<WorkTimeResult> {
    const key = keyOf(ref)
    const previous = this.grants.get(key)
    const allowed = () => account.generation === this.generation && previous === this.grants.get(key)
    if (this.running.has(key)) return { linked: !!previous, error: timeSpent }
    this.running.add(key)
    let problem = invalid
    try {
      if (!allowed()) throw new Error()
      const projection = await this.extract(ref)
      if (!allowed() || !hex(projection.sessionKey) || !['claude', 'codex', 'antigravity'].includes(projection.provider) ||
          (!ref.discover && projection.provider !== ref.provider) || projection.events.length < 2) throw new Error()
      if (projection.events.length > 5000) throw new Error(tooLong)
      const events = projection.events.map(({ at, kind: k }) => ({ at, kind: k }))
      if (events.some((v,i) => !kind.has(v.kind) || !Number.isSafeInteger(v.at) || v.at < 0 ||
          v.at > Date.now() || (i > 0 && v.at < events[i-1].at))) throw new Error()
      const fingerprint = (items: Event[]) => hash(ref.discover ? [projection.provider, items] : items)
      const digest = fingerprint(events)
      if (previous && fingerprint(events.slice(0, previous.length)) !== previous.digest) {
        this.messages.set(key, changed)
        return { linked: true, error: changed }
      }
      const receipt = hash([key, account.accountId, contractId, digest])
      if (previous?.digest === digest || (!link && this.once.has(receipt))) {
        this.messages.delete(key)
        return { linked: !!previous, unchanged: true }
      }
      // The last acknowledged event anchors the first new interval. Never discard a changed prefix.
      const delta = previous ? events.slice(previous.length - 1) : events
      problem = failure
      const result = totals(await account.sync({ accountId: account.accountId, contractId,
        sessionKey: projection.sessionKey, provider: projection.provider, events: delta }, allowed))
      if (!allowed()) throw new Error()
      if (!link) this.once.add(receipt)
      if (link) {
        this.grants.set(key, { accountId: account.accountId, contractId, digest, length: events.length })
        try { this.persist() }
        catch {
          if (previous) this.grants.set(key, previous)
          else this.grants.delete(key)
          return { linked: !!previous, result, error: '전송했지만 자동 연동 설정은 저장하지 못했습니다.' }
        }
      }
      this.messages.delete(key)
      return { linked: link, result }
    } catch (e) {
      if (e instanceof Error && e.message.includes('5,000')) problem = tooLong
      if (allowed()) this.messages.set(key, problem)
      return { linked: this.grants.has(key), error: problem }
    } finally { this.running.delete(key) }
  }

  /** Work log reads never await the network. Quick cached snapshots do not schedule uploads. */
  observe(days: WorkLogDay[], quick: boolean) {
    this.load()
    const candidates = new Map<string, Ref>()
    for (const day of days) for (const item of day.items) {
      const ref = refFrom(item)
      if (!ref) continue
      const key = keyOf(ref)
      this.visible.set(key, ref)
      if (this.grants.has(key)) candidates.set(key, ref)
    }
    if (quick || !candidates.size || this.refreshing || Date.now() < this.refreshAt) return
    this.refreshing = true
    this.refreshAt = Date.now() + 60000
    void this.account().then(async account => {
      for (const [key, ref] of candidates) {
        const grant = this.grants.get(key)
        if (!grant || this.generation !== account.generation) continue
        if (!account.contracts.some(c => c.id === grant.contractId)) {
          this.messages.set(key, failure)
          continue
        }
        await this.push(ref, grant.contractId, account, true)
      }
    }).catch(() => {
      for (const key of candidates.keys()) if (this.grants.has(key)) this.messages.set(key, failure)
    }).finally(() => { this.refreshing = false })
  }
}
