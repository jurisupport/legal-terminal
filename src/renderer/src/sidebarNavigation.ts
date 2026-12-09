import type { SidebarCase, SidebarTask } from './CaseSidebar'

export type SidebarSortMode = 'updated' | 'prompt' | 'custom'

export const SIDEBAR_SORT_OPTIONS: readonly { value: SidebarSortMode; label: string }[] = [
  { value: 'updated', label: '최신 업데이트' },
  { value: 'prompt', label: '최신 프롬프트' },
  { value: 'custom', label: '임의' }
]

export const CASE_ORDER_KEY = 'lt:case-tab-order'
export const CLOSED_CASE_ORDER_KEY = 'lt:case-closed-order'
export const TASK_ORDER_KEY = 'lt:case-task-order'
export const CASE_SORT_KEY = 'lt:case-sidebar-case-sort'
export const TASK_SORT_KEY = 'lt:case-sidebar-task-sort'
export const SIDEBAR_ACTIVITY_KEY = 'lt:case-sidebar-activity'
export const SESSION_VISITS_KEY = 'lt:session-visits'

const MAX_ACTIVITY_ENTRIES = 400

export interface SidebarActivityTimestamps {
  updatedAt?: number
  lastPromptAt?: number
}

export interface SidebarActivityStore {
  cases: Record<string, SidebarActivityTimestamps>
  tasks: Record<string, SidebarActivityTimestamps>
}

export interface SessionVisit {
  scope: string
  portableScope?: string
  task: SidebarTask
  openedAt: number
  hidden?: true
}

function readSaved(key: string): unknown[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value : []
  } catch { return [] }
}

function readSavedObject(key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}

function isSidebarSortMode(value: unknown): value is SidebarSortMode {
  return value === 'updated' || value === 'prompt' || value === 'custom'
}

export function readSidebarSortMode(key: string, fallback: SidebarSortMode): SidebarSortMode {
  try {
    const value = localStorage.getItem(key)
    return isSidebarSortMode(value) ? value : fallback
  } catch { return fallback }
}

export function writeSidebarSortMode(key: string, mode: SidebarSortMode): void {
  try { localStorage.setItem(key, mode) } catch { /* 정렬 기준은 현재 창에서 유지합니다. */ }
}

export function readCaseOrder(): string[] {
  return [...new Set(readSaved(CASE_ORDER_KEY).filter((id): id is string => typeof id === 'string'))]
}

export function readClosedCaseOrder(): string[] {
  return [...new Set(readSaved(CLOSED_CASE_ORDER_KEY).filter((id): id is string => typeof id === 'string'))]
}

export function writeClosedCaseOrder(order: readonly string[]): void {
  try { localStorage.setItem(CLOSED_CASE_ORDER_KEY, JSON.stringify([...new Set(order)])) } catch { /* ignore */ }
}

export function readTaskOrders(): Record<string, string[]> {
  const raw = readSavedObject(TASK_ORDER_KEY)
  const out: Record<string, string[]> = {}
  for (const [scope, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue
    const ids = [...new Set(list.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    if (ids.length) out[scope] = ids
  }
  return out
}

export function writeTaskOrders(orders: Record<string, string[]>): void {
  try { localStorage.setItem(TASK_ORDER_KEY, JSON.stringify(orders)) } catch { /* ignore */ }
}

function sanitizeActivityMap(raw: unknown): Record<string, SidebarActivityTimestamps> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, SidebarActivityTimestamps> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0 ? rec.updatedAt : undefined
    const lastPromptAt = typeof rec.lastPromptAt === 'number' && Number.isFinite(rec.lastPromptAt) && rec.lastPromptAt > 0 ? rec.lastPromptAt : undefined
    if (updatedAt || lastPromptAt) out[key] = { ...(updatedAt ? { updatedAt } : {}), ...(lastPromptAt ? { lastPromptAt } : {}) }
  }
  return out
}

export function readSidebarActivity(): SidebarActivityStore {
  const raw = readSavedObject(SIDEBAR_ACTIVITY_KEY)
  return {
    cases: sanitizeActivityMap(raw.cases),
    tasks: sanitizeActivityMap(raw.tasks)
  }
}

export function writeSidebarActivity(store: SidebarActivityStore): void {
  try { localStorage.setItem(SIDEBAR_ACTIVITY_KEY, JSON.stringify(store)) } catch { /* ignore */ }
}

function trimActivityMap(map: Record<string, SidebarActivityTimestamps>): Record<string, SidebarActivityTimestamps> {
  const entries = Object.entries(map)
  if (entries.length <= MAX_ACTIVITY_ENTRIES) return map
  entries.sort((a, b) => Math.max(b[1].updatedAt ?? 0, b[1].lastPromptAt ?? 0) - Math.max(a[1].updatedAt ?? 0, a[1].lastPromptAt ?? 0))
  return Object.fromEntries(entries.slice(0, MAX_ACTIVITY_ENTRIES))
}

export function mergeSidebarActivity(
  store: SidebarActivityStore,
  updates: { cases?: Record<string, SidebarActivityTimestamps>; tasks?: Record<string, SidebarActivityTimestamps> }
): SidebarActivityStore {
  const mergeMap = (
    base: Record<string, SidebarActivityTimestamps>,
    patch?: Record<string, SidebarActivityTimestamps>
  ): { next: Record<string, SidebarActivityTimestamps>; changed: boolean } => {
    if (!patch) return { next: base, changed: false }
    let next = base
    let changed = false
    for (const [key, value] of Object.entries(patch)) {
      if (!key) continue
      const prev = next[key]
      const updatedAt = Math.max(prev?.updatedAt ?? 0, value.updatedAt ?? 0) || undefined
      const lastPromptAt = Math.max(prev?.lastPromptAt ?? 0, value.lastPromptAt ?? 0) || undefined
      if (!updatedAt && !lastPromptAt) continue
      if (prev?.updatedAt === updatedAt && prev?.lastPromptAt === lastPromptAt) continue
      if (!changed) {
        next = { ...base }
        changed = true
      }
      next[key] = { ...(updatedAt ? { updatedAt } : {}), ...(lastPromptAt ? { lastPromptAt } : {}) }
    }
    return { next: changed ? trimActivityMap(next) : base, changed }
  }
  const cases = mergeMap(store.cases, updates.cases)
  const tasks = mergeMap(store.tasks, updates.tasks)
  if (!cases.changed && !tasks.changed) return store
  return { cases: cases.next, tasks: tasks.next }
}

export function sidebarTaskKey(task: Pick<SidebarTask, 'id' | 'sessionId'>): string {
  return task.sessionId ? `session:${task.sessionId}` : task.id
}

export function orderCaseTabs<T extends { id: string }>(tabs: readonly T[], order: readonly string[]): T[] {
  const ranks = new Map(order.map((id, index) => [id, index]))
  return [...tabs].sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length))
}

