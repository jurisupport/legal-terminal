import { app, type BrowserWindow } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { WorkBoard } from './workBoard'
import { boardReportAvailable } from '../shared/workBoard'
import { withBoardDocumentFile } from './workBoardDocumentText'
import { getSettings } from './settings'
import { publishUniqueFile, safeDownloadsPath, sanitizeDownloadEntryName } from './downloadPaths'

type Source = { path: string; report?: string }

async function inspect(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function deepestExistingDir(path: string): Promise<string> {
  for (let dir = path; ; dir = dirname(dir)) {
    if (await inspect(dir)) {
      let targetStat
      try { targetStat = await stat(dir) }
      catch { throw new Error('다운로드 폴더 설정을 확인해 주세요.') }
      if (!targetStat.isDirectory()) throw new Error('다운로드 위치로 일반 폴더를 선택해 주세요.')
      return realpath(dir)
    }
    if (dirname(dir) === dir) throw new Error('다운로드할 로컬 폴더를 확인할 수 없습니다.')
  }
}

async function assertSafeBoardDownloadDir(resolvedDir: string, board: WorkBoard): Promise<void> {
  const boardDir = board.folder.startsWith('ssh://') ? undefined : await realpath(board.folder)
  const privateDir = join(await realpath(app.getPath('userData')), 'work-boards')
  if ((boardDir && inside(boardDir, resolvedDir)) || inside(privateDir, resolvedDir)) {
    throw new Error('보드 기록 폴더 밖의 저장 위치를 선택해 주세요.')
  }
  for (let dir = resolvedDir; ; dir = dirname(dir)) {
    if (await inspect(join(dir, '_배분기'))) throw new Error('보드 기록 폴더 밖의 저장 위치를 선택해 주세요.')
    if (dirname(dir) === dir) break
  }
}

async function resolveBoardDownloadDir(board: WorkBoard): Promise<string> {
  const configured = (await getSettings()).downloadDir?.trim()
  const candidate = configured || safeDownloadsPath((name) => app.getPath(name))
  if (!isAbsolute(candidate)) throw new Error('다운로드할 로컬 폴더를 확인해 주세요.')
  await assertSafeBoardDownloadDir(await deepestExistingDir(candidate), board)
  if (!(await inspect(candidate))) {
    await mkdir(candidate, { recursive: true })
  }
  const parent = await realpath(candidate)
  await assertSafeBoardDownloadDir(parent, board)
  return parent
}

async function download(board: WorkBoard, _parent: BrowserWindow, resolveSource: () => Promise<Source>): Promise<boolean> {
  const original = await resolveSource()
  const verifySource = async () => {
    const current = await resolveSource()
    if (current.path !== original.path || current.report !== original.report) throw new Error('결재 대상이 변경되었습니다. 다시 확인해 주세요.')
  }
  await verifySource()
  const targetDir = await resolveBoardDownloadDir(board)
  const temporary = join(targetDir, '.legal-download-' + randomUUID() + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      const reportHash = original.report === undefined ? undefined : createHash('sha256')
      await withBoardDocumentFile(original.path, async (size, read) => {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('원본 파일 크기를 확인해 주세요.')
        const buffer = Buffer.allocUnsafe(Math.min(size, 256 * 1024))
        for (let position = 0; position < size;) {
          const chunk = buffer.subarray(0, Math.min(buffer.length, size - position))
          const count = await read(chunk, position)
          if (count <= 0) throw new Error('전송 중 원본이 변경되었습니다. 다시 다운로드해 주세요.')
          const bytes = chunk.subarray(0, count)
          reportHash?.update(bytes)
          await file.writeFile(bytes)
          position += count
        }
      })
      if (reportHash && reportHash.digest('hex') !== createHash('sha256').update(original.report!).digest('hex')) {
        throw new Error('보고서 원본이 변경되었습니다. 다시 확인해 주세요.')
      }
      await file.sync()
    } finally { await file.close() }

    await verifySource()
    const currentDir = await resolveBoardDownloadDir(board)
    if (currentDir !== targetDir) {
      throw new Error('다운로드 폴더가 변경되었습니다. 다시 다운로드해 주세요.')
    }
    if (original.path.startsWith('ssh://')) {
      // A local mount can be the very same directory served over SFTP, under a different absolute path.
      const { rfsBoardStat } = await import('./remoteFs')
      const probe = original.path.slice(0, original.path.lastIndexOf('/') + 1) + basename(temporary)
      if (await rfsBoardStat(probe)) throw new Error('원본과 다른 저장 위치를 선택해 주세요.')
    }
    const entryName = sanitizeDownloadEntryName(original.path)
    await publishUniqueFile(temporary, targetDir, entryName)
    return true
  } finally {
    await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
  }
}

export function downloadBoardDocument(board: WorkBoard, id: string, path: string, parent: BrowserWindow): Promise<boolean> {
  return download(board, parent, async () => ({ path: await board.documentPath(id, path) }))
}

export function downloadBoardReport(board: WorkBoard, id: string, parent: BrowserWindow): Promise<boolean> {
  return download(board, parent, async () => {
    const task = (await board.snapshot()).tasks.find(item => item.id === id)
    const { report } = await board.detail(id)
    if (!task || task.editedNeedsRun || !boardReportAvailable(report)) throw new Error('다운로드할 현재 업무 보고서가 없습니다.')
    const path = board.folder.startsWith('ssh://') ? board.folder.replace(/\/$/, '') + '/' + id + '.report.md' : join(board.folder, id + '.report.md')
    return { path, report }
  })
}
