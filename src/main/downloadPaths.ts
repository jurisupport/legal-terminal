import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, parse, posix } from 'node:path'

export function safeDownloadsPath(
  getPath: (name: 'downloads' | 'home') => string,
  fallbackHome?: string
): string {
  try {
    const downloads = getPath('downloads')
    if (downloads) return downloads
  } catch {
    // Headless or restricted Windows profiles may lack a registered shell Downloads folder.
  }
  let home = fallbackHome
  if (!home) {
    try {
      home = getPath('home')
    } catch {
      home = homedir()
    }
  }
  return join(home || homedir(), 'Downloads')
}

export type DownloadEntryKind = 'file' | 'dir'

const inFlightTargets = new Set<string>()
const MAX_UNIQUE_ATTEMPTS = 10_000

function normalizeReservationKey(targetPath: string): string {
  const normalized = targetPath.normalize('NFC')
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized
}

export function sanitizeDownloadEntryName(rawName: string, fallback = 'download'): string {
  const trimmed = rawName.trim().replace(/[\\/]+$/, '')
  const leaf = posix.basename(trimmed.replaceAll('\\', '/')).trim()
  if (!leaf || leaf === '.' || leaf === '..') return fallback
  return leaf
}

export function splitDownloadEntryName(
  rawName: string,
  kind: DownloadEntryKind = 'file'
): { stem: string; ext: string } {
  const name = sanitizeDownloadEntryName(rawName)
  if (kind === 'dir') return { stem: name, ext: '' }
  const parsed = parse(name)
  if (!parsed.ext || parsed.ext === '.') return { stem: name, ext: '' }
  return { stem: parsed.name, ext: parsed.ext }
}

export function formatDownloadCandidateName(
  stem: string,
  ext: string,
  index: number
): string {
  return index <= 0 ? `${stem}${ext}` : `${stem} (${index})${ext}`
}

