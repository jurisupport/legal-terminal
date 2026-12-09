export interface PortableActivityTimestamps {
  updatedAt?: number
  lastPromptAt?: number
}

export interface PortableSessionVisit {
  scope: string
  portableScope?: string
  openedAt: number
  hidden?: true
  task: {
    id: string
    title: string
    mtime: number
    sessionId?: string
    originDevice?: 'android' | 'desktop'
  }
}

export interface PortableActivityPayload {
  sidebarActivity: {
    cases: Record<string, PortableActivityTimestamps>
    tasks: Record<string, PortableActivityTimestamps>
  }
  sessionVisits: PortableSessionVisit[]
}

export function normalizePortableCwd(cwd: string): string {
  const clean = cwd.normalize('NFC').replace(/[\\/]+$/, '')
  return clean || (cwd.startsWith('/') ? '/' : '')
}

export function portableHostKey(ssh: { user: string; host: string; port?: number }): string {
  return `${ssh.user}@${ssh.host}:${ssh.port ?? 22}`
}

export function portableCaseActivityKey(
  cwd: string,
  ssh?: { user: string; host: string; port?: number }
): string {
  const norm = normalizePortableCwd(cwd)
  if (!norm) return ''
  return ssh ? `host:${portableHostKey(ssh)}|cwd:${norm}` : `cwd:${norm}`
}

export function portableJsCaseActivityKey(
  jsId: string,
  ssh?: { user: string; host: string; port?: number }
): string {
  const id = jsId.trim()
  if (!id) return ''
  return ssh ? `host:${portableHostKey(ssh)}|case:${id}` : `case:${id}`
}

export function sanitizePortableActivityMap(raw: unknown, max = 400): Record<string, PortableActivityTimestamps> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, PortableActivityTimestamps> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue
    const rec = v as { updatedAt?: unknown; lastPromptAt?: unknown }
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
        ? Math.trunc(rec.updatedAt)
        : undefined
    const lastPromptAt =
      typeof rec.lastPromptAt === 'number' && Number.isFinite(rec.lastPromptAt) && rec.lastPromptAt > 0
        ? Math.trunc(rec.lastPromptAt)
        : undefined
    if (updatedAt || lastPromptAt) {
      out[k] = { ...(updatedAt ? { updatedAt } : {}), ...(lastPromptAt ? { lastPromptAt } : {}) }
    }
  }
  const entries = Object.entries(out)
  if (entries.length <= max) return out
  entries.sort(
    (a, b) =>
      Math.max(b[1].updatedAt ?? 0, b[1].lastPromptAt ?? 0) -
      Math.max(a[1].updatedAt ?? 0, a[1].lastPromptAt ?? 0)
  )
  return Object.fromEntries(entries.slice(0, max))
}

export function mergePortableActivityMap(
  base: Record<string, PortableActivityTimestamps>,
  incoming?: Record<string, PortableActivityTimestamps>,
  max = 400
): Record<string, PortableActivityTimestamps> {
  if (!incoming) return base
  const merged: Record<string, PortableActivityTimestamps> = { ...base }
  for (const [k, v] of Object.entries(incoming)) {
    if (!k || !v) continue
    const prev = merged[k]
    const updatedAt = Math.max(prev?.updatedAt ?? 0, v.updatedAt ?? 0) || undefined
    const lastPromptAt = Math.max(prev?.lastPromptAt ?? 0, v.lastPromptAt ?? 0) || undefined
    if (updatedAt || lastPromptAt) {
      merged[k] = { ...(updatedAt ? { updatedAt } : {}), ...(lastPromptAt ? { lastPromptAt } : {}) }
    }
  }
  return sanitizePortableActivityMap(merged, max)
}

export function sanitizePortableSessionVisit(raw: unknown): PortableSessionVisit | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const scope = typeof r.scope === 'string' && r.scope ? r.scope : ''
  const openedAt =
    typeof r.openedAt === 'number' && Number.isFinite(r.openedAt) && r.openedAt >= 0
      ? Math.trunc(r.openedAt)
      : -1
  const taskRaw = r.task
  if (!scope || openedAt < 0 || !taskRaw || typeof taskRaw !== 'object' || Array.isArray(taskRaw)) return null
  const t = taskRaw as Record<string, unknown>
  if (typeof t.id !== 'string' || !t.id || typeof t.title !== 'string') return null
  const portableScope =
    typeof r.portableScope === 'string' && r.portableScope.trim() ? r.portableScope.trim() : undefined
  const sessionId = typeof t.sessionId === 'string' && t.sessionId.trim() ? t.sessionId.trim() : undefined
  const originDevice =
    t.originDevice === 'android' || t.originDevice === 'desktop' ? t.originDevice : undefined
  return {
    scope,
    ...(portableScope ? { portableScope } : {}),
    openedAt,
    ...(r.hidden === true ? { hidden: true as const } : {}),
    task: {
      id: t.id,
      title: t.title,
      mtime: openedAt,
      ...(sessionId ? { sessionId } : {}),
      ...(originDevice ? { originDevice } : {})
    }
  }
}