export function moveCaseTab(order: readonly string[], from: string, to: string): string[] {
  const next = [...order]
  const fromIndex = next.indexOf(from), toIndex = next.indexOf(to)
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return next
  next.splice(toIndex, 0, ...next.splice(fromIndex, 1))
  return next
}

export function sortSidebarCases(
  cases: readonly SidebarCase[],
  mode: SidebarSortMode,
  closedOrder: readonly string[] = []
): SidebarCase[] {
  const closedRanks = mode === 'custom' ? new Map(closedOrder.map((id, index) => [id, index])) : undefined
  return [...cases].sort((a, b) => {
    const openDiff = Number(b.open) - Number(a.open)
    if (openDiff) return openDiff
    const updatedA = a.updatedAt || 0
    const updatedB = b.updatedAt || 0
    const promptA = a.lastPromptAt || 0
    const promptB = b.lastPromptAt || 0
    if (mode === 'updated') {
      return (updatedB - updatedA) || (promptB - promptA) || ((a.openOrder ?? 0) - (b.openOrder ?? 0))
    }
    if (mode === 'prompt') {
      return (promptB - promptA) || (updatedB - updatedA) || ((a.openOrder ?? 0) - (b.openOrder ?? 0))
    }
    if (a.open && b.open) return (a.openOrder ?? 0) - (b.openOrder ?? 0)
    const rankA = closedRanks?.get(a.id) ?? closedOrder.length
    const rankB = closedRanks?.get(b.id) ?? closedOrder.length
    return (rankA - rankB) || (updatedB - updatedA)
  })
}

export function sortSidebarTasks(
  tasks: readonly SidebarTask[],
  mode: SidebarSortMode,
  customOrder: readonly string[] = []
): SidebarTask[] {
  const ranks = mode === 'custom' ? new Map(customOrder.map((key, index) => [key, index])) : undefined
  const rankOf = (task: SidebarTask): number =>
    ranks?.get(sidebarTaskKey(task)) ?? ranks?.get(task.id) ?? customOrder.length
  return [...tasks].sort((a, b) => {
    const updatedA = a.updatedAt ?? a.mtime
    const updatedB = b.updatedAt ?? b.mtime
    const promptA = a.lastPromptAt ?? 0
    const promptB = b.lastPromptAt ?? 0
    if (mode === 'updated') return (updatedB - updatedA) || (promptB - promptA)
    if (mode === 'prompt') return (promptB - promptA) || (updatedB - updatedA)
    return (rankOf(a) - rankOf(b)) || (updatedB - updatedA)
  })
}

export function reorderSidebarTasks(
  currentOrder: readonly string[],
  visibleKeys: readonly string[],
  fromKey: string,
  toKey: string,
  seedFromVisible: boolean
): string[] {
  const base = seedFromVisible
    ? [...new Set([...visibleKeys, ...currentOrder])]
    : [...new Set([...currentOrder, ...visibleKeys])]
  return moveCaseTab(base, fromKey, toKey)
}

