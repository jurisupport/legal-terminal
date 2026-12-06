export interface TodoFolderLink {
  path: string
  name: string
  records?: string
  updatedAt?: string
}

export interface TodoFolderInput {
  path: string
  name?: string
  records?: string
  updatedAt?: string
}

export function parseTodoFolderRemote(value: string): { profileId: string; remotePath: string } | null {
  if (!value.startsWith('ssh://')) return null
  const match = /^ssh:\/\/([^/\\\s?#@:%]+)(\/.*)$/s.exec(value)
  if (!match) return null
  return { profileId: match[1], remotePath: match[2] }
}

export function todoFolderLeafName(path: string): string {
  const remote = parseTodoFolderRemote(path)
  const raw = remote ? remote.remotePath : path
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (!trimmed) return remote ? remote.profileId : path
  const leaf = trimmed.split(/[\\/]/).pop()
  return leaf || trimmed
}

export function normalizeTodoFolderPath(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) return null
  const remote = parseTodoFolderRemote(trimmed)
  if (remote) {
    const cleanRemote = remote.remotePath === '/' ? '/' : remote.remotePath.replace(/\/+$/, '')
    return `ssh://${remote.profileId}${cleanRemote || '/'}`
  }
  const isWindows = /^[a-z]:[\\/]/i.test(trimmed) || /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/.test(trimmed)
  if (!isWindows && !trimmed.startsWith('/')) return null
  if (isWindows) {
    if (/^[a-z]:[\\/]+$/i.test(trimmed)) return `${trimmed.slice(0, 2)}\\`
    return trimmed.replace(/[\\/]+$/, '')
  }
  return trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '')
}

export function normalizeTodoFolderLink(input: TodoFolderInput | null | undefined): TodoFolderLink | null {
  if (!input || typeof input !== 'object') return null
  const normalizedPath = normalizeTodoFolderPath(input.path)
  if (!normalizedPath) return null
  const rawName = typeof input.name === 'string' ? input.name.trim() : ''
  const name = (rawName || todoFolderLeafName(normalizedPath)).slice(0, 240)
  const records = input.records ? normalizeTodoFolderPath(input.records) ?? undefined : undefined
  const updatedAt =
    typeof input.updatedAt === 'string' && input.updatedAt.trim() && Number.isFinite(Date.parse(input.updatedAt))
      ? input.updatedAt
      : undefined
  return {
    path: normalizedPath,
    name,
    ...(records ? { records } : {}),
    ...(updatedAt ? { updatedAt } : {})
  }
}

export function todoFolderDisplayName(link: TodoFolderLink | null | undefined): string {
  if (!link) return ''
  return link.name.trim() || todoFolderLeafName(link.path)
}

export function todoFolderGroupKey(path: string): string {
  const normalized = normalizeTodoFolderPath(path) ?? path.trim().replace(/[\\/]+$/, '')
  return `folder:${normalized.normalize('NFC')}`
}

export function isTodoFolderGroupKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && key.startsWith('folder:')
}

export function todoFolderPathFromGroupKey(key: string): string | null {
  if (!isTodoFolderGroupKey(key)) return null
  const path = key.slice('folder:'.length)
  return path || null
}

export function sameTodoFolderPath(left?: string | null, right?: string | null): boolean {
  if (!left || !right) return false
  return todoFolderGroupKey(left) === todoFolderGroupKey(right)
}