export function sanitizePortableSessionVisits(raw: unknown, max = 80): PortableSessionVisit[] {
  if (!Array.isArray(raw)) return []
  const out: PortableSessionVisit[] = []
  for (const item of raw) {
    const clean = sanitizePortableSessionVisit(item)
    if (clean) out.push(clean)
  }
  const visible = out
    .filter((v) => !v.hidden)
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, max)
  const hidden = out.filter((v) => v.hidden).slice(0, max)
  return [...visible, ...hidden]
}

function visitScopeKey(v: PortableSessionVisit): string {
  return v.portableScope || v.scope
}

function samePortableVisitTask(a: PortableSessionVisit['task'], b: PortableSessionVisit['task']): boolean {
  return a.id === b.id || (!!a.sessionId && a.sessionId === b.sessionId)
}

export function mergePortableSessionVisits(
  base: readonly PortableSessionVisit[],
  incoming: readonly PortableSessionVisit[],
  max = 80
): PortableSessionVisit[] {
  if (!incoming.length) return [...base]
  const merged = [...base]
  for (const visit of incoming) {
    const scopeKey = visitScopeKey(visit)
    const idx = merged.findIndex(
      (item) =>
        (item.scope === visit.scope || (item.portableScope && item.portableScope === scopeKey) || visitScopeKey(item) === scopeKey) &&
        samePortableVisitTask(item.task, visit.task)
    )
    if (idx === -1) {
      merged.push(visit)
    } else if (!merged[idx].hidden && !visit.hidden && visit.openedAt > merged[idx].openedAt) {
      merged[idx] = {
        ...visit,
        // Keep a richer local scope if available while preserving portableScope.
        scope: merged[idx].scope.startsWith('{') ? merged[idx].scope : visit.scope,
        portableScope: visit.portableScope || merged[idx].portableScope
      }
    }
  }
  const visible = merged
    .filter((v) => !v.hidden)
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, max)
  const hidden = merged.filter((v) => v.hidden).slice(0, max)
  return [...visible, ...hidden]
}

function extractScopeInfoForHost(
  scope: string,
  portableScope: string | undefined,
  hostKey: string
): { localScope: string } | null {
  const hostPrefix = `host:${hostKey}|`
  if (portableScope?.startsWith(hostPrefix)) {
    const rest = portableScope.slice(hostPrefix.length)
    if (rest.startsWith('cwd:/') || rest.startsWith('case:')) return { localScope: rest }
  }
  if (scope.startsWith(hostPrefix)) {
    const rest = scope.slice(hostPrefix.length)
    if (rest.startsWith('cwd:/') || rest.startsWith('case:')) return { localScope: rest }
  }
  if (scope.startsWith('{')) {
    try {
      const parsed = JSON.parse(scope) as {
        cwd?: unknown
        ssh?: { host?: unknown; user?: unknown; port?: unknown } | null
      }
      if (
        parsed?.ssh &&
        typeof parsed.ssh.user === 'string' &&
        typeof parsed.ssh.host === 'string' &&
        typeof parsed.cwd === 'string' &&
        parsed.cwd.startsWith('/')
      ) {
        const key = portableHostKey({
          user: parsed.ssh.user,
          host: parsed.ssh.host,
          port: typeof parsed.ssh.port === 'number' ? parsed.ssh.port : 22
        })
        if (key === hostKey) {
          return { localScope: `cwd:${normalizePortableCwd(parsed.cwd)}` }
        }
      }
    } catch {
      /* ignore malformed JSON scope */
    }
  }
  return null
}

