// Run after npm run build. Use real document IPC and viewers with an isolated profile.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { createHwpxFromMarkdown } from '../src/main/hwpxExport.ts'

async function check(root) {
  const { app, BrowserWindow, dialog, ipcMain } = require('electron')
  const assert = require('node:assert/strict')
  const { readFile, writeFile } = require('node:fs/promises')
  const { join } = require('node:path')
  const file = name => join(__dirname, name)
  require('node:os').homedir = () => file('home')
  app.setPath('home', file('home'))
  app.setPath('userData', file('profile'))
  require(join(root, 'out/main/index.js'))
  ipcMain.removeHandler('app:generalChatDirectory')
  ipcMain.handle('app:generalChatDirectory', () => new Promise(() => {}))
  await app.whenReady()
  const wait = async (condition, label) => {
    for (let i = 0; i < 200; i++) {
      if (await condition()) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label + '\n' + await window()?.webContents.executeJavaScript('document.body.innerText.slice(-900)'))
  }
  const window = () => BrowserWindow.getAllWindows()[0]
  await wait(window, 'app window')
  const web = window().webContents
  const run = expression => web.executeJavaScript(expression)
  await wait(() => run("!!document.querySelector('.case-sidebar-trigger')"), 'renderer')
  const open = async (name, condition, kind) => {
    web.send('tabs:receive', { kind: 'doc', tab: { id: name, title: name, path: file(name), kind, side: 'left' } })
    await wait(() => run(condition), name)
  }
  const read = name => run(`window.lt.fs.readText(${JSON.stringify(file(name))})`)
  await writeFile(file('서면.md'), '원본')
  await writeFile(file('서면.md.conflict2'), '충돌 사본')
  assert.equal((await read('서면.md.conflict2')).text, '충돌 사본')
  // Old workspaces stored these as generic file tabs.
  await open('서면.md.conflict2', "document.querySelector('.cm-content')?.textContent.includes('충돌 사본')", 'file')
  await run(`document.querySelector('.cm-content').focus(); document.execCommand('insertText', false, '수정')`)
  await run(`document.querySelector('button[aria-label="저장"]').click()`)
  await wait(async () => (await readFile(file('서면.md.conflict2'), 'utf8')).includes('수정'), 'save to copy')
  assert.equal(await readFile(file('서면.md'), 'utf8'), '원본')

  await writeFile(file('목록.CSV.CONFLICT12'), 'id,value\n1,copy')
  assert.equal((await read('목록.CSV.CONFLICT12')).ext, '.csv')
  await writeFile(file('메모.txt.conflict1.conflict2'), '두 번째 사본')
  assert.equal((await read('메모.txt.conflict1.conflict2')).text, '두 번째 사본')
  for (const name of ['unknown.bin.conflict1', 'a.md.conflicted', 'a.md.conflict1.bak']) {
    await writeFile(file(name), 'unsupported')
    assert.equal((await read(name)).kind, 'binary', name)
  }
  await writeFile(file('문서.htm.conflict'), '<p>HTML 사본</p>')
  await open('문서.htm.conflict', "document.querySelector('.html-frame')?.contentDocument?.body.innerText.includes('HTML 사본')")
  const hwp = await run(`window.lt.fs.readHwpMarkdown(${JSON.stringify(file('계약서.hwpx.conflict1'))})`)
  assert.equal(hwp.markdown, '한글 사본', hwp.error)
  await open('계약서.hwpx.conflict1', "document.body.innerText.includes('한글 사본') && !!document.querySelector('[title=\"Markdown 파일로 저장\"]')")
  let suggestedPath
  dialog.showSaveDialog = async (_parent, options) => {
    suggestedPath = options.defaultPath
    return { canceled: true }
  }
  await run(`document.querySelector('[title="Markdown 파일로 저장"]').click()`)
  await wait(() => suggestedPath, 'HWPX export dialog')
  assert.equal(suggestedPath, file('계약서.hwpx.conflict1.md'))
  const pdf = new BrowserWindow({ show: false })
  await pdf.loadURL('data:text/html,<p>Copy PDF</p>')
  await writeFile(file('기록.pdf.conflict3'), await pdf.webContents.printToPDF({}))
  pdf.destroy()
  await open('기록.pdf.conflict3', "document.querySelector('.textLayer')?.textContent.includes('Copy PDF')", 'file')
  console.log('Conflict files verified: Markdown read/save isolation, CSV, HTML, HWPX, PDF, unknown formats')
  app.exit(0)
}

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'lt-conflict-'))
try {
  await mkdir(join(temp, 'home'))
  await mkdir(join(temp, 'profile'))
  await writeFile(join(temp, '계약서.hwpx.conflict1'), createHwpxFromMarkdown('한글 사본', '검증'))
  const launcher = join(temp, 'check.cjs')
  await writeFile(launcher, `(${check})(${JSON.stringify(root)}).catch(e => { console.error(e); require('electron').app.exit(1) })`)
  const env = { ...process.env, HOME: join(temp, 'home') }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  execFileSync(electron, [`--user-data-dir=${join(temp, 'profile')}`, launcher], { env, stdio: 'inherit', timeout: 60_000 })
} finally {
  await rm(temp, { recursive: true, force: true })
}
