import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  copyFileToUniqueDownloadPath,
  createUniqueDownloadDir,
  formatDownloadCandidateName,
  publishUniqueFile,
  reserveUniqueDownloadPath,
  resolveDownloadDir,
  splitDownloadEntryName
} from '../src/main/downloadPaths.ts'

const root = await mkdtemp(join(tmpdir(), 'lt-direct-download-'))
try {
  // 1. Name splitting & formatting (Chrome-style)
  assert.deepEqual(splitDownloadEntryName('계약서.pdf', 'file'), { stem: '계약서', ext: '.pdf' })
  assert.deepEqual(splitDownloadEntryName('갑1.호증.pdf', 'file'), { stem: '갑1.호증', ext: '.pdf' })
  assert.deepEqual(splitDownloadEntryName('README', 'file'), { stem: 'README', ext: '' })
  assert.deepEqual(splitDownloadEntryName('.gitignore', 'file'), { stem: '.gitignore', ext: '' })
  assert.deepEqual(splitDownloadEntryName('trailing.', 'file'), { stem: 'trailing.', ext: '' })
  assert.deepEqual(splitDownloadEntryName('2026.12.14 사건', 'dir'), { stem: '2026.12.14 사건', ext: '' })

  assert.equal(formatDownloadCandidateName('계약서', '.pdf', 0), '계약서.pdf')
  assert.equal(formatDownloadCandidateName('계약서', '.pdf', 1), '계약서 (1).pdf')
  assert.equal(formatDownloadCandidateName('계약서', '.pdf', 2), '계약서 (2).pdf')
  assert.equal(formatDownloadCandidateName('2026.12.14 사건', '', 1), '2026.12.14 사건 (1)')

  // 2. resolveDownloadDir: default, configured, missing subdir auto-create, invalid fallback
  const fallbackDir = join(root, 'default-downloads')
  const customDir = join(root, 'custom-downloads', 'nested')
  const fileNotDir = join(root, 'not-a-dir')
  await writeFile(fileNotDir, 'plain file')

  assert.equal(await resolveDownloadDir(undefined, fallbackDir), fallbackDir)
  assert.equal(await resolveDownloadDir('   ', fallbackDir), fallbackDir)
  assert.equal(await resolveDownloadDir(customDir, fallbackDir), customDir)
  assert.equal(await resolveDownloadDir(fileNotDir, fallbackDir), fallbackDir)
  assert.equal(await resolveDownloadDir('relative/path', fallbackDir), fallbackDir)

  // 3. copyFileToUniqueDownloadPath: sequential (1), (2), and self-dir non-overwrite
  const srcFile = join(root, '준비서면.pdf')
  await writeFile(srcFile, 'version-1')
  const first = await copyFileToUniqueDownloadPath(srcFile, customDir)
  assert.equal(first.name, '준비서면.pdf')
  assert.equal(await readFile(first.path, 'utf8'), 'version-1')

  await writeFile(srcFile, 'version-2')
  const second = await copyFileToUniqueDownloadPath(srcFile, customDir)
  assert.equal(second.name, '준비서면 (1).pdf')
  assert.equal(await readFile(second.path, 'utf8'), 'version-2')
  assert.equal(await readFile(first.path, 'utf8'), 'version-1')

  await writeFile(srcFile, 'version-3')
  const third = await copyFileToUniqueDownloadPath(srcFile, customDir)
  assert.equal(third.name, '준비서면 (2).pdf')
  assert.equal(await readFile(third.path, 'utf8'), 'version-3')

  // Copying a file that already resides inside customDir should not overwrite itself
  const selfCopy = await copyFileToUniqueDownloadPath(first.path, customDir)
  assert.equal(selfCopy.name, '준비서면 (3).pdf')
  assert.equal(await readFile(first.path, 'utf8'), 'version-1')
  assert.equal(await readFile(selfCopy.path, 'utf8'), 'version-1')

  // 4. createUniqueDownloadDir: folder -> folder (1) -> folder (2)
  const dir1 = await createUniqueDownloadDir(customDir, '2026.12.14 사건')
  const dir2 = await createUniqueDownloadDir(customDir, '2026.12.14 사건')
  const dir3 = await createUniqueDownloadDir(customDir, '2026.12.14 사건')
  assert.equal(dir1.name, '2026.12.14 사건')
  assert.equal(dir2.name, '2026.12.14 사건 (1)')
  assert.equal(dir3.name, '2026.12.14 사건 (2)')

  // 5. Concurrent in-flight reservations & external race fallback in publishUniqueFile
  const resA = await reserveUniqueDownloadPath(customDir, '보고서.md', 'file')
  const resB = await reserveUniqueDownloadPath(customDir, '보고서.md', 'file')
  try {
    assert.equal(resA.name, '보고서.md')
    assert.equal(resB.name, '보고서 (1).md')

    // Simulate external file appearing at resA.path before publish
    await writeFile(resA.path, 'external-file')
    const tmpA = join(customDir, '.legal-download-test-a.tmp')
    await writeFile(tmpA, 'our-download')
    try {
      const published = await publishUniqueFile(tmpA, customDir, '보고서.md', resA.path)
      // resB is still reserved in-flight, so fallback skips (1) and takes (2)!
      assert.equal(published.name, '보고서 (2).md')
      assert.equal(await readFile(resA.path, 'utf8'), 'external-file')
      assert.equal(await readFile(published.path, 'utf8'), 'our-download')
    } finally {
      await unlink(tmpA).catch(() => {})
    }
  } finally {
    resA.release()
    resB.release()
  }

  // 6. Verify fs:download has no Save/Open dialogs and Settings UI exposes downloadDir
  const mainSource = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  const downloadHandlerStart = mainSource.indexOf("ipcMain.handle('fs:download'")
  const downloadHandlerEnd = mainSource.indexOf("ipcMain.handle('fs:autoDownloadRecords'", downloadHandlerStart)
  assert.ok(downloadHandlerStart > 0 && downloadHandlerEnd > downloadHandlerStart)
  const downloadHandler = mainSource.slice(downloadHandlerStart, downloadHandlerEnd)
  assert.doesNotMatch(downloadHandler, /showSaveDialog|showOpenDialog/, 'fs:download must not show file dialogs')
  assert.match(downloadHandler, /getConfiguredDownloadDir/, 'fs:download must use configured download dir')

  const appSource = await readFile(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
  assert.match(appSource, /다운로드 폴더/, 'Settings UI must include download folder setting')
  assert.match(appSource, /pick\('downloadDir'\)/, 'Settings UI must allow selecting downloadDir')
  assert.match(appSource, /savePatch\(\{ downloadDir: '' \}\)/, 'Settings UI must allow resetting downloadDir')

  console.log('직접 다운로드 · 경로 설정 · (1) 중복 처리 · 동시성 안전 확인 완료')
} finally {
  await rm(root, { recursive: true, force: true })
}
