import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'

export async function verifyBoardDownloads(board, id, workspace, disk, store, api, setDialog) {
  const docs = await mkdtemp(join(disk, '첨부-'))
  const downloads = await mkdtemp(join(tmpdir(), 'lt-downloads-'))
  const relative = name => basename(docs) + '/' + name
  const listed = name => workspace.replaceAll('\\', '/') + '/' + relative(name)
  const original = (await board.detail(id)).report
  const reportFile = id + '.report.md'
  const win = {}
  let dialogs = 0
  setDialog(async () => {
    dialogs++
    throw new Error('direct downloads must not open a save dialog')
  })
  const artifact = (name, selected = board) => api.downloadBoardDocument(selected, id, listed(name), win)
  const report = () => api.downloadBoardReport(board, id, win)
  const contents = new Map([
    ['검토.html', Buffer.from('\ufeff<html>\r\n<script>ignoredAsBytes()</script>\r\n한글</html>')],
    ['요약.md', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('본문\r\n', 'utf16le')])],
    ['원본.pdf', Buffer.alloc(800_000, 0xdc)],
    ['빈 자료.txt', Buffer.alloc(0)],
    ['동시 저장.md', Buffer.from('동시 저장 대상', 'utf8')],
    ['저장 실패.md', Buffer.from('저장 실패 대상', 'utf8')]
  ])
  const allow = '## 결재 대상 문서\n\n' + [...contents.keys()].map(n => '- `' + relative(n) + '`').join('\n')
  try {
    await api.setSettings({ downloadDir: downloads })
    for (const [name, bytes] of contents) await writeFile(join(docs, name), bytes)
    await store.writeText(reportFile, allow)

    await assert.rejects(artifact('다른 자료.pdf'), /보고서/)
    assert.equal(dialogs, 0)

    await writeFile(join(downloads, '원본.pdf'), '기존에 있던 이전 파일')
    for (const name of ['검토.html', '요약.md', '원본.pdf', '빈 자료.txt']) {
      const bytes = contents.get(name)
      assert.equal(await artifact(name), true)
      if (name === '원본.pdf') {
        assert.equal(await readFile(join(downloads, '원본.pdf'), 'utf8'), '기존에 있던 이전 파일')
        assert.deepEqual(await readFile(join(downloads, '원본 (1).pdf')), bytes)
      } else {
        assert.deepEqual(await readFile(join(downloads, name)), bytes)
      }
    }
    assert.equal(await artifact('검토.html'), true)
    assert.deepEqual(await readFile(join(downloads, '검토 (1).html')), contents.get('검토.html'))

    if (!workspace.startsWith('ssh://')) {
      assert.equal(await artifact('동시 저장.md'), true)
      assert.equal(await readFile(join(downloads, '동시 저장.md'), 'utf8'), '다른 사용자의 저장')
      assert.deepEqual(await readFile(join(downloads, '동시 저장 (1).md')), contents.get('동시 저장.md'))
      await assert.rejects(artifact('저장 실패.md'), /fixture blocked publication/)
      await assert.rejects(readFile(join(downloads, '저장 실패.md')), { code: 'ENOENT' })
    }

    const name = '검토.html'
    const boardDisk = board.folder.startsWith('ssh://') ? board.folder.slice(board.folder.indexOf('/', 6)) : board.folder
    await api.setSettings({ downloadDir: boardDisk })
    await assert.rejects(artifact(name), /보드/)
    await assert.rejects(readFile(join(boardDisk, name)), { code: 'ENOENT' })

    const protectedFile = join(downloads, '유지할 파일')
    await writeFile(protectedFile, '원래 내용')
    if (process.platform !== 'win32') {
      const other = join(disk, '보드대상-테스트')
      await symlink(protectedFile, other)
      try {
        await api.setSettings({ downloadDir: other })
        await assert.rejects(artifact(name), /일반 폴더|다운로드 폴더/)
      } finally {
        await rm(other, { force: true })
      }
    }

    await api.setSettings({ downloadDir: downloads })
    // Simulate revocation between copying and final publication, after bytes have reached staging.
    let checks = 0
    const revoked = {
      folder: board.folder,
      async documentPath(...args) {
        if (++checks === 3) await store.writeText(reportFile, '첨부 대상 변경')
        return board.documentPath(...args)
      }
    }
    await assert.rejects(artifact(name, revoked), /현재 보고서/)
    assert.equal(await readFile(protectedFile, 'utf8'), '원래 내용')
    assert.ok(!(await readdir(downloads)).some(n => n.startsWith('.legal-download-')))

    const markdown = '\ufeff## 검토 보고서\r\n\r\n한글과 **서식**\r\n'
    await store.writeText(reportFile, markdown)
    assert.equal(await report(), true)
    assert.deepEqual(await readFile(join(downloads, reportFile)), Buffer.from(markdown))
    assert.equal(await report(), true)
    assert.deepEqual(await readFile(join(downloads, `${id}.report (1).md`)), Buffer.from(markdown))

    for (const diagnostic of ['', '## 할 일 조회 확인 필요\n\n로그인을 확인해 주세요.', '## 결재 필요\n\n권한 요청']) {
      await store.writeText(reportFile, diagnostic)
      await assert.rejects(report(), /보고서/)
    }
    assert.equal(dialogs, 0)
    console.log('결재 문서·보고서 직접 다운로드 · 설정 폴더·(1) 중복 회피·재검증·실패 시 정리 확인')
  } finally {
    setDialog(undefined)
    await api.setSettings({ downloadDir: undefined }).catch(() => {})
    await store.writeText(reportFile, original)
    await rm(docs, { recursive: true, force: true })
    await rm(downloads, { recursive: true, force: true })
  }
}
