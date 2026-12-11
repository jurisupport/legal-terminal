// Run after npm run build: node --experimental-strip-types --no-warnings scripts/verify-compare-mode.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  buildCompareModePromptContext,
  compareVersionPath,
  defaultCompareProviders,
  isCompareVersionPath,
  normalizeCompareProviders,
  parseCompareVersionPath,
  shouldRedirectCompareWritePath
} from '../src/shared/compareMode.ts'

// 1. Pure compare-mode path & prompt helper checks
{
  assert.equal(compareVersionPath('/case/준비서면.md', 'claude'), '/case/준비서면_claude.md')
  assert.equal(compareVersionPath('C:\\case\\검토의견서.hwpx', 'codex'), 'C:\\case\\검토의견서_codex.hwpx')
  assert.equal(compareVersionPath('/case/README', 'antigravity'), '/case/README_antigravity')
  assert.equal(compareVersionPath('/case/.env', 'claude'), '/case/.env_claude')
  // Idempotent for own suffix
  assert.equal(compareVersionPath('/case/준비서면_claude.md', 'claude'), '/case/준비서면_claude.md')
  // Cross-provider suffix remaps to own suffix instead of stacking
  assert.equal(compareVersionPath('/case/준비서면_codex.md', 'claude'), '/case/준비서면_claude.md')

  const parsed = parseCompareVersionPath('/case/준비서면_claude.md')
  assert.deepEqual(parsed, {
    originalPath: '/case/준비서면.md',
    provider: 'claude',
    suffix: 'claude'
  })
  assert.equal(parseCompareVersionPath('/case/준비서면.md'), null)
  assert.equal(isCompareVersionPath('/case/준비서면_codex.md', 'codex'), true)
  assert.equal(isCompareVersionPath('/case/준비서면_codex.md', 'claude'), false)

  assert.equal(shouldRedirectCompareWritePath('/case/준비서면.md', 'claude'), true)
  assert.equal(shouldRedirectCompareWritePath('/case/준비서면_claude.md', 'claude'), false)
  assert.equal(shouldRedirectCompareWritePath('/tmp/scratch.md', 'claude'), false)
  assert.equal(shouldRedirectCompareWritePath('/case/.legal-terminal/meta.json', 'claude'), false)

  assert.deepEqual(defaultCompareProviders('claude', true), ['claude', 'codex'])
  assert.deepEqual(defaultCompareProviders('codex', true), ['claude', 'codex'])
  assert.deepEqual(normalizeCompareProviders(['antigravity', 'claude'], ['claude', 'codex']), ['claude'])

  const promptContext = buildCompareModePromptContext({
    groupId: 'cmp-1',
    provider: 'claude',
    peers: ['claude', 'codex', 'antigravity'],
    versionSuffix: 'claude'
  })
  assert.match(promptContext, /<legal-terminal-compare-mode>/)
  assert.match(promptContext, /Claude/)
  assert.match(promptContext, /Codex, Antigravity/)
  assert.match(promptContext, /준비서면_claude\.md/)
}

// 2. Real Electron renderer integration test
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'lt-compare-mode-'))
const channels = [
  ...new Set(
    (await fs.readFile(path.join(root, 'src/preload/index.ts'), 'utf8'))
      .matchAll(/ipcRenderer\.invoke\('([^']+)'/g)
      .map((match) => match[1])
  )
]

