// Exercise the actual renderer, preload, MP3 worker and file writer offline.
// Only the native file picker and Gemini responses are substituted.
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'vite'
import { build as bundle } from 'esbuild'
import electron from 'electron'

const temp = await mkdtemp(path.resolve('.speech-test-'))
const fixture = String.raw`
import { createRoot } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { speechFollow, speechHighlightField } from '../src/renderer/src/speechFollow'
import { ReadAloudPlayer, readAloud } from '../src/renderer/src/ReadAloud'
localStorage.setItem('speech.rate', '1.5')
createRoot(document.getElementById('root')).render(<ReadAloudPlayer />)
const text = () => document.body.innerText
const button = name => [...document.querySelectorAll('button')].find(b => b.innerText === name)
const wait = async fn => {
  for (let i = 0; i < 300; i++) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw Error('Timeout: ' + fn + ' ' + text())
}
const check = (ok, msg) => { if (!ok) throw Error(msg + ' ' + text()) }
window.run = async () => {
  await new Promise(r => setTimeout(r, 80))
  const pane = document.createElement('pre')
  pane.style.cssText = 'height:110px;width:220px;line-height:26px;overflow:auto;white-space:pre-wrap;word-break:break-all'
  document.body.prepend(pane)
  const selected = '가'.repeat(140) + '나'.repeat(480) + '다'.repeat(240)
  pane.textContent = selected + selected
  const range = document.createRange()
  range.setStart(pane.firstChild, selected.length)
  range.setEnd(pane.firstChild, selected.length * 2)
  const current = () => [...(CSS.highlights.get('speech-word') ?? [])][0]
  readAloud(selected, '선택 영역', false, range)
  await wait(() => button('MP3 저장'))
  button('MP3 저장').click()
  await new Promise(r => setTimeout(r, 30))
  await wait(() => button('MP3 저장'))
  check(!document.querySelector('input'), 'cancellation must not start speech')
  button('재생').click()
  await wait(() => button('일시정지'))
  await wait(() => current()?.startOffset === selected.length && pane.scrollTop > 0)
  const firstTop = pane.scrollTop
  const audio = document.querySelector('audio')
  check(audio.playbackRate === 1.5, 'remembered playback rate')
  button('일시정지').click()
  await wait(() => button('재생'))
  button('10초 앞으로').click()
  await wait(() => text().includes('2 / 3') && button('재생'))
  await wait(() => current()?.toString().startsWith('나') && pane.scrollTop > firstTop)
  check(document.querySelector('.speech-caption mark').textContent === current().toString(), 'caption and source must agree')
  check(audio.paused, 'must stay paused when seeking')
  check(Math.abs(audio.currentTime - 4) < 0.5, 'timed skip must use actual clip durations')
  button('MP3 저장').click()
  await new Promise(r => setTimeout(r, 30))
  await wait(() => text().includes('저장 완료'))
  const bar = document.querySelector('input')
  check(+bar.max === 18, 'wrong total duration')
  const seek = time => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(bar, time)
    bar.dispatchEvent(new Event('input', { bubbles: true }))
  }
  // The second clip has 40 equal words over 8 seconds. Seeking while
  // paused and switching speed during playback must use the media clock.
  const speed = document.querySelector('select[aria-label="재생 속도"]')
  const rate = value => {
    speed.value = String(value)
    speed.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const secondStart = selected.length + 140
  seek(7.1)
  await wait(() => current()?.startOffset === secondStart + 5 * 12)
  rate(2)
  button('재생').click()
  await wait(() => audio.playbackRate === 2 && audio.currentTime > 1.6 && current()?.startOffset >= secondStart + 8 * 12)
  rate(0.8)
  await wait(() => audio.playbackRate === 0.8 && audio.currentTime > 1.85)
  button('일시정지').click()
  await wait(() => audio.paused && button('재생'))
  const expectedOffset = secondStart + Math.floor(audio.currentTime / 0.2) * 12
  await wait(() => current()?.startOffset === expectedOffset)
  rate(1.5)
  seek(16)
  await wait(() => text().includes('3 / 3') && button('재생'))
  check(Math.abs(audio.currentTime - 2) < 0.1, 'slider position in last passage')
  await wait(() => current()?.toString().startsWith('다'))
  const lastTop = pane.scrollTop
  button('10초 뒤로').click()
  await wait(() => text().includes('2 / 3') && button('재생'))
  await wait(() => current()?.toString().startsWith('나') && pane.scrollTop < lastTop)
  check(audio.currentTime < 0.1, 'back across boundary')
  seek(17.8)
  await wait(() => text().includes('3 / 3') && button('재생'))
  button('재생').click()
  await wait(() => button('다시 재생'))
  await wait(() => !current())
  button('다시 재생').click()
  await wait(() => text().includes('1 / 3') && button('일시정지'))
  await wait(() => current()?.toString().startsWith('가'))
  button('중지').click()
  await wait(() => !document.querySelector('audio') && !current())
  pane.remove()
}
window.checkFollow = async () => {
  const frame = document.createElement('iframe')
  frame.height = '110'
  document.body.appendChild(frame)
  const d = frame.contentDocument
  d.body.innerHTML = '<p>처음</p><p style="margin-top:900px">제<b>일</b> 끝</p>'
  const follow = speechFollow(['처음 제일 끝'], d.body)
  follow(0, 1)
  await wait(() => frame.contentWindow.scrollY > 0)
  check([...frame.contentWindow.CSS.highlights.get('speech-word')][0].toString() === '제일', 'iframe and inline markup')
  follow(-1, -1)
  frame.remove()
  const prefix = '계약 체결\n'.repeat(280)
  const doc = prefix + '**계약** 체결'
  const editor = new EditorView({ doc, selection: { anchor: prefix.length, head: doc.length }, parent: document.body,
    extensions: [speechHighlightField, EditorView.theme({ '&': { height: '130px' }, '.cm-scroller': { overflow: 'auto' } })] })
  const selected = speechFollow(['계약 체결'], { editor, selected: true })
  selected(0, 0)
  await wait(() => editor.scrollDOM.scrollTop > 0 && editor.dom.querySelector('.speech-word')?.textContent === '계약')
  check(editor.state.selection.main.from === prefix.length && editor.state.doc.toString() === doc, 'preserve editor selection and text')
  selected(0, 1)
  check(editor.dom.querySelector('.speech-word')?.textContent === '체결', 'Markdown syntax skipped')
  editor.dispatch({ changes: { from: 0, insert: '수정' } })
  selected(0, 0)
  check(!editor.dom.querySelector('.speech-word'), 'stale editor highlight after edit')
  editor.destroy()
}
window.saveDirect = async () => {
  readAloud('가'.repeat(140) + '나'.repeat(480) + '다'.repeat(240), '문서 전체')
  await wait(() => button('MP3 저장'))
  button('MP3 저장').click()
  await wait(() => text().includes('저장 완료'))
  check(document.querySelector('audio').paused && !document.querySelector('.speech-caption'), 'direct export must stay silent')
  button('중지').click()
  await wait(() => !document.querySelector('audio'))
}
window.checkMp3 = async base64 => {
  const pcm = await new OfflineAudioContext(1, 1, 24000).decodeAudioData(Uint8Array.fromBase64(base64).buffer)
  check(Math.abs(pcm.duration - 18) < 0.15, 'MP3 duration ' + pcm.duration)
  const samples = pcm.getChannelData(0)
  for (const [second, hz] of [[2, 300], [9, 500], [15, 700]]) {
    let peaks = 0
    for (let i = 24000 * second; i < 24000 * (second + 1); i++) {
      if (samples[i] < 0 && samples[i + 1] >= 0) peaks++
    }
    check(Math.abs(peaks - hz) < 3, 'MP3 segment order ' + peaks)
  }
  return pcm.duration
}
`
const main = String.raw`
const { app, BrowserWindow, ipcMain, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { cancelSpeechSave } = require('./speechSave.cjs')
const filePath = path.join(__dirname, '음성.mp3')
app.setPath('userData', path.join(__dirname, 'profile'))
let dialogs = 0
dialog.showSaveDialog = async () => ++dialogs === 1 ? { canceled: true } : { filePath }
const calls = []
ipcMain.on('speech:cancel', e => cancelSpeechSave(e.sender))
ipcMain.handle('speech:synthesize', async (_, input) => {
  const char = input.text[0]
  calls.push(char)
  const [seconds, hz] = { 가: [6, 300], 나: [8, 500], 다: [4, 700] }[char]
  const length = seconds * 24000
  const wav = Buffer.alloc(44 + length * 2)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36)
  wav.writeUInt32LE(length * 2, 40)
  for (let i = 0; i < length; i++) wav.writeInt16LE(12000 * Math.sin(2 * Math.PI * hz * i / 24000), 44 + i * 2)
  return { audio: wav.buffer }
})
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), backgroundThrottling: false } })
  win.webContents.setAudioMuted(true)
  await win.loadFile(path.join(__dirname, 'dist/index.html'))
  await win.webContents.executeJavaScript('window.run()', true)
  await win.webContents.executeJavaScript('window.checkFollow()', true)
  assert.deepEqual(calls, ['가','나','다'])
  const duration = await win.webContents.executeJavaScript('window.checkMp3("' + fs.readFileSync(filePath).toString('base64') + '")')
  await win.webContents.executeJavaScript('window.saveDirect()', true)
  assert.deepEqual(calls, ['가','나','다','가','나','다'])
  await win.webContents.executeJavaScript('window.checkMp3("' + fs.readFileSync(filePath).toString('base64') + '")')
  console.log('PASS direct export, seek, pause, replay, cancel, one synthesis per passage, MP3 order and duration', duration)
  app.exit(0)
}).catch(e => { console.error(e); app.exit(1) })
`
try {
  await writeFile(path.join(temp, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="./ui.tsx"></script>')
  await writeFile(path.join(temp, 'ui.tsx'), fixture)
  await writeFile(path.join(temp, 'main.cjs'), main)
  await build({ root: temp, configFile: false, base: './', logLevel: 'error', esbuild: { jsx: 'automatic' } })
  await bundle({ entryPoints: { speechSave: 'src/main/speechSave.ts', preload: 'src/preload/index.ts' },
    outdir: temp, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', external: ['electron'] })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  execFileSync(electron, [path.join(temp, 'main.cjs')], { env, stdio: 'inherit', timeout: 35000 })
} finally {
  await rm(temp, { recursive: true, force: true })
}
