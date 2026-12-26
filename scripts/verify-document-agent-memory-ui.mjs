// Run after npm run build. Real renderer/preload; isolated files, IPC, and user profile.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'document-agent-memory-'))
const output = path.join(root, 'output/playwright/document-agent-memory')
await fs.mkdir(output, { recursive: true })
await fs.rm(path.join(output, 'failure.png'), { force: true })
await fs.rm(path.join(output, 'failure.json'), { force: true })
const channels = [...new Set((await fs.readFile(path.join(root, 'src/preload/index.ts'), 'utf8')).matchAll(/ipcRenderer\.invoke\('([^']+)'/g).map(match => match[1]))]

async function electronCheck({ root, temp, output, channels }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const fs = require('node:fs')
  const path = require('node:path')
  const assert = require('node:assert/strict')
  app.setPath('userData', path.join(temp, 'profile'))
  const calls = [], checks = []
  let failDraftWrite = false
  const markdown = '# 선택 영역 회귀 검사\n\n' + Array.from({ length: 260 }, (_, i) => `제${i + 1}항 대금은 계약일로부터 30일 이내에 지급한다.\n\n`).join('')
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  const html = '<!doctype html><html><body><h1>HTML 계약서</h1>' + Array.from({ length: 160 }, (_, i) => `<p id="paragraph-${i}">제${i + 1}항 지연이자는 연 5퍼센트로 한다.</p>`).join('') + '</body></html>'
  const settings = { sshProfiles: [], draftsRoot: '/synthetic', notificationSound: 'none', agentDefaultProvider: 'claude' }
  for (const channel of channels) ipcMain.handle(channel, (event, ...args) => {
    calls.push({ channel, args })
    // The user opens a document while the general-chat directory is still loading.
    if (channel === 'app:generalChatDirectory') return new Promise(() => {})
    if (channel === 'caseManagement:get') return { ok: true, state: { generation: 'fixture', revision: 0, ui: { selectedTaskByCase: {}, focus: null, previousFocus: null, recovery: { caseId: null, seenCaseIds: [] } } } }
    if (channel === 'setup:status') return { items: [], ready: true }
    if (channel === 'settings:get' || channel === 'settings:set') return settings
    if (channel === 'app:info') return { platform: process.platform, version: 'Document memory fixture', homeDirectory: '/synthetic' }
    if (channel === 'fs:readText') {
      const text = String(args[0]).endsWith('.html') ? html : markdown
      return { kind: 'text', ext: path.extname(String(args[0])), text, size: Buffer.byteLength(text), mtimeMs: 0 }
    }
    if (channel === 'fs:readBytes') return Uint8Array.from(Buffer.from(image, 'base64')).buffer
    if (channel === 'media:open') return { url: 'data:image/png;base64,' + image, token: 'fixture', size: 68 }
    if (channel === 'fs:createFile') return failDraftWrite
      ? { ok: false, error: '테스트 작업본 저장 실패' }
      : { ok: true, path: args[0].dir + '/' + args[0].name }
    if (channel === 'fs:list') return ['이미지 A.png', '이미지 B.png'].map(name => ({ name, path: '/synthetic/' + name, isDir: false }))
    if (channel === 'fs:stat') return { ok: true, isDir: !path.extname(String(args[0])), size: 100, mtimeMs: 0 }
    if (channel === 'fs:readHwpMarkdown') return { ok: true, markdown }
    if (channel === 'fs:readDocxText') return { ok: true, text: markdown }
    if (['fs:listPdfs', 'case:history', 'case:addHistory', 'sessions:list', 'sessions:byFolder', 'sessions:workLog'].includes(channel)) return []
    if (channel === 'sessions:byCase') return {}
    if (channel === 'sessions:transcript' || channel === 'sessions:current') return null
    if (channel === 'js:hasToken') return false
    if (channel === 'js:tokenStatus' || channel === 'dictation:keyStatus') return 'missing'
    if (channel === 'js:listCases') return { ok: true, cases: [] }
    if (channel === 'js:listHearings') return { ok: true, hearings: [] }
    if (channel === 'js:hearingSummary') return { ok: true, summary: { todayCount: 0, weekCount: 0 } }
    if (channel === 'agent:models') return { ok: true, models: [] }
    if (channel === 'agent:create') {
      event.sender.send('agent:event', { type: 'auth:status', sessionId: args[0].id, state: 'authenticated' })
      return { ok: true }
    }
    if (channel === 'agent:snapshot') return { ok: true, snapshot: { events: [] } }
    if (channel.startsWith('case:get')) return undefined
    if (channel.startsWith('todo:')) return { ok: true, todos: [] }
    return { ok: true }
  })
  await app.whenReady()
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(file|data|blob):/.test(details.url) }))
  const w = new BrowserWindow({ width: Number(process.env.LT_MEMORY_UI_WIDTH ?? 1440), height: Number(process.env.LT_MEMORY_UI_HEIGHT ?? 1000), show: false, webPreferences: { preload: path.join(root, 'out/preload/index.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  const consoleErrors = []
  w.webContents.on('console-message', event => { if (event.level === 'error') consoleErrors.push(event.message) })
  const pause = () => new Promise(resolve => setTimeout(resolve, 50))
  const run = code => w.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const wait = async (condition, label) => {
    for (let i = 0; i < 160; i++) { if (await run(`return (${condition})`)) return; await pause() }
    throw Error(`Timed out: ${label}\n${await run('return document.body.innerText.slice(-3000)')}`)
  }
  const screenshot = async name => fs.writeFileSync(path.join(output, name + '.png'), (await w.webContents.capturePage()).toPNG())
  const clickTab = async title => {
    await run(`const tab = visible('.tab').find(el => el.querySelector('.tab-title')?.textContent === ${JSON.stringify(title)}); if (!tab) throw Error('Missing tab: ' + ${JSON.stringify(title)}); tab.click()`)
  }
  const activeAgent = (title, side = 'right') => `visible('.work-${side} .tab.active .tab-title').some(el => el.textContent === ${JSON.stringify(title)})`
  const sendAgent = async (id, title, side = 'right') => {
    w.webContents.send('tabs:receive', { kind: 'terminal', tab: { id, kind: 'agent', agentProvider: 'claude', title, renamed: true, cwd: '/synthetic', side, createdAt: Date.now() } })
    await wait(activeAgent(title, side), title)
    await wait(`!!document.querySelector('[data-term-id="${id}"] .agent-composer textarea')`, 'Agent composer ready')
    w.webContents.send('agent:event', { type: 'auth:status', sessionId: id, state: 'authenticated' })
    await run(`setValue(document.querySelector('[data-term-id="${id}"] .agent-composer textarea'), '보존할 작성 중 초안')`)
  }
  const sendDoc = async (id, title, kind = 'mdview') => {
    w.webContents.send('tabs:receive', { kind: 'document', tab: { id, kind, path: '/synthetic/' + title, title, side: 'left' } })
    await wait(`visible('.work-left .tab.active .tab-title').some(el => el.textContent === ${JSON.stringify(title)})`, title)
    await wait(kind === 'mdview' ? "visible('.cm-editor').length === 1" : kind === 'image' ? "visible('.image-wrap img').some(el => el.complete && el.naturalWidth > 0)" : "!!document.querySelector('.html-frame')?.contentDocument?.getElementById('paragraph-80')", 'Document content ready')
  }
  const clickNative = async code => {
    const point = await run(`const r = (${code}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }`)
    w.webContents.sendInputEvent({ type: 'mouseMove', ...point })
    w.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    w.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  }
  const drag = async rect => {
    w.webContents.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y })
    w.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: rect.x, y: rect.y })
    for (let step = 1; step <= 8; step++) {
      w.webContents.sendInputEvent({ type: 'mouseMove', button: 'left', modifiers: ['leftButtonDown'], x: Math.round(rect.x + (rect.endX - rect.x) * step / 8), y: rect.y })
      await pause()
    }
    w.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: rect.endX, y: rect.y })
    await wait("visible('.sel-actions button').some(el => el.textContent.includes('이 부분에 지시'))", 'Selection instruction action')
  }
  const openInline = async (sessionId, source) => {
    await clickNative("visible('.sel-actions button').find(el => el.textContent.includes('이 부분에 지시'))")
    await wait("!!popup() && document.activeElement === popup().querySelector('textarea')", 'Inline instruction input focus')
    assert.equal(await run("return popup().querySelector('select').value"), sessionId, 'Inline instruction selects the remembered eligible panel')
    assert.ok(await run(`return popup().querySelector('.inline-selection-source').title.includes(${JSON.stringify(source.text)})`), 'Inline instruction retains the actual selected text')
    // Observe through layout and editor reconciliation, not just the first focus frame.
    await run('await new Promise(resolve => setTimeout(resolve, 300))')
    const bounds = await run(`
      const source = ${source.element}, pane = source.closest('.work-pane').getBoundingClientRect(), rect = popup().getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, paneLeft: pane.left, paneRight: pane.right, paneTop: pane.top, paneBottom: pane.bottom };
    `)
    assert.ok(bounds.left >= bounds.paneLeft - 1 && bounds.right <= bounds.paneRight + 1 && bounds.top >= bounds.paneTop - 1 && bounds.bottom <= bounds.paneBottom + 1, `Inline popup stays within its source pane: ${JSON.stringify(bounds)}`)
    const after = await run(`return ${source.scroll}`)
    assert.ok(Math.abs(after - source.top) <= 0.5, `Opening inline instruction keeps source at ${source.top}; got ${after}`)
    assert.equal(await run("return visible('.sel-actions').length"), 0, 'Selection action closes after opening inline instruction')
  }
  const quoteMarkdown = async sessionId => {
    await run("visible('[title=\"원본(소스)\"]')[0].click(); visible('.cm-scroller')[0].scrollTop = 4000")
    await wait("visible('.cm-host.source').length === 1 && visible('.cm-scroller')[0].scrollTop > 2000", 'Scrolled Markdown source')
    await wait(`(() => {
      const scroller = visible('.cm-scroller')[0], bounds = scroller.getBoundingClientRect();
      return [...scroller.querySelectorAll('.cm-line')].some(el => { const r = el.getBoundingClientRect(); return el.textContent.includes('대금은') && r.top > bounds.top + 120 && r.bottom < bounds.bottom - 100 });
    })()`, 'Markdown virtualized source reaches the scrolled viewport')
    const rect = await run(`
      const scroller = visible('.cm-scroller')[0], bounds = scroller.getBoundingClientRect();
      const el = [...scroller.querySelectorAll('.cm-line')].find(el => {
        const r = el.getBoundingClientRect(); return el.textContent.includes('대금은') && r.top > bounds.top + 120 && r.bottom < bounds.bottom - 100;
      });
      if (!el) throw Error('No visible source paragraph');
      const node = el.firstChild, r = document.createRange();
      r.setStart(node, 0); r.setEnd(node, node.textContent.indexOf('대금은') + '대금은'.length);
      if (r.getClientRects().length !== 1) throw Error('Markdown selection prefix must occupy one visual line');
      const b = r.getBoundingClientRect();
      return { x: Math.ceil(b.left + 1), endX: Math.floor(b.right - 1), y: Math.round(b.top + b.height / 2), text: r.toString() };
    `)
    await drag(rect)
    const before = await run("return { top: visible('.cm-scroller')[0].scrollTop, text: getSelection().toString() }")
    before.scroll = "visible('.cm-scroller')[0].scrollTop"
    before.element = "visible('.cm-scroller')[0]"
    assert.equal(before.text, rect.text, 'Native drag selects the complete intended Markdown passage')
    await openInline(sessionId, before)
    return before
  }
  const quoteHtml = async sessionId => {
    await run("document.querySelector('.html-frame').contentDocument.getElementById('paragraph-80').scrollIntoView({ block: 'center' })")
    await run('await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    const rect = await run(`
      const f = document.querySelector('.html-frame'), d = f.contentDocument, r = d.createRange();
      const node = d.getElementById('paragraph-80').firstChild;
      r.setStart(node, 0); r.setEnd(node, node.textContent.indexOf('지연이자는') + '지연이자는'.length);
      if (r.getClientRects().length !== 1) throw Error('HTML selection prefix must occupy one visual line');
      const b = r.getBoundingClientRect(), outer = f.getBoundingClientRect();
      return { x: Math.ceil(outer.left + f.clientLeft + b.left + 1), endX: Math.floor(outer.left + f.clientLeft + b.right - 1), y: Math.round(outer.top + f.clientTop + b.top + b.height / 2) };
    `)
    await drag(rect)
    const before = await run("return { top: document.querySelector('.html-frame').contentWindow.scrollY, text: document.querySelector('.html-frame').contentDocument.getSelection().toString() }")
    before.scroll = "document.querySelector('.html-frame').contentWindow.scrollY"
    before.element = "document.querySelector('.html-frame')"
    assert.ok(before.top > 2000, 'HTML fixture is well below its first page')
    assert.ok(before.text.includes('지연이자는'), 'Native drag selects the HTML passage')
    await openInline(sessionId, before)
    return before
  }
  const sendQuote = async (sessionId, sourceTitle, source) => {
    const count = calls.filter(call => call.channel === 'agent:send').length
    const instruction = sourceTitle + ' 선택 부분을 검토해줘.'
    await run(`setValue(popup().querySelector('textarea'), ${JSON.stringify(instruction)})`)
    await wait("!popup().querySelector('.inline-selection-send').disabled", 'Inline instruction ready to send')
    await run("popup().querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))")
    for (let i = 0; i < 100 && calls.filter(call => call.channel === 'agent:send').length === count; i++) await pause()
    const call = calls.filter(call => call.channel === 'agent:send')[count]?.args[0]
    assert.equal(call?.sessionId, sessionId, 'Question sends to the expected panel')
    assert.equal(call?.input?.text, instruction, 'Inline instruction sends exact input text')
    assert.equal(call?.input?.attachments?.[0]?.source?.path, '/synthetic/' + sourceTitle)
    assert.equal(call?.input?.attachments?.[0]?.source?.title, sourceTitle)
    assert.equal(call?.input?.attachments?.[0]?.source?.text, source.text, 'Inline instruction sends the original selected passage')
    await wait('!popup()', 'Successful inline send closes the popup')
    await run('await new Promise(resolve => setTimeout(resolve, 300))')
    const after = await run(`return ${source.scroll}`)
    assert.ok(Math.abs(after - source.top) <= 0.5, `Sending inline instruction keeps source at ${source.top}; got ${after}`)
    assert.equal(await run(`return document.querySelector('[data-term-id="${sessionId}"] .agent-composer textarea').value`), '보존할 작성 중 초안', 'Inline instruction preserves normal composer draft')
    w.webContents.send('agent:event', { type: 'status', sessionId, status: 'idle' })
  }
  try {
    await w.loadFile(path.join(root, 'out/renderer/index.html'))
    await wait("!!document.querySelector('.case-sidebar-trigger')", 'App ready')
    await run(`
      window.visible = selector => [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      window.memory = () => visible('.agent-document-link input[type=checkbox]')[0];
      window.popup = () => document.querySelector('.inline-selection-command');
      window.setValue = (el, value) => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })) };
    `)
    await sendAgent('memory-agent-a', '문서 A 대화')
    await sendDoc('memory-doc-a', '문서 A.md')
    await wait('!!memory()', 'Document memory checkbox')
    assert.equal(await run('return memory().checked'), false, 'Document links are opt in')
    assert.ok(await run("return (memory().getAttribute('aria-label') || memory().labels?.[0]?.textContent || '').includes('에이전트 패널 기억하기')"), 'Checkbox has its accessible Korean label')
    assert.ok(await run("return visible('.agent-document-link')[0].textContent.includes('문서 A.md')"), 'Checkbox identifies its document')
    await run('memory().click()')
    await wait('memory()?.checked', 'A remembers panel 1')
    checks.push('A document can remember panel 1 through the labeled checkbox')
    await sendDoc('memory-doc-b', '문서 B.md')
    await sendAgent('memory-agent-b', '문서 B 대화')
    assert.equal(await run('return memory().checked'), false, 'B starts without an association')
    await run('memory().click()')
    await wait('memory()?.checked', 'B remembers panel 2')
    await clickTab('문서 A 대화')
    await wait("visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 A.md') && memory()?.checked", 'Panel 1 restores document A')
    await clickTab('문서 B 대화')
    await wait("visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 B.md') && memory()?.checked", 'Panel 2 restores document B')
    checks.push('Selecting either remembered panel restores its document')
    await clickTab('문서 A.md')
    await wait(activeAgent('문서 A 대화'), 'Returning to A restores panel 1')
    assert.equal(await run('return memory().checked'), true)
    checks.push('Returning from B to A restores its remembered panel 1')
    await sendAgent('memory-agent-unlinked', '연결 없는 대화')
    await wait(activeAgent('연결 없는 대화'), 'An unlinked panel can be selected without changing the source document')
    // Tab activation schedules composer focus after rendering; let it finish before native selection.
    await wait("document.activeElement === document.querySelector('[data-term-id=\"memory-agent-unlinked\"] .agent-composer textarea')", 'Selected agent composer focus')
    await run('await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    const markdownScroll = await quoteMarkdown('memory-agent-a')
    await screenshot('markdown-quote-memory')
    await sendQuote('memory-agent-a', '문서 A.md', markdownScroll)
    checks.push('Native Markdown inline instruction keeps source scroll on open/send and focuses its input')
    checks.push('A inline instruction prioritizes remembered panel 1 even while an unlinked panel is active')
    await clickNative("visible('.work-left .tab-quote')[0]")
    await wait(`${activeAgent('문서 A 대화')} && visible('.agent-attachments.pending .agent-attachment-chip')[0]?.title.includes('/synthetic/문서 A.md')`, 'Cite into the remembered panel')
    await run("visible('.agent-attachment-remove-button')[0].click()")
    checks.push('Whole-document citations also prefer the remembered panel')
    await run("visible('.work-right .tab').find(el => el.querySelector('.tab-title')?.textContent === '연결 없는 대화').querySelector('.tab-close').click()")
    await clickTab('문서 B.md')
    await wait(activeAgent('문서 B 대화'), 'Returning to B restores panel 2')
    assert.equal(await run('return memory().checked'), true)
    const markdownB = await quoteMarkdown('memory-agent-b')
    await sendQuote('memory-agent-b', '문서 B.md', markdownB)
    checks.push('Returning to B restores panel 2 and sends its selected passage there')
    await run('memory().click()')
    await wait('memory() && !memory().checked', 'Uncheck removes B association')
    await clickTab('문서 A.md')
    await wait(activeAgent('문서 A 대화'), 'A remains associated after B uncheck')
    await clickTab('문서 B 대화')
    assert.ok(await run("return visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 A.md')"), 'An unlinked panel leaves the document unchanged')
    await clickTab('문서 A 대화')
    await clickTab('문서 B.md')
    assert.ok(await run(`return ${activeAgent('문서 A 대화')}`), 'Unlinked B leaves the current panel unchanged')
    assert.equal(await run('return memory().checked'), false)
    checks.push('Unchecking B removes only B association and stops automatic panel switching')
    await clickNative("visible('.agent-composer textarea')[0]")
    await wait("visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 A.md') && memory()?.checked", 'Clicking the active panel restores its linked document')
    checks.push('Clicking inside a panel also restores its document; unlinked panels leave documents unchanged')
    await sendDoc('memory-doc-c', '문서 C.md')
    await clickNative('memory()')
    await wait("memory()?.checked && visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 C.md')", 'Checkbox links C without navigating back to A')
    await clickTab('문서 A 대화')
    assert.ok(await run("return visible('.work-left .tab.active .tab-title').some(el => el.textContent === '문서 C.md')"), 'A shared panel keeps the current linked document')
    await clickNative('memory()')
    await wait('memory() && !memory().checked', 'Native checkbox unlinks C without navigating')
    await run("visible('.work-left .tab').find(el => el.querySelector('.tab-title')?.textContent === '문서 C.md').querySelector('.tab-close').click()")
    checks.push('Multiple documents can share a panel without checkbox clicks switching the document')
    await clickTab('문서 A.md')
    await run("visible('.work-right .tab').find(el => el.querySelector('.tab-title')?.textContent === '문서 A 대화').querySelector('.tab-close').click()")
    await wait("!visible('.work-right .tab-title').some(el => el.textContent === '문서 A 대화')", 'Remembered panel closes')
    // Closing activates and focuses the surviving panel across animation frames, after the tab is gone.
    await wait("document.activeElement === document.querySelector('[data-term-id=\"memory-agent-b\"] .agent-composer textarea')", 'Surviving panel focus after closing')
    await run('await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await clickTab('문서 B.md')
    await clickTab('문서 A.md')
    await wait(activeAgent('문서 B 대화'), 'Closed panel cannot be restored')
    assert.equal(await run('return memory().checked'), false, 'Closing a panel removes its remembered association')
    const markdownFallback = await quoteMarkdown('memory-agent-b')
    await sendQuote('memory-agent-b', '문서 A.md', markdownFallback)
    checks.push('Closing remembered panel 1 clears the link and routes the next question to live panel 2')
    await sendDoc('memory-doc-html', 'HTML 계약서.html', 'file')
    const htmlBefore = await quoteHtml('memory-agent-b')
    await screenshot('html-quote-memory')
    await sendQuote('memory-agent-b', 'HTML 계약서.html', htmlBefore)
    checks.push('Native HTML inline instruction keeps source scroll on open/send and sends its original source')
    await run('memory().click()')
    await wait('memory()?.checked', 'HTML document remembers panel 2')
    await run("visible('[title=\"문서를 오른쪽으로 이동\"]')[0].click()")
    await wait("visible('.work-right .tab.active .tab-title').some(el => el.textContent === 'HTML 계약서.html')", 'HTML document moves beside its remembered panel')
    await clickTab('문서 A.md')
    await clickTab('문서 B 대화')
    await wait(activeAgent('문서 B 대화'), 'Same-pane agent is accessible')
    await wait("memory()?.checked && visible('.agent-document-link')[0].textContent.includes('HTML 계약서.html')", 'Same-pane panel selects its linked document context without hiding itself')
    await clickTab('HTML 계약서.html')
    await wait("visible('.work-right .tab.active .tab-title').some(el => el.textContent === 'HTML 계약서.html') && visible('.html-frame').length === 1", 'Returning to same-pane document keeps it visible')
    await run('await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    assert.ok(await run("return visible('.work-right .tab.active .tab-title').some(el => el.textContent === 'HTML 계약서.html')"), 'Remembering an agent in the same pane does not replace the selected document')
    checks.push('A document and remembered panel can share a pane without hiding the document on return')
    await sendAgent('memory-agent-opposite', '반대쪽 대화', 'left')
    await clickTab('HTML 계약서.html')
    const samePaneFallback = await quoteHtml('memory-agent-opposite')
    assert.ok(await run("return ![...popup().querySelector('select').options].some(option => option.value === 'memory-agent-b')"), 'Same-pane remembered panel is excluded from inline targets')
    await sendQuote('memory-agent-opposite', 'HTML 계약서.html', samePaneFallback)
    checks.push('Inline instruction falls back to the opposite-pane panel when the remembered panel shares its source pane')
    await sendAgent('memory-agent-image-a', '이미지 A 대화')
    await sendDoc('memory-doc-image', '이미지 A.png', 'image')
    await run('memory().click()')
    await wait('memory()?.checked', 'Image A remembers its panel')
    const imageTabId = await run("return visible('.image-doc')[0].closest('[data-doc-id]').dataset.docId")
    const navigateImage = async (title, direction) => {
      await run(`const el = visible('.image-wrap')[0]; el.scrollTop = ${direction} > 0 ? el.scrollHeight : 0; el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: ${direction} * 100 }))`)
      await wait(`visible('.work-left .tab.active .tab-title').some(el => el.textContent === ${JSON.stringify(title)}) && visible('.image-wrap img').some(el => el.complete && el.naturalWidth > 0)`, 'Navigate to ' + title)
      assert.equal(await run("return visible('.image-doc')[0].closest('[data-doc-id]').dataset.docId"), imageTabId, 'Previous/next navigation reuses the same document tab')
    }
    await navigateImage('이미지 B.png', 1)
    assert.equal(await run('return memory().checked'), false, 'The next image does not inherit the previous image association')
    await sendAgent('memory-agent-image-b', '이미지 B 대화')
    await run('memory().click()')
    await wait('memory()?.checked', 'Image B remembers a different panel')
    await navigateImage('이미지 A.png', -1)
    await wait(activeAgent('이미지 A 대화'), 'Previous image restores its own panel')
    assert.equal(await run('return memory().checked'), true)
    await navigateImage('이미지 B.png', 1)
    await wait(activeAgent('이미지 B 대화'), 'Next image restores its own panel')
    assert.equal(await run('return memory().checked'), true)
    checks.push('Previous/next images sharing one document tab keep independent panel associations by file')
    const sendCount = calls.filter(call => call.channel === 'agent:send').length
    const files = ['이미지 B.png', '신청서.hwp', '신청서.hwpx', '준비서면.docx', '계약서.html', '목록.csv', '메모.txt', '자료.dat', '요약.md']
    for (const [i, title] of files.entries()) {
      const file = '/synthetic/' + title
      if (i) w.webContents.send('tabs:receive', { kind: 'doc', path: file, title, side: 'left' })
      await wait(`visible('.work-left .tab.active .tab-title')[0]?.textContent === ${JSON.stringify(title)}`, title)
      await clickNative("visible('.work-left .tab-quote')[0]")
      await wait(`visible('.agent-attachments.pending .agent-attachment-chip').some(el => el.title.includes(${JSON.stringify(file)}))`, 'Cite ' + title)
      assert.equal(await run("return visible('.agent-composer textarea')[0].value"), '보존할 작성 중 초안')
    }
    assert.equal(calls.filter(call => call.channel === 'agent:send').length, sendCount)
    await screenshot('whole-document-quotes')
    await run("visible('.agent-composer textarea')[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))")
    for (let i = 0; i < 100 && calls.filter(call => call.channel === 'agent:send').length === sendCount; i++) await pause()
    const sent = calls.filter(call => call.channel === 'agent:send')[sendCount]?.args[0]
    assert.equal(sent?.sessionId, 'memory-agent-image-b')
    assert.deepEqual(sent.input.attachments.map(a => [a.kind, a.path, a.source?.path]), files.map(name => ['file', '/synthetic/' + name, '/synthetic/' + name]))
    checks.push('Image, HWP/HWPX, DOCX, HTML, CSV, text, generic file and Markdown citations preserve the draft until explicit send')
    await sendAgent('memory-agent-editor', '편집본 대화')
    await run("visible('.work-left .tab-quote')[0].click()")
    await wait("visible('.agent-attachments.pending .agent-attachment-chip')[0]?.title.includes('/synthetic/요약.md')", 'File staged before editing')
    await run("visible('.cm-content')[0].focus()")
    await w.webContents.insertText('추가한 최신 문구')
    await wait("visible('.work-left .tab.active.dirty').length === 1", 'Live edit after citation')
    failDraftWrite = true
    await run("visible('.agent-composer textarea')[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))")
    await wait("visible('.agent-error').some(el => el.textContent.includes('최신 작업본을 만들지 못해'))", 'Draft write failure blocks send')
    assert.equal(calls.filter(call => call.channel === 'agent:send').length, sendCount + 1)
    assert.equal(await run("return visible('.agent-composer textarea')[0].value"), '보존할 작성 중 초안')
    assert.equal(await run("return visible('.agent-attachments.pending .agent-attachment-chip')[0].title.includes('/synthetic/요약.md')"), true)
    checks.push('Failed draft creation keeps the question and citation without sending the saved original')
    failDraftWrite = false
    await run("visible('.agent-composer textarea')[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))")
    for (let i = 0; i < 100 && calls.filter(call => call.channel === 'agent:send').length === sendCount + 1; i++) await pause()
    const latest = calls.filter(call => call.channel === 'agent:send')[sendCount + 1]?.args[0].input.attachments[0]
    assert.equal(latest?.source.path, '/synthetic/요약.md')
    assert.equal(latest?.path, '/synthetic/요약.claude-draft.md')
    assert.ok(calls.some(call => call.channel === 'fs:createFile' && call.args[0].content.includes('추가한 최신 문구')))
    checks.push('Edits made after citation reach the working copy at send time')
    assert.deepEqual(consoleErrors, [], 'Unexpected renderer errors')
    const result = { checks, viewport: await run('return { width: innerWidth, height: innerHeight }'), markdownScroll: markdownScroll.top, htmlScroll: htmlBefore.top, consoleErrors, screenshots: ['markdown-quote-memory.png', 'html-quote-memory.png', 'whole-document-quotes.png'].map(name => path.join(output, name)) }
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2))
    console.log('DOCUMENT_AGENT_MEMORY_RESULT ' + JSON.stringify(result))
    app.exit(0)
  } catch (error) {
    await screenshot('failure').catch(() => {})
    fs.writeFileSync(path.join(output, 'failure.json'), JSON.stringify({ error: String(error), checks, consoleErrors, state: await run("return { selection: getSelection().toString(), active: document.activeElement?.outerHTML?.slice(0, 1000), scroll: window.visible?.('.cm-scroller')[0]?.scrollTop, actions: window.visible?.('.sel-actions').map(el => el.outerHTML) }").catch(() => null) }, null, 2))
    console.error(error)
    console.error(JSON.stringify({ checks, consoleErrors, channels: [...new Set(calls.map(call => call.channel))] }))
    app.exit(1)
  }
}

await fs.writeFile(path.join(temp, 'main.cjs'), `(${electronCheck.toString()})(${JSON.stringify({ root, temp, output, channels })}).catch(error => { console.error(error); require('electron').app.exit(1) })`)
const electron = process.platform === 'darwin' ? path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : path.join(root, 'node_modules/electron/dist/electron' + (process.platform === 'win32' ? '.exe' : ''))
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(electron, [path.join(temp, 'main.cjs')], { env })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    child.on('error', reject)
    const timeout = setTimeout(() => { child.kill(); reject(Error('Document memory check timed out\n' + output)) }, 60_000)
    child.on('exit', code => { clearTimeout(timeout); resolve({ code, output }) })
  })
  if (result.code !== 0) console.error(result.output)
  assert.equal(result.code, 0, result.output)
  console.log(result.output.split('\n').filter(line => line.includes('DOCUMENT_AGENT_MEMORY_RESULT')).join('\n'))
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
