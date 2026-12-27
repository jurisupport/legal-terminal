import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'html-scroll-'))
const app = await fs.readFile(path.join(root, 'src/renderer/src/App.tsx'), 'utf8')
const parsed = ts.createSourceFile('App.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const names = new Set(['HtmlView', 'offlineBoardHtml', 'htmlWithLocalBase', 'localFileBaseHref', 'useRemoteFileVersion', 'HTML_VIEWER_DEFAULT_STYLE', 'REMOTE_FILE_CHANGED_EVENT'])
const declarations = parsed.statements.filter(node =>
  (ts.isFunctionDeclaration(node) && names.has(node.name?.text)) ||
  (ts.isVariableStatement(node) && node.declarationList.declarations.some(decl => names.has(decl.name.getText(parsed))))
).map(node => node.getText(parsed)).join('\n')
assert.equal(declarations.includes('function HtmlView'), true)
const source = String.raw`
import React, { useState, useEffect, useMemo, useRef } from 'react'
import DOMPurify from 'dompurify'
import { watchPageBoundary } from './src/renderer/src/utils/pageBoundary'
import { ReadButton } from './src/renderer/src/ReadAloud'
import { createRoot } from 'react-dom/client'
import './src/renderer/src/styles.css'
const isRemotePath = path => path?.startsWith('ssh://')
const fileNameFromPath = path => path.split('/').pop()
const SelectionAsk = () => null
const SelectionMenu = () => null
const DocDownloadButton = () => null
const TextDoc = ({ actions, text }) => <div className="html-source">{actions}<pre>{text}</pre></div>
${declarations}
const root = createRoot(document.getElementById('root'))
const fixturePath = 'ssh://fixture/case/document.html'
const original = '<html><head><style>body{width:1800px;max-width:none}p{height:40px;margin:0}</style></head><body>' +
  Array.from({ length: 150 }, (_, i) => '<p>문단 ' + i + '</p>').join('') + '</body></html>'
let disk = original, version = 1, saved, generation = 0, loadedDocument, stage = 'initial mount'
window.lt = { fs: {
  readText: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return { kind: 'text', text: disk } },
  stat: async () => ({ ok: true, size: disk.length, mtimeMs: version })
} }
const pause = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
const wait = async fn => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await pause() }
  throw Error('Timed out: ' + fn)
}
const checks = []
const check = (value, label, detail = '') => { if (!value) throw Error(label + ': ' + detail); checks.push(label) }
const frame = () => document.querySelector('iframe')
const pos = () => {
  const view = frame()?.contentWindow
  if (!view) throw Error('Expected a loaded iframe during ' + stage)
  return { top: view.scrollY, left: view.scrollX }
}
const nextPaint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
async function waitForFrame(previous, text) {
  await wait(() => {
    const current = frame(), doc = current?.contentDocument
    return doc && doc !== previous && doc === loadedDocument && doc.readyState === 'complete' &&
      doc.body?.textContent.includes(text)
  })
  await nextPaint()
  return frame()
}
const same = (expected, label) => {
  const actual = pos()
  check(Math.abs(actual.top - expected.top) < 2 && Math.abs(actual.left - expected.left) < 2,
    label, JSON.stringify({ actual, expected }))
}
async function mount() {
  const previous = frame()?.contentDocument
  stage = 'mount generation ' + (generation + 1)
  root.render(<HtmlView key={++generation} path={fixturePath} onAsk={() => {}}
    scrollKey={fixturePath} initialScroll={saved} onScrollPosition={value => {
      saved = value
      loadedDocument = frame()?.contentDocument
    }} />)
  return waitForFrame(previous, '문단 0')
}
async function refresh(text, expectedText) {
  stage = 'refresh: ' + expectedText
  const previous = frame()?.contentDocument
  disk = text; version++
  window.dispatchEvent(new CustomEvent(REMOTE_FILE_CHANGED_EVENT, { detail: { paths: [fixturePath] } }))
  return waitForFrame(previous, expectedText)
}
window.uiCheck = async (crossOriginUrl) => {
  try {
  await mount()
  frame().contentWindow.scrollTo(230, 2400)
  await wait(() => saved?.top === 2400 && saved?.left === 230)
  await nextPaint()
  const before = pos()
  stage = 'page boundary'
  const view = frame().contentWindow
  // innerHeight includes the horizontal scrollbar on Windows.
  const height = view.document.scrollingElement.clientHeight
  const step = height - 80
  view.document.body.dispatchEvent(new view.WheelEvent('wheel', { deltaY: step, bubbles: true }))
  // A previous gesture may end after the new wheel but before its first move.
  view.document.dispatchEvent(new view.Event('scrollend'))
  view.scrollBy(0, step)
  await wait(() => saved?.top === before.top + step)
  const line = document.querySelector('.page-boundary')
  check(!!line, 'A pending scrollend cannot clear the new boundary', JSON.stringify({height, step, top: view.scrollY, before}))
  const expectedTop = frame().getBoundingClientRect().top + frame().clientTop + 80
  check(Math.abs(line.getBoundingClientRect().top - expectedTop) < 2, 'HTML marker uses the frame offset and actual overlap')
  view.scrollTo(before.left, before.top)
  await wait(() => saved?.top === before.top && !line.isConnected)
  check(frame().getAttribute('sandbox') === 'allow-same-origin', 'Iframe remains script-disabled')
  await refresh(original.replace('문단 149', '수정된 문단 149'), '수정된 문단 149')
  same(before, 'Remote refresh preserves vertical and horizontal offsets')
  stage = 'switch to source mode'
  const renderedDocument = frame()?.contentDocument
  document.querySelector('[title="HTML 코드 보기"]').click()
  await wait(() => document.querySelector('.html-source'))
  stage = 'return from source mode'
  document.querySelector('[title="HTML 렌더링 보기"]').click()
  await waitForFrame(renderedDocument, '문단 0')
  same(before, 'Returning from source mode preserves rendered position')
  stage = 'unmount'
  root.render(null)
  await wait(() => !frame())
  await mount()
  same(before, 'Remount restores parent saved position')
  await refresh('<html><body>짧은 문서</body></html>', '짧은 문서')
  same({ top: 0, left: 0 }, 'Shorter document clamps both offsets')
  check(saved.top === 0 && saved.left === 0, 'Clamped offsets replace saved position')
  await refresh(original, '문단 149')
  same({ top: 0, left: 0 }, 'Growing document does not restore stale out-of-range offsets')
  saved = { key: '/different/document.html', top: 1200, left: 100 }
  await mount()
  same({ top: 0, left: 0 }, 'Position from another document is ignored')
  stage = 'follow cross-origin link'
  const errors = []
  const captureError = event => errors.push(event.message)
  window.addEventListener('error', captureError)
  const loaded = new Promise(resolve => frame().addEventListener('load', resolve, { once: true }))
  const link = frame().contentDocument.createElement('a')
  link.href = crossOriginUrl
  link.textContent = '다른 출처의 문서'
  frame().contentDocument.body.append(link)
  link.click()
  await loaded
  await nextPaint()
  check(frame().contentDocument === null, 'Following a link can load a different origin')
  check(errors.length === 0, 'Cross-origin load does not read protected scroll properties', JSON.stringify(errors))
  check(frame().getAttribute('sandbox') === 'allow-same-origin', 'Cross-origin navigation keeps scripts disabled')
  window.removeEventListener('error', captureError)
  return { checks: checks.length, scenarios: checks }
  } catch (error) {
    const current = frame(), doc = current?.contentDocument
    throw Error(JSON.stringify({ stage, error: error.message, stack: error.stack, completed: checks,
      frame: Boolean(current), readyState: doc?.readyState, loadedCurrentDocument: doc === loadedDocument,
      sourceMode: Boolean(document.querySelector('.html-source')), saved }))
  }
}
`

try {
  await build({ stdin: { contents: source, resolveDir: root, loader: 'tsx' }, bundle: true,
    outfile: path.join(temp, 'ui.js'), platform: 'browser', jsx: 'automatic',
    loader: { '.ttf': 'file' }, define: { 'process.env.NODE_ENV': '"production"' } })
  await fs.writeFile(path.join(temp, 'index.html'), '<html><head><meta charset="utf-8"><link rel="stylesheet" href="ui.css"><style>#root{height:100vh;display:flex;flex-direction:column}</style></head><body><div id="root"></div><script src="ui.js"></script></body></html>')
  await fs.writeFile(path.join(temp, 'main.cjs'), String.raw`
    const { app, BrowserWindow } = require('electron')
    app.setPath('userData', ${JSON.stringify(path.join(temp, 'profile'))})
    app.whenReady().then(async () => {
      const w = new BrowserWindow({ width: 1100, height: 800, show: false, webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false } })
      const server = require('node:http').createServer((_request, response) => {
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end('<html><body>Local cross-origin fixture</body></html>')
      })
      try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        await w.loadFile(${JSON.stringify(path.join(temp, 'index.html'))})
        console.log('HTML_SCROLL_RESULT ' + JSON.stringify(await w.webContents.executeJavaScript('window.uiCheck(' + JSON.stringify('http://127.0.0.1:' + server.address().port) + ')')))
        server.close()
        app.exit(0)
      } catch (error) { server.close(); console.error(error); app.exit(1) }
    })
  `)
  const electron = process.platform === 'darwin'
    ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    : path.join(root, 'node_modules/electron/dist/electron' + (process.platform === 'win32' ? '.exe' : ''))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = await new Promise((resolve, reject) => {
    const child = spawn(electron, [path.join(temp, 'main.cjs')], { env })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    child.on('error', reject)
    const timeout = setTimeout(() => { child.kill(); reject(Error('HTML scroll check timed out\n' + output)) }, 30_000)
    child.on('exit', code => { clearTimeout(timeout); resolve({ code, output }) })
  })
  assert.equal(result.code, 0, result.output)
  console.log(result.output.split('\n').filter(line => line.includes('HTML_SCROLL_RESULT')).join('\n'))
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