export function parseSessionVisits(items: unknown): SessionVisit[] {
  if (!Array.isArray(items)) return []
  return items.flatMap<SessionVisit>((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const { scope, portableScope, task, openedAt, hidden } = raw as Partial<SessionVisit>
    if (typeof scope !== 'string' || typeof openedAt !== 'number' || !Number.isFinite(openedAt) ||
      !task || typeof task !== 'object' || typeof task.id !== 'string' || typeof task.title !== 'string') return []
    return [{ scope, ...(typeof portableScope === 'string' && portableScope ? { portableScope } : {}), openedAt, hidden: hidden === true || undefined, task: {
      id: task.id, title: task.title, mtime: openedAt,
      sessionId: typeof task.sessionId === 'string' ? task.sessionId : undefined,
      originDevice: task.originDevice === 'android' || task.originDevice === 'desktop' ? task.originDevice : undefined
    } }]
  })
}

export function readSessionVisits(): SessionVisit[] {
  return parseSessionVisits(readSaved(SESSION_VISITS_KEY))
}

function sameVisitScope(a: Pick<SessionVisit, 'scope' | 'portableScope'>, b: Pick<SessionVisit, 'scope' | 'portableScope'>): boolean {
  if (a.scope === b.scope) return true
  const aPortable = a.portableScope || (a.scope.startsWith('host:') || a.scope.startsWith('cwd:') ? a.scope : undefined)
  const bPortable = b.portableScope || (b.scope.startsWith('host:') || b.scope.startsWith('cwd:') ? b.scope : undefined)
  return Boolean(aPortable && bPortable && aPortable === bPortable)
}

export function mergeSessionVisits(local: readonly SessionVisit[], persisted: readonly SessionVisit[]): SessionVisit[] {
  if (!persisted.length) return [...local]
  const merged = [...local]
  for (const visit of persisted) {
    const idx = merged.findIndex((item) => sameVisitScope(item, visit) && sameTask(item.task, visit.task))
    if (idx === -1) {
      merged.push(visit)
    } else if (!merged[idx].hidden && !visit.hidden && visit.openedAt > merged[idx].openedAt) {
      merged[idx] = {
        ...visit,
        scope: merged[idx].scope.startsWith('{') ? merged[idx].scope : visit.scope,
        portableScope: visit.portableScope || merged[idx].portableScope
      }
    }
  }
  const visible = merged.filter((v) => !v.hidden).sort((a, b) => b.openedAt - a.openedAt).slice(0, 100)
  const hidden = merged.filter((v) => v.hidden)
  return [...visible, ...hidden]
}

function sameTask(a: SidebarTask, b: SidebarTask): boolean {
  return a.id === b.id || !!a.sessionId && a.sessionId === b.sessionId
}

function visitMatchesCase(visit: SessionVisit, item: SidebarCase): boolean {
  const scope = item.historyKey ?? item.id
  if (visit.scope === scope) return true
  if (item.portableScope && (visit.portableScope === item.portableScope || visit.scope === item.portableScope)) return true
  return false
}

export function removeSessionVisit(visits: readonly SessionVisit[], item: SidebarCase, task: SidebarTask): SessionVisit[] {
  const scope = item.historyKey ?? item.id
  const remaining = visits.filter((visit) => !visitMatchesCase(visit, item) || !sameTask(visit.task, task))
  // Open tabs also appear in recents without a visit. Suppress that fallback until the next visit.
  if (item.tasks.some((open) => sameTask(open, task))) {
    remaining.push({
      scope,
      ...(item.portableScope ? { portableScope: item.portableScope } : {}),
      task: { id: task.id, sessionId: task.sessionId, title: '', mtime: 0 },
      openedAt: 0,
      hidden: true
    })
  }
  return remaining
}

export function recordSessionVisit(visits: SessionVisit[], scope: string, task: SidebarTask, openedAt: number, revisit = true, portableScope?: string): SessionVisit[] {
  const target = { scope, portableScope }
  const matches = (visit: SessionVisit): boolean => sameVisitScope(visit, target) && sameTask(visit.task, task)
  if (!revisit && visits.some((visit) => visit.hidden && matches(visit))) return visits
  const remaining = visits.filter((visit) => !matches(visit))
  return [{ scope, ...(portableScope ? { portableScope } : {}), task: { ...task, active: undefined, status: undefined }, openedAt },
    ...remaining.filter((visit) => !visit.hidden).slice(0, 99), ...remaining.filter((visit) => visit.hidden)]
}

export function recentSidebarTasks(cases: readonly SidebarCase[], visits: readonly SessionVisit[]): { item: SidebarCase; task: SidebarTask; openedAt: number }[] {
  return cases.flatMap((item) => {
    const history = visits.filter((visit) => visitMatchesCase(visit, item))
    return [
      ...item.tasks.flatMap((task) => {
        const visit = history.find((entry) => sameTask(entry.task, task))
        return visit?.hidden ? [] : [{ item, task, openedAt: visit?.openedAt ?? 0 }]
      }),
      ...history.filter((visit) => !visit.hidden && visit.task.sessionId && !item.tasks.some((task) => sameTask(visit.task, task)))
        .map((visit) => ({ item, task: visit.task, openedAt: visit.openedAt }))
    ]
  }).sort((a, b) => b.openedAt - a.openedAt)
}