function extractHostLocalScope(scope: string, portableScope: string | undefined): string | null {
  if (portableScope && (portableScope.startsWith('cwd:/') || portableScope.startsWith('case:'))) {
    return portableScope
  }
  if (scope.startsWith('cwd:/') || scope.startsWith('case:')) {
    return scope
  }
  if (scope.startsWith('{')) {
    try {
      const parsed = JSON.parse(scope) as { cwd?: unknown; ssh?: unknown }
      if (!parsed?.ssh && typeof parsed?.cwd === 'string' && parsed.cwd.startsWith('/')) {
        return `cwd:${normalizePortableCwd(parsed.cwd)}`
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

/** Extracts entries from local client activity state that belong to the given SSH host, in host-local form. */
export function toRemoteHostActivityPatch(
  state: {
    sidebarActivity: {
      cases: Record<string, PortableActivityTimestamps>
      tasks: Record<string, PortableActivityTimestamps>
    }
    sessionVisits?: unknown[]
  },
  hostKey: string
): PortableActivityPayload {
  const hostPrefix = `host:${hostKey}|`
  const cases: Record<string, PortableActivityTimestamps> = {}
  for (const [k, v] of Object.entries(state.sidebarActivity.cases)) {
    if (k.startsWith(hostPrefix)) {
      const localKey = k.slice(hostPrefix.length)
      if (localKey.startsWith('cwd:/') || localKey.startsWith('case:')) {
        cases[localKey] = v
      }
    } else if (k.startsWith('{')) {
      const extracted = extractScopeInfoForHost(k, undefined, hostKey)
      if (extracted) {
        const prev = cases[extracted.localScope]
        cases[extracted.localScope] = {
          ...(Math.max(prev?.updatedAt ?? 0, v.updatedAt ?? 0)
            ? { updatedAt: Math.max(prev?.updatedAt ?? 0, v.updatedAt ?? 0) }
            : {}),
          ...(Math.max(prev?.lastPromptAt ?? 0, v.lastPromptAt ?? 0)
            ? { lastPromptAt: Math.max(prev?.lastPromptAt ?? 0, v.lastPromptAt ?? 0) }
            : {})
        }
      }
    }
  }
  const tasks: Record<string, PortableActivityTimestamps> = {}
  for (const [k, v] of Object.entries(state.sidebarActivity.tasks)) {
    if (k.startsWith('session:')) tasks[k] = v
  }
  const visits: PortableSessionVisit[] = []
  for (const visit of sanitizePortableSessionVisits(state.sessionVisits)) {
    const info = extractScopeInfoForHost(visit.scope, visit.portableScope, hostKey)
    if (!info) continue
    visits.push({
      ...visit,
      scope: info.localScope,
      portableScope: info.localScope
    })
  }
  return {
    sidebarActivity: {
      cases: sanitizePortableActivityMap(cases),
      tasks: sanitizePortableActivityMap(tasks)
    },
    sessionVisits: sanitizePortableSessionVisits(visits)
  }
}

/** Converts host-local entries from a remote SSH host into client-scoped keys for `hostKey`. */
export function fromRemoteHostActivityState(
  remote: {
    sidebarActivity?: {
      cases?: unknown
      tasks?: unknown
    }
    sessionVisits?: unknown
  },
  hostKey: string
): PortableActivityPayload {
  const hostPrefix = `host:${hostKey}|`
  const rawCases = sanitizePortableActivityMap(remote?.sidebarActivity?.cases)
  const cases: Record<string, PortableActivityTimestamps> = {}
  for (const [k, v] of Object.entries(rawCases)) {
    if (k.startsWith('cwd:/') || k.startsWith('case:')) {
      cases[hostPrefix + k] = v
    } else if (k.startsWith('{')) {
      const localScope = extractHostLocalScope(k, undefined)
      if (localScope) {
        const targetKey = hostPrefix + localScope
        const prev = cases[targetKey]
        cases[targetKey] = {
          ...(Math.max(prev?.updatedAt ?? 0, v.updatedAt ?? 0)
            ? { updatedAt: Math.max(prev?.updatedAt ?? 0, v.updatedAt ?? 0) }
            : {}),
          ...(Math.max(prev?.lastPromptAt ?? 0, v.lastPromptAt ?? 0)
            ? { lastPromptAt: Math.max(prev?.lastPromptAt ?? 0, v.lastPromptAt ?? 0) }
            : {})
        }
      }
    }
  }
  const rawTasks = sanitizePortableActivityMap(remote?.sidebarActivity?.tasks)
  const tasks: Record<string, PortableActivityTimestamps> = {}
  for (const [k, v] of Object.entries(rawTasks)) {
    if (k.startsWith('session:')) tasks[k] = v
  }
  const visits: PortableSessionVisit[] = []
  for (const visit of sanitizePortableSessionVisits(remote?.sessionVisits)) {
    const localScope = extractHostLocalScope(visit.scope, visit.portableScope)
    if (!localScope) continue
    const mapped = hostPrefix + localScope
    visits.push({
      ...visit,
      scope: mapped,
      portableScope: mapped
    })
  }
  return {
    sidebarActivity: {
      cases: sanitizePortableActivityMap(cases),
      tasks: sanitizePortableActivityMap(tasks)
    },
    sessionVisits: sanitizePortableSessionVisits(visits)
  }
}