async function runElectronCheck({ root, temp, channels }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const path = require('node:path')
  app.setPath('userData', path.join(temp, 'profile'))
  const errors = []
  const createdSessions = []
  const sentMessages = []
  const adoptedFiles = []
  let markRendererReady
  const rendererReady = new Promise((resolve) => {
    markRendererReady = resolve
  })
  const settings = { sshProfiles: [], notifyDone: false, agentDefaultProvider: 'claude' }

  for (const channel of channels) {
    ipcMain.handle(channel, (_event, ...args) => {
      if (channel === 'tabs:ready') {
        markRendererReady()
        return
      }
      if (channel === 'setup:status') return { items: [], ready: true }
      if (channel === 'caseManagement:get') {
        return {
          ok: true,
          state: {
            generation: 'fixture',
            revision: 0,
            ui: {
              selectedTaskByCase: {},
              focus: null,
              previousFocus: null,
              recovery: { caseId: null, seenCaseIds: [] }
            }
          }
        }
      }
      if (channel === 'settings:get' || channel === 'settings:set') return settings
      if (channel === 'app:info') return { platform: process.platform, version: 'Compare fixture', homeDirectory: '/synthetic' }
      if (channel === 'app:generalChatDirectory') return ''
      if (channel === 'fs:readText') return { kind: 'text', ext: '.md', text: '# 준비서면\n\n본문', size: 32, mtimeMs: 0 }
      if (channel === 'fs:stat') return { ok: true, isDir: !String(args[0]).endsWith('.md'), size: 32, mtimeMs: 0 }
      if (channel === 'fs:adoptCompareVersion') {
        adoptedFiles.push(args[0])
        return { ok: true, targetPath: args[0]?.targetPath }
      }
      if (channel === 'dialog:confirm') return true
      if (['fs:list', 'fs:listPdfs', 'case:history', 'case:addHistory', 'sessions:list', 'sessions:byFolder', 'sessions:workLog'].includes(channel)) return []
      if (channel === 'sessions:byCase') return {}
      if (channel === 'sessions:transcript' || channel === 'sessions:current') return null
      if (channel === 'js:hasToken') return false
      if (channel === 'js:tokenStatus' || channel === 'dictation:keyStatus') return 'missing'
      if (channel === 'js:listCases') return { ok: true, cases: [] }
      if (channel === 'js:listHearings') return { ok: true, hearings: [] }
      if (channel === 'js:hearingSummary') return { ok: true, summary: { todayCount: 0, weekCount: 0 } }
      if (channel === 'agent:models') return { ok: true, models: [] }
      if (channel === 'agent:snapshot') return { ok: true, snapshot: { events: [] } }
      if (channel === 'agent:create') {
        const opts = args[0]
        createdSessions.push(opts)
        setTimeout(() => {
          if (!w.isDestroyed()) {
            w.webContents.send('agent:event', {
              type: 'session:init',
              sessionId: opts.id,
              title: opts.title,
              cwd: opts.cwd,
              provider: opts.provider,
              source: opts.source ?? 'local'
            })
            if (opts.provider !== 'antigravity') {
              w.webContents.send('agent:event', {
                type: 'auth:status',
                sessionId: opts.id,
                state: 'authenticated'
              })
            }
          }
        }, 10)
        return { ok: true }
      }
      if (channel === 'agent:send') {
        sentMessages.push(args[0])
        return { ok: true }
      }
      if (channel.startsWith('case:get')) return undefined
      if (channel.startsWith('todo:')) return { ok: true, todos: [] }
      return { ok: true }
    })
  }

  await app.whenReady()
  session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !/^(file|data|blob):/.test(details.url) })
  )
  const w = new BrowserWindow({
    width: 1440,
    height: 960,
    show: false,
    webPreferences: {
      preload: path.join(root, 'out/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  w.webContents.on('console-message', (details) => {
    if (details.level === 'error') errors.push(details.message)
  })
  const run = (code) => w.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const pause = () => new Promise((resolve) => setTimeout(resolve, 60))
  const wait = async (condition) => {
    for (let i = 0; i < 120; i++) {
      if (await run(`return (${condition})`)) return
      await pause()
    }
    throw Error('Timed out: ' + condition)
  }

  try {
    await w.loadFile(path.join(root, 'out/renderer/index.html'))
    await rendererReady
    await wait("!!document.querySelector('.case-sidebar-trigger')")
    w.webContents.send('tabs:receive', {
      kind: 'terminal',
      tab: {
        id: 'compare-src',
        kind: 'agent',
        agentProvider: 'claude',
        title: '손해배상 사건',
        cwd: '/synthetic',
        side: 'right',
        createdAt: Date.now()
      }
    })
    await wait("!!document.querySelector('.agent-panel[data-visible=true] .agent-compare-toggle')")

    // Open compare bar -> default Claude + Codex
    await run("document.querySelector('.agent-panel[data-visible=true] .agent-compare-toggle').click()")
    await wait("!!document.querySelector('.agent-panel[data-visible=true] .agent-compare-bar')")
    const initialChecked = await run(
      "return [...document.querySelectorAll('.agent-panel[data-visible=true] .agent-compare-chip input:checked')].map(el => el.parentElement.textContent.trim())"
    )
    if (JSON.stringify(initialChecked) !== JSON.stringify(['Claude', 'Codex'])) {
      throw Error('Unexpected default compare providers: ' + JSON.stringify(initialChecked))
    }

    // Check Antigravity too -> 3 providers
    await run(`
      const chips = [...document.querySelectorAll('.agent-panel[data-visible=true] .agent-compare-chip')];
      const ag = chips.find(c => c.textContent.includes('Antigravity'));
      if (!ag) throw Error('Antigravity chip missing');
      ag.querySelector('input').click();
    `)
    await wait("document.querySelector('.agent-panel[data-visible=true] .agent-send-btn').textContent.includes('동시 전송 (3)')")

    // Enter prompt and click simultaneous send
    await run(`
      const textarea = document.querySelector('.agent-panel[data-visible=true] .agent-composer textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, '준비서면 핵심 쟁점을 정리해 주세요');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    `)
    await wait("!document.querySelector('.agent-panel[data-visible=true] .agent-send-btn').disabled")
    await run("document.querySelector('.agent-panel[data-visible=true] .agent-send-btn').click()")

    // Wait for all 3 agent:send calls
    for (let i = 0; i < 120; i++) {
      if (sentMessages.length >= 3) break
      await pause()
    }
    if (sentMessages.length !== 3) {
      throw Error('Expected 3 simultaneous sends, got ' + sentMessages.length)
    }
    const providersSent = sentMessages.map((m) => m.input.compareMode?.provider).sort()
    if (JSON.stringify(providersSent) !== JSON.stringify(['antigravity', 'claude', 'codex'])) {
      throw Error('Expected compareMode for all 3 providers, got ' + JSON.stringify(providersSent))
    }
    const groupIds = [...new Set(sentMessages.map((m) => m.input.compareMode?.groupId))]
    if (groupIds.length !== 1 || !groupIds[0]) {
      throw Error('Expected shared compareGroupId across all 3 sends: ' + JSON.stringify(groupIds))
    }

    // Default should remain tab view (1 visible column) and offer "나란히 비교"
    const visibleBeforeSplit = await run("return document.querySelectorAll('.work-right .agent-panel[data-visible=true]').length")
    if (visibleBeforeSplit !== 1) throw Error('Expected tab view initially, visible=' + visibleBeforeSplit)
    await wait("!![...document.querySelectorAll('.work-right button')].find(b => b.textContent.includes('나란히 비교'))")

    // Toggle Side-by-Side Split View
    await run("[...document.querySelectorAll('.work-right button')].find(b => b.textContent.includes('나란히 비교')).click()")
    await wait("!!document.querySelector('.work-right .work-content.compare-split')")
    const visibleInSplit = await run("return document.querySelectorAll('.work-right .term-pane.compare-column').length")
    if (visibleInSplit !== 3) throw Error('Expected 3 compare columns in split view, got ' + visibleInSplit)

    // Broadcast a follow-up from the shared toolbar
    await run(`
      const input = document.querySelector('.compare-split-broadcast-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '관련 대법원 판례도 추가해 주세요');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    `)
    await wait("!document.querySelector('.compare-split-broadcast-btn').disabled")
    await run("document.querySelector('.compare-split-broadcast-btn').click()")
    for (let i = 0; i < 120; i++) {
      if (sentMessages.length >= 6) break
      await pause()
    }
    if (sentMessages.length !== 6) {
      throw Error('Expected 6 total sends after broadcast follow-up, got ' + sentMessages.length)
    }

    // Emit a compare-version diff on the Claude session and test "원본에 채택"
    w.webContents.send('agent:event', {
      type: 'diff:applied',
      sessionId: 'compare-src',
      proposalId: 'prop-diff-1',
      toolUseId: 'tool-diff-1',
      filePath: '/synthetic/준비서면_claude.md',
      oldString: '원문',
      newString: '수정본'
    })
    await wait("!!document.querySelector('[data-term-id=\"compare-src\"] .agent-tool-flag.compare')")
    await run("document.querySelector('[data-term-id=\"compare-src\"] .agent-tool-line').click()")
    await wait("!!document.querySelector('[data-term-id=\"compare-src\"] .agent-compare-adopt-btn')")
    await run("document.querySelector('[data-term-id=\"compare-src\"] .agent-compare-adopt-btn').click()")
    for (let i = 0; i < 80; i++) {
      if (adoptedFiles.length >= 1) break
      await pause()
    }
    if (adoptedFiles.length !== 1) throw Error('Expected fs:adoptCompareVersion call, got ' + adoptedFiles.length)
    if (adoptedFiles[0].versionPath !== '/synthetic/준비서면_claude.md' || adoptedFiles[0].targetPath !== '/synthetic/준비서면.md') {
      throw Error('Unexpected adopt payload: ' + JSON.stringify(adoptedFiles[0]))
    }

    // Switch back to tab view
    await run("document.querySelector('.compare-split-close-btn').click()")
    await wait("!document.querySelector('.work-right .work-content.compare-split')")

    console.log(JSON.stringify({ ok: true, createdCount: createdSessions.length, sentCount: sentMessages.length, adopted: adoptedFiles[0], errors }))
    if (errors.length > 0) throw Error('Console errors: ' + errors.join(' | '))
  } finally {
    w.destroy()
    app.quit()
  }
}

try {
  const runner = path.join(temp, 'run.cjs')
  await fs.writeFile(
    runner,
    `const config = ${JSON.stringify({ root, temp, channels })};\n(${runElectronCheck})(config).catch(err => { console.error(err); process.exit(1) })\n`
  )
  const electron = createRequire(import.meta.url)('electron')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, [runner], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { err += chunk })
  const code = await new Promise((resolve) => child.on('close', resolve))
  if (code !== 0) {
    console.error(out, err)
    assert.equal(code, 0, 'Compare mode UI verification failed')
  }
  console.log('verify-compare-mode: OK', out.trim())
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
