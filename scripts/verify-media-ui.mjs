// Run after npm run build; real App/preload/main/media protocol, isolated user data, synthetic files.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'lt-media-integration-'))
const output = process.env.LT_MEDIA_UI_OUTPUT ?? path.join(root, 'output/media-review')
await fs.mkdir(output, { recursive: true })

async function electronCheck({ root, temp, output }) {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const fs = require('node:fs/promises')
  const path = require('node:path')
  const assert = require('node:assert/strict')
  let frozenSource
  const realStat = fs.stat.bind(fs)
  fs.stat = (file, ...args) => frozenSource?.path === file ? Promise.resolve(frozenSource.info) : realStat(file, ...args)
  require('node:os').homedir = () => path.join(temp, 'home')
  app.setPath('userData', path.join(temp, 'profile'))
  require(path.join(root, 'out/main/index.js'))
  // The user opens media while the general-chat directory is still loading.
  ipcMain.removeHandler('app:generalChatDirectory')
  ipcMain.handle('app:generalChatDirectory', () => new Promise(() => {}))
  // No provider process or model request is created by the UI fixture.
  ipcMain.removeHandler('agent:create')
  let agentCreated = false
  let agentSessionId
  ipcMain.handle('agent:create', (_event, options) => { agentCreated = true; agentSessionId = options.id; return { ok: true } })
  await app.whenReady()
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  let win
  for (let i = 0; i < 100 && !win; i++) { win = BrowserWindow.getAllWindows()[0]; if (!win) await pause(30) }
  assert.ok(win, 'Application window created')
  const run = body => win.webContents.executeJavaScript(`(async () => { ${body} })()`)
  const layoutState = () => run(`
    const selectors=['.agent-panel','.agent-timeline-wrap','.agent-timeline','.agent-prompt','.agent-composer','.agent-attachments.pending .agent-media-list','.agent-msg.assistant .agent-media-preview'];
    return {width:innerWidth,height:innerHeight,elements:selectors.flatMap(selector=>[...document.querySelectorAll(selector)].map(element=>({selector,rect:element.getBoundingClientRect().toJSON(),scrollHeight:element.scrollHeight,clientHeight:element.clientHeight,scrollTop:element.scrollTop}))) };
  `)
  const wait = async (condition, label, attempts = 200) => {
    for (let i = 0; i < attempts; i++) {
      if (await run(`return (${condition})`).catch(() => false)) return
      await pause(50)
    }
    throw new Error(`Timed out: ${label}\n${JSON.stringify(await layoutState())}\n${await run('return document.body.innerText.slice(-4000)')}`)
  }
  const sample = path.join(temp, 'project', 'movie.mp4')
  const audio = path.join(temp, 'project', 'sound.wav')
  const open = (file, id, state) => win.webContents.send('tabs:receive', { kind: 'doc', tab: { kind: 'media', path: file, title: path.basename(file), id, side: 'left', mediaState: state } })
  const screenshot = async name => {
    await pause(200)
    await fs.writeFile(path.join(output, `${name}.png`), (await win.webContents.capturePage()).toPNG())
  }
  const checks = []
  try {
    await wait("!!document.querySelector('.case-sidebar-trigger')", 'App ready')
    win.setMinimumSize(320, 240)
    let compactApplied = false
    for (let i = 0; i < 20; i++) {
      if (win.isMaximized()) win.unmaximize()
      win.setBounds({ x: 20, y: 40, width: 1024, height: 686 })
      win.setContentSize(1024, 658)
      if (await run('return innerWidth<=1024 && innerHeight<=658').catch(() => false)) {
        compactApplied = true
        break
      }
      await pause(100)
    }
    let emulatedCompact = false
    if (!compactApplied) {
      // macOS CI headless displays can clamp native BrowserWindow dimensions to 1280x800; emulate the exact compact viewport.
      win.webContents.enableDeviceEmulation({
        screenPosition: 'desktop',
        screenSize: { width: 1024, height: 658 },
        viewPosition: { x: 0, y: 0 },
        deviceScaleFactor: 0,
        viewSize: { width: 1024, height: 658 },
        scale: 1
      })
      emulatedCompact = true
    }
    await wait('innerWidth<=1024 && innerHeight<=658', 'Compact display size applied')
    await run(`window.testButton = label => [...document.querySelectorAll('.media-viewer button')].find(item=>item.textContent.trim()===label && item.checkVisibility({checkVisibilityCSS:true})); window.testMedia = () => [...document.querySelectorAll('.media-viewer video,.media-viewer audio')].find(item=>item.checkVisibility({checkVisibilityCSS:true}));`)
    win.webContents.send('tabs:receive', { kind: 'terminal', tab: { id: 'media-fixture-agent', kind: 'agent', agentProvider: 'claude', title: '미디어 검토', cwd: path.dirname(sample), side: 'right', createdAt: Date.now() } })
    for (let i = 0; i < 200 && !agentCreated; i++) await pause(50)
    assert.ok(agentCreated, 'Fixture agent mounted')
    open(sample, 'media-fixture-video')
    await wait("testMedia()?.tagName==='VIDEO' && testMedia().readyState>=2", 'MP4 decode over real lt-media protocol')
    const original = await run('return {url:testMedia().src,duration:testMedia().duration}')
    assert.ok(original.url.startsWith('lt-media://snapshot/'))
    assert.equal(original.duration, 2)
    await run('await testMedia().play()')
    await wait('testMedia().currentTime>.15', 'Native MP4 playback advances')
    await run('testMedia().pause()')
    const ranges = await run(`
      const good=await fetch(testMedia().src,{headers:{Range:'bytes=0-31'}});
      const invalid=await fetch(testMedia().src,{headers:{Range:'bytes=999999999-'}});
      return {status:good.status,length:(await good.arrayBuffer()).byteLength,range:good.headers.get('content-range'),invalid:invalid.status};
    `)
    assert.equal(ranges.status, 206)
    assert.equal(ranges.length, 32)
    assert.equal(ranges.invalid, 416)
    checks.push('Actual MP4 decoding and HTTP byte ranges')

    const foreign = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    await foreign.loadURL('data:text/html,<html>Token isolation check</html>')
    const crossed = await foreign.webContents.executeJavaScript(`fetch(${JSON.stringify(original.url)}).then(r=>r.ok).catch(()=>false)`)
    foreign.destroy()
    assert.equal(crossed, false, 'Other webContents cannot read a media token')
    checks.push('Cross-window media capability rejection')

    await run("testMedia().currentTime=.4")
    await wait('!testMedia().seeking && Math.abs(testMedia().currentTime-.4)<.02', 'Video seek')
    await run("testButton('구간 시작').click()")
    await run("testMedia().currentTime=.9")
    await wait('!testMedia().seeking && Math.abs(testMedia().currentTime-.9)<.02', 'Video seek end')
    await run("testButton('구간 끝').click()")
    await wait("!testButton('이 구간 질문').disabled", 'Range selected')
    await run("testButton('이 구간 질문').click()")
    await wait("document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip').length>=2", 'Media range and actual captured image reach Agent input')
    const labels = await run("return [...document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip')].map(item=>({text:item.textContent,title:item.title}))")
    assert.ok(labels.some(item => item.text.includes('0:00.400–0:00.900')))
    assert.ok(labels.some(item => item.text.includes('화면 캡처')))
    assert.equal(await run("return [...document.querySelectorAll('.agent-composer-right button')].some(b => b.textContent.trim() === '일괄 지시')"), false, 'Attachment prompts reserve the composer for the cited media')
    const captures = await fs.readdir(path.join(path.dirname(sample), '.legal-terminal/media-context'))
    assert.equal(captures.length, 1)
    const imagePath = path.join(path.dirname(sample), '.legal-terminal/media-context', captures[0])
    const imageReference = imagePath.replace(/\\/g, '/')
    const videoReference = sample.replace(/\\/g, '/')
    const capture = await fs.readFile(imagePath)
    assert.equal(capture[0], 255)
    assert.equal(capture[1], 216)
    checks.push('Canvas capture with real protocol CORS and saved JPEG attachment in Agent input')

    await run(`const card=[...document.querySelectorAll('.agent-attachments.pending .agent-media-preview')].find(item=>item.dataset.mediaPath===${JSON.stringify(imageReference)});card.scrollIntoView({block:'nearest'});`)
    await wait("document.querySelector('.agent-attachments.pending .agent-media-preview img')?.naturalWidth>0", 'Captured frame appears directly in Agent input')
    assert.equal(await run("return document.querySelectorAll('.agent-attachments.pending .agent-media-preview video').length"), 0, 'Quoting a movie does not auto-load its full file')
    await run(`const card=[...document.querySelectorAll('.agent-attachments.pending .agent-media-preview')].find(item=>item.dataset.mediaPath===${JSON.stringify(videoReference)});card.scrollIntoView({block:'nearest'});[...card.querySelectorAll('button')].find(button=>button.textContent==='미리보기 불러오기').click();`)
    await wait("document.querySelector('.agent-attachments.pending .agent-media-preview video')?.readyState>=3 && !document.querySelector('.agent-attachments.pending .agent-media-preview video')?.seeking", 'Quoted video plays inside Agent input')
    const inline = await run("const video=document.querySelector('.agent-attachments.pending .agent-media-preview video'); return {time:video.currentTime,paused:video.paused,url:video.src}")
    assert.ok(Math.abs(inline.time - .9) < .02, 'inline quote preserves the selected timestamp')
    assert.equal(inline.paused, true, 'inline quoted media does not autoplay')
    assert.match(inline.url, /^lt-media:\/\/snapshot\//)
    checks.push('Inline image decoding, explicit video loading, immutable quoted time and no autoplay')

    const answerId = 'inline-media-answer'
    win.webContents.send('agent:event', { type: 'message:assistant_delta', sessionId: agentSessionId, messageId: answerId,
      text: `확인할 파일입니다.\n\n![선택한 장면](<${imageReference}>)\n\n[인용 영상](<${videoReference}>)` })
    win.webContents.send('agent:event', { type: 'message:assistant_done', sessionId: agentSessionId, messageId: answerId })
    await wait("document.querySelectorAll('.agent-msg.assistant .agent-media-preview').length===2", 'Assistant media references become inline cards')
    const pendingLayout = await layoutState()
    assert.ok(pendingLayout.elements.find(item=>item.selector==='.agent-timeline-wrap').clientHeight>=64, `Pending media must leave a usable message viewport: ${JSON.stringify(pendingLayout)}`)
    assert.ok(pendingLayout.elements.find(item=>item.selector==='.agent-prompt').rect.bottom<=pendingLayout.height+1, 'Pending composer remains inside the window')
    assert.equal(await run("return document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip').length"), 2, 'Pending attachments remain in place during assistant preview')
    // User intent stops auto-follow before its queued animation-frame update runs.
    await run(`
      const timeline=document.querySelector('.agent-timeline');
      timeline.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-300}));
      document.querySelector('.agent-msg.assistant .agent-media-preview').scrollIntoView({block:'start'});
      timeline.dispatchEvent(new Event('scroll',{bubbles:true}));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    `)
    await wait("(() => { const view=document.querySelector('.agent-timeline').getBoundingClientRect(),card=document.querySelector('.agent-msg.assistant .agent-media-preview').getBoundingClientRect(); return card.bottom>view.top && card.top<view.bottom })()", 'User scroll keeps the image card visible after auto-follow settles')
    await wait("document.querySelector('.agent-msg.assistant .agent-media-preview img')?.naturalWidth>0", 'Assistant image link resolves through actual media protocol')
    assert.equal(await run("return document.querySelectorAll('.agent-msg.assistant video').length"), 0, 'Assistant movie reference waits for activation')
    await screenshot('agent-inline-media')
    await fs.writeFile(path.join(output, 'agent-inline-media-layout.json'), JSON.stringify(await layoutState(), null, 2))
    checks.push('Compact window keeps pending media and a visible conversation with viewport-gated image loading')
    checks.push('Assistant Markdown image and video links display in the conversation')

    if (emulatedCompact) win.webContents.disableDeviceEmulation()
    win.unmaximize()
    win.setSize(1280, 800)
    await pause(150)
    await wait('testMedia()?.readyState>=3 && !testMedia().seeking', 'Paused frame is fully buffered')
    const layout = await run(`
      const viewer=[...document.querySelectorAll('.media-viewer')].find(item=>item.checkVisibility({checkVisibilityCSS:true}));
      const rect=viewer.getBoundingClientRect();
      return {rect:{left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom},width:innerWidth,height:innerHeight,overflow:viewer.scrollWidth-viewer.clientWidth};
    `)
    assert.ok(layout.rect.left>=0 && layout.rect.right<=layout.width+1 && layout.rect.top>=0 && layout.rect.bottom<=layout.height+1)
    assert.ok(layout.overflow<=1, 'Media controls fit minimum window width')
    await screenshot('media-review-min-window')
    checks.push('Minimum main-window layout without horizontal clipping')

    frozenSource = { path: sample, info: await realStat(sample) }
    await fs.copyFile(path.join(temp, 'replacement.mp4'), sample)
    assert.equal(await run('return testMedia().src'), original.url, 'Candidate change must not auto-replace review')
    await run("testButton('원본 다시 읽기').click()")
    await wait(`testMedia()?.src!==${JSON.stringify(original.url)} && testMedia()?.readyState>=2`, 'Explicit revision refresh')
    const newer = await run('return testMedia().src')
    await run(`const select=document.querySelector('.media-viewer [aria-label="리뷰 버전"]');const choices=[...select.options].filter(option=>option.value!==select.value);select.value=choices[0].value;select.dispatchEvent(new Event('change',{bubbles:true}));`)
    await wait(`testMedia()?.src!==${JSON.stringify(newer)} && testMedia()?.readyState>=2`, 'Previous revision selection')
    checks.push('Explicit reread with every stat field frozen, no auto-replacement, previous revision')

    await run("testMedia().currentTime=1.6")
    await wait('!testMedia().seeking', 'Move away before attachment reveal')
    await run("[...document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip')].find(item=>item.textContent.includes('0:00.400–0:00.900')).click()")
    await wait('testMedia()?.readyState>=2 && Math.abs(testMedia().currentTime-.9)<.02', 'Attachment restores quoted version and time')
    checks.push('Media attachment click restores quoted revision/time')

    const { publishMedia } = await import(require('node:url').pathToFileURL(path.join(root, 'scripts/publish-media.mjs')).href)
    const beforePublish = await run('return testMedia().src')
    const published = await publishMedia(path.dirname(sample), 'ffmpeg', 'movie.mp4', 'render.py')
    await wait("!!testButton('새 버전 보기')", 'Explicit completed revision publication')
    assert.equal(await run('return testMedia().src'), beforePublish, 'Publication cannot replace the active review automatically')
    await run("testButton('새 버전 보기').click()")
    await wait(`testMedia()?.readyState>=2 && testMedia().src!==${JSON.stringify(beforePublish)}`, 'Published new output playback')
    const publishedPath = path.join(path.dirname(sample), published.completed.path)
    assert.equal(await run(`return JSON.parse(document.querySelector('.media-viewer [aria-label="리뷰 버전"]').value)[0]`), publishedPath)
    checks.push('Unique completed output + atomic manifest updates review independent of original file metadata')

    const quoteFile = async file => {
      await run("document.querySelector('.work-left .tab-quote').click()")
      await wait(`[...document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip')].some(el => el.querySelector('.agent-attachment-kind').textContent === '파일' && el.title.includes(${JSON.stringify(file)}))`, 'Quote the displayed media file')
    }
    await quoteFile(publishedPath)
    open(audio, 'media-fixture-audio')
    await wait("testMedia()?.tagName==='AUDIO' && testMedia().readyState>=2", 'Native WAV playback')
    await quoteFile(audio)
    checks.push('Whole-file citations use the displayed video revision and audio file')
    await run('testMedia().muted=true; await testMedia().play()')
    await wait('testMedia().currentTime>.1', 'Native WAV playback advances')
    await run('testMedia().pause()')
    await run("testMedia().currentTime=.5")
    await wait('!testMedia().seeking', 'Audio seek')
    await run("testButton('이 시점 질문').click()")
    await wait("[...document.querySelectorAll('.agent-attachments.pending .agent-attachment-chip')].some(item=>item.textContent.includes('sound.wav') && item.textContent.includes('0:00.500'))", 'Audio time reference reaches Agent')
    assert.equal((await fs.readdir(path.join(path.dirname(sample), '.legal-terminal/media-context'))).length, 1, 'Audio creates no fake frame capture')
    checks.push('WAV playback/seek and time-only attachment')
    const videoSnapshot = await run('return document.querySelector(".media-viewer video")?.src')
    assert.ok(videoSnapshot, 'Inactive video remains mounted')
    assert.equal(await run('return document.querySelector(".media-viewer video").paused'), true)
    await run("[...document.querySelectorAll('.tab-title')].find(item=>item.textContent==='movie.mp4').click()")
    await wait("testMedia()?.tagName==='VIDEO'", 'Return to inactive video tab')
    assert.equal(await run('return testMedia().src'), videoSnapshot, 'Tab return keeps existing snapshot token')
    assert.equal(await run('return testMedia().paused'), true, 'Tab return does not resume playback')
    checks.push('Tab switching pauses and retains exact media snapshot')
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ checks, platform: process.platform, screenshots: ['agent-inline-media.png', 'media-review-min-window.png'] }, null, 2))
    console.log('MEDIA_UI_RESULT '+JSON.stringify({checks,output}))
    app.exit(0)
  } catch (error) {
    await screenshot('media-review-failure').catch(()=>{})
    await fs.writeFile(path.join(output, 'media-review-failure.json'), JSON.stringify({ error:{message:error.message,stack:error.stack},layout:await layoutState() }, null, 2)).catch(()=>{})
    console.error(error.stack ?? String(error))
    app.exit(1)
  }
}

try {
  await fs.mkdir(path.join(temp, 'project'), { recursive: true })
  for (const [name, color] of [['project/movie.mp4', 'red'], ['replacement.mp4', 'blue']]) await fs.copyFile(path.join(root, 'scripts/fixtures/media-review', color + '.mp4'), path.join(temp, name))
  await fs.copyFile(path.join(root, 'scripts/fixtures/media-review/tone.wav'), path.join(temp, 'project/sound.wav'))
  const launcher = path.join(temp, 'run.cjs')
  await fs.writeFile(launcher, `(${electronCheck.toString()})(${JSON.stringify({root,temp,output})}).catch(error=>{console.error(error);require('electron').app.exit(1)})`)
  const { default: electron } = await import('electron')
  const env = {...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, [`--user-data-dir=${path.join(temp,'profile')}`, launcher], { cwd: root, env, stdio: 'inherit' })
  const timeout = setTimeout(()=>child.kill(), 120_000)
  const code = await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)})
  clearTimeout(timeout)
  assert.equal(code,0,'Integrated media UI checks failed')
} finally { await fs.rm(temp,{recursive:true,force:true}) }