async function pathExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function ensureUsableDirectory(dir: string): Promise<boolean> {
  try {
    const st = await stat(dir)
    return st.isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  try {
    await mkdir(dir, { recursive: true })
    const st = await stat(dir)
    return st.isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolves the active download directory.
 * Uses configuredDir when valid and creatable; otherwise falls back to fallbackDir (OS Downloads).
 */
export async function resolveDownloadDir(
  configuredDir: string | undefined | null,
  fallbackDir: string
): Promise<string> {
  const trimmed = typeof configuredDir === 'string' ? configuredDir.trim() : ''
  if (trimmed && isAbsolute(trimmed)) {
    if (await ensureUsableDirectory(trimmed)) return trimmed
  }
  await mkdir(fallbackDir, { recursive: true })
  return fallbackDir
}

export interface ReservedDownloadTarget {
  path: string
  name: string
  index: number
  release: () => void
}

/**
 * Reserves a unique non-colliding path in `dir`, appending ` (1)`, ` (2)`, ... if needed.
 * Checks both existing filesystem entries (via `lstat`) and active in-flight reservations.
 */
export async function reserveUniqueDownloadPath(
  dir: string,
  rawName: string,
  kind: DownloadEntryKind = 'file',
  options?: { extraReserved?: Set<string>; startIndex?: number }
): Promise<ReservedDownloadTarget> {
  const { stem, ext } = splitDownloadEntryName(rawName, kind)
  const start = Math.max(0, options?.startIndex ?? 0)
  for (let index = start; index < start + MAX_UNIQUE_ATTEMPTS; index += 1) {
    const name = formatDownloadCandidateName(stem, ext, index)
    const candidate = join(dir, name)
    const key = normalizeReservationKey(candidate)
    if (inFlightTargets.has(key) || options?.extraReserved?.has(key)) continue
    if (await pathExistsOnDisk(candidate)) continue
    inFlightTargets.add(key)
    options?.extraReserved?.add(key)
    let released = false
    return {
      path: candidate,
      name,
      index,
      release: () => {
        if (released) return
        released = true
        inFlightTargets.delete(key)
      }
    }
  }
  throw new Error('같은 이름의 파일이 너무 많아 다운로드 이름을 정할 수 없습니다.')
}

/**
 * Atomically creates a unique directory in `dir`, retrying with ` (1)`, ` (2)`, ... on `EEXIST`.
 */
export async function createUniqueDownloadDir(
  dir: string,
  rawName: string,
  extraReserved?: Set<string>
): Promise<{ path: string; name: string }> {
  await mkdir(dir, { recursive: true })
  let startIndex = 0
  for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt += 1) {
    const reserved = await reserveUniqueDownloadPath(dir, rawName, 'dir', {
      extraReserved,
      startIndex
    })
    try {
      await mkdir(reserved.path)
      return { path: reserved.path, name: reserved.name }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        startIndex = reserved.index + 1
        continue
      }
      throw error
    } finally {
      reserved.release()
    }
  }
  throw new Error('같은 이름의 폴더가 너무 많아 다운로드 위치를 정할 수 없습니다.')
}

async function sameFileVersion(
  a: Awaited<ReturnType<typeof lstat>> | null,
  b: Awaited<ReturnType<typeof lstat>> | null
): Promise<boolean> {
  return (
    a !== null &&
    b !== null &&
    a.ino === b.ino &&
    a.dev === b.dev &&
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs
  )
}

async function safeLstat(targetPath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Atomically publishes `temporary` to `target` without overwriting an existing entry.
 * Throws `{ code: 'EEXIST' }` if `target` already exists.
 */
export async function publishNewFile(temporary: string, target: string): Promise<void> {
  try {
    await link(temporary, target)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code || ''
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(code)) throw error
  }
  // On volumes without hard links, reserve the new name exclusively before publishing the completed file.
  const reservation = await open(target, 'wx', 0o600)
  const empty = await reservation.stat().finally(() => reservation.close())
  const stillReserved = async (): Promise<boolean> => sameFileVersion(empty, await safeLstat(target))
  try {
    if (!(await stillReserved())) {
      const err = new Error('저장 위치에 다른 파일이 생겼습니다.') as NodeJS.ErrnoException
      err.code = 'EEXIST'
      throw err
    }
    await rename(temporary, target)
  } catch (error) {
    if (await stillReserved()) await unlink(target).catch(() => {})
    throw error
  }
}

/**
 * Publishes `temporary` into `dir` using `preferredTarget` first (if provided),
 * or falling back to ` (1)`, ` (2)`, ... if an external file appeared concurrently.
 */
export async function publishUniqueFile(
  temporary: string,
  dir: string,
  rawName: string,
  preferredTarget?: string
): Promise<{ path: string; name: string }> {
  if (preferredTarget) {
    try {
      await publishNewFile(temporary, preferredTarget)
      return { path: preferredTarget, name: basename(preferredTarget) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  let startIndex = preferredTarget ? 1 : 0
  for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt += 1) {
    const reserved = await reserveUniqueDownloadPath(dir, rawName, 'file', { startIndex })
    try {
      await publishNewFile(temporary, reserved.path)
      return { path: reserved.path, name: reserved.name }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        startIndex = reserved.index + 1
        continue
      }
      throw error
    } finally {
      reserved.release()
    }
  }
  throw new Error('같은 이름의 파일이 너무 많아 저장할 수 없습니다.')
}

/**
 * Copies a local file into `dir` using Chrome-style `(1)` deduplication without overwriting.
 */
export async function copyFileToUniqueDownloadPath(
  sourcePath: string,
  dir: string,
  rawName = basename(sourcePath)
): Promise<{ path: string; name: string }> {
  await mkdir(dir, { recursive: true })
  let startIndex = 0
  for (let attempt = 0; attempt < MAX_UNIQUE_ATTEMPTS; attempt += 1) {
    const reserved = await reserveUniqueDownloadPath(dir, rawName, 'file', { startIndex })
    try {
      await copyFile(sourcePath, reserved.path, constants.COPYFILE_EXCL)
      return { path: reserved.path, name: reserved.name }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        startIndex = reserved.index + 1
        continue
      }
      throw error
    } finally {
      reserved.release()
    }
  }
  throw new Error('같은 이름의 파일이 너무 많아 저장할 수 없습니다.')
}
