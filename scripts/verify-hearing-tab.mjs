import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

if (process.platform !== 'darwin') {
  console.log('remote hearing tab check skipped: macOS only')
  process.exit(0)
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const userData = path.join(os.tmpdir(), 'legal-terminal-hearing-tab-check')
const profile = {
  id: 'hearing-tab-check',
  label: '원격 회귀',
  host: 'example.invalid',
  user: 'tester'
}
const recent = {
  drafts: `ssh://${profile.id}/Users/tester/cases/sample`,
  name: '원격 회귀',
  ts: Date.now()
}
const dashboardCase = {
  id: 'hearing-shell-check',
  caseNumber: '2026가단12345',
  caseName: '손해배상',
  court: '서울중앙지방법원',
  division: '민사1단독',
  caseType: 'civil',
  status: 'active',
  parties: [
    { role: 'client', position: '원고', party: { name: '홍길동', type: 'person' } },
    { role: 'opponent', position: '피고', party: { name: '김철수', type: 'person' } }
  ],
  hearings: [
    {
      type: 'hearing',
      dateTime: '2026-07-16T14:00:00+09:00',
      location: '301호',
      note: '변론기일'
    }
  ]
}
const dashboardDrafts = path.join(os.tmpdir(), 'legal-terminal-hearing-shell-case')

await fs.rm(userData, { recursive: true, force: true })
await fs.mkdir(userData, { recursive: true })
const launcher = path.join(userData, 'main.cjs')
await fs.writeFile(launcher, `
  require('node:os').homedir = () => ${JSON.stringify(path.join(userData, 'home'))}
  require('electron').app.setPath('userData', ${JSON.stringify(userData)})
  require(${JSON.stringify(path.join(repo, 'out/main/index.js'))})
`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = await _electron.launch({
  executablePath: path.join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
  args: [`--user-data-dir=${userData}`, launcher],
  env
})

try {
  const page = await app.firstWindow()
  await page.addInitScript(() => {
    globalThis.__recorders = []
    globalThis.__stoppedTracks = 0
    class FakeAudioWorkletNode {
      stopped = false
      offset = 0
      port = {
        onmessage: null,
        postMessage: (message) => {
          if (message !== 'stop' || this.stopped) return
          this.stopped = true
          queueMicrotask(() => {
            this.emit(true)
            this.port.onmessage?.({ data: { stopped: true } })
          })
        },
        close() {}
      }
      constructor(_context, _name, options) {
        this.frames = options.processorOptions.segmentFrames
        globalThis.__recorders.push(this)
      }
      emit(final = false) {
        this.port.onmessage?.({ data: {
          audio: new TextEncoder().encode('fake-audio'), startSeconds: this.offset, final
        } })
        this.offset += this.frames / 16000
      }
      connect() {}
      disconnect() {}
    }
    class FakeAudioContext {
      state = 'running'
      sampleRate = 16000
      destination = {}
      audioWorklet = { addModule: async () => {} }
      createAnalyser() {
        return {
          fftSize: 256,
          getByteTimeDomainData(values) {
            values.fill(128)
            values[0] = 140
          }
        }
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} }
      }
      close() {
        this.state = 'closed'
        return Promise.resolve()
      }
    }
    Object.defineProperty(globalThis, 'AudioWorkletNode', { value: FakeAudioWorkletNode })
    Object.defineProperty(globalThis, 'AudioContext', { value: FakeAudioContext })
    Object.defineProperty(globalThis, 'OfflineAudioContext', { value: class {
      async decodeAudioData() {
        if (globalThis.__failSpeakerDecode) throw new Error('sample decode failure')
        const samples = new Float32Array(16_000 * 20).fill(0.2)
        return { sampleRate: 16_000, numberOfChannels: 1, length: samples.length, getChannelData: () => samples }
      }
    } })
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: async () => {
          const track = { readyState: globalThis.__endNextTrack ? 'ended' : 'live',
            stop() { globalThis.__stoppedTracks += 1 }, addEventListener() {} }
          globalThis.__endNextTrack = false
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        }
      }
    })
  })
  await app.evaluate(({ ipcMain }, { profile, recent, dashboardCase, dashboardDrafts }) => {
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
    replace('settings:get', () => ({ sshProfiles: [profile] }))
    replace('case:history', () => [recent])
    replace('case:addHistory', () => [recent])
    replace('sessions:list', () => [])
    replace('sessions:byCase', () => ({}))
    replace('sessions:byFolder', () => [])
    replace('workspace:autoList', () => ({ ok: true, snapshots: [] }))
    replace('workspace:autoLoad', () => ({ ok: true }))
    replace('workspace:autoSave', () => ({ ok: true }))
    replace('js:tokenStatus', () => 'ok')
    replace('dictation:keyStatus', () => 'ok')
    replace('dictation:setKey', () => undefined)
    globalThis.__hearingTranscriptions = []
    replace('dictation:transcribe', (_event, payload) => new Promise((resolve, reject) => {
      globalThis.__hearingTranscriptions.push({ payload, resolve, reject })
    }))
    replace('js:listCases', () => ({ ok: true, cases: [dashboardCase] }))
    replace('js:getCase', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      return { ok: true, case: { ...dashboardCase, memo: '웹에서 늦게 도착한 상세 정보' } }
    })
    replace('case:getJsPairing', () => ({ drafts: dashboardDrafts }))
    replace('case:setJsPairing', () => undefined)
    replace('fs:list', (_event, dir) => [...new Set(
      (globalThis.__hearingWrites ?? []).map((write) => write.path)
    )].filter((filePath) => filePath.startsWith(`${dir}/`)).map((filePath) => ({
      path: filePath, name: filePath.split('/').at(-1), isDir: false, mtimeMs: Date.now()
    })))
    replace('fs:stat', async (_event, targetPath) => {
      if (String(targetPath).startsWith('ssh://')) {
        await new Promise((resolve) => setTimeout(resolve, 3_000))
      }
      if (targetPath === `${dashboardDrafts}/.hearings`) return { ok: true, isDir: true }
      if (String(targetPath).startsWith(dashboardDrafts) && String(targetPath).endsWith('.hearing.json')) {
        return { ok: true, isDir: false, size: 512, mtimeMs: Date.now() }
      }
      return { ok: false, error: 'missing' }
    })
    replace('fs:readText', (_event, targetPath) => {
      const text = globalThis.__hearingWrites?.findLast((write) => write.path === targetPath)?.content ?? JSON.stringify({
        version: 1,
        id: 'saved-hearing',
        case: { caseNumber: dashboardCase.caseNumber, caseName: dashboardCase.caseName },
        speakers: [
          { id: 'court', label: '재판부', role: 'court' },
          { id: 'plaintiff', label: '원고', role: 'plaintiff' },
          { id: 'defendant', label: '피고', role: 'defendant' }
        ],
        activeSpeakerId: 'court',
        requests: [],
        entries: [
          {
            id: 'saved-entry',
            speakerId: 'court',
            text: '기존 기록',
            createdAt: '2026-07-16T04:00:00.000Z'
          }
        ],
        result: { nextActions: [] },
        createdAt: '2026-07-16T04:00:00.000Z',
        updatedAt: '2026-07-16T04:01:00.000Z'
      })
      return { ext: String(targetPath).endsWith('.md') ? '.md' : '.json', kind: 'text', text, size: text.length }
    })
    replace('fs:mkdir', (_event, payload) => ({
      ok: true,
      path: `${payload.dir}/${payload.name}`
    }))
    globalThis.__hearingWrites = []
    replace('fs:writeText', async (_event, payload) => {
      if (globalThis.__holdNextHearingWrite) {
        globalThis.__holdNextHearingWrite = false
        await new Promise((resolve) => { globalThis.__releaseHearingWrite = resolve })
      }
      globalThis.__hearingWrites.push(payload)
      return { ok: true }
    })
  }, { profile, recent, dashboardCase, dashboardDrafts })
  await page.reload()

  await page.locator('.activity-item[title*="새 사건 추가"]').click()
  await page.locator('.new-case-row', { hasText: '사건 목록' }).click()
  const card = page.locator('.case-card', { hasText: dashboardCase.caseNumber })
  await card.waitFor({ state: 'visible' })
  await card.click({ button: 'right' })
  const shellStart = Date.now()
  await page.locator('.ctx-item', { hasText: '기일 기록 시작' }).click()

  const shellPanel = page.locator('.hearing-panel')
  await shellPanel.waitFor({ state: 'visible', timeout: 2_000 })
  assert.ok(Date.now() - shellStart < 2_500, '기일 기록 꾸러미는 웹 상세 조회 전에 열려야 한다')

  await shellPanel.locator('.hearing-template-btn', { hasText: '형사' }).click()
  assert.match(
    await shellPanel.locator('select[title="화자 선택"]').textContent(),
    /검사/,
    '형사 템플릿을 선택하면 형사 화자가 표시되어야 한다'
  )
  await page.locator('.activity-item[title="설정"]').click()
  await page.getByText('연동 · 음성', { exact: true }).first().click()
  const speechProvider = page.getByRole('combobox', { name: '음성인식 서비스' })
  assert.equal(await speechProvider.inputValue(), 'gemini')
  await page.locator('.setting-label', { hasText: 'Gemini API 키' }).waitFor()
  assert.match(await page.locator('.setting-row', { has: page.locator('.setting-label', { hasText: 'Gemini API 키' }) }).textContent(),
    /키 저장됨.*API 연결·잔액 미확인/, '키 복호화 성공을 API 연결 성공으로 표시하면 안 된다')
  await page
    .locator('[data-work-side="left"] button[title="문서를 오른쪽으로 이동"]')
    .click()
  await page.locator('[data-work-side="right"] .tab', { hasText: '기일기록' }).click()
  assert.match(
    await shellPanel.locator('select[title="화자 선택"]').textContent(),
    /검사/,
    '입력 전에 고른 템플릿은 다른 탭을 다녀와도 유지되어야 한다'
  )
  console.log('empty hearing template selection survives tab changes')

  const urgentMemo = '재판부가 석명을 요구함'
  await shellPanel.locator('.hearing-composer textarea').fill(urgentMemo)
  await shellPanel.locator('.hearing-composer .hearing-primary-btn', { hasText: '입력' }).click()
  const entryTexts = shellPanel.locator('textarea[aria-label="진행 메모 수정"]')
  await entryTexts.last().waitFor()
  assert.equal(await entryTexts.last().inputValue(), urgentMemo)
  await page.waitForTimeout(4_500)
  assert.equal(await entryTexts.last().inputValue(), urgentMemo)
  const savedEntryText = entryTexts.first()
  await savedEntryText.waitFor()
  assert.equal(await savedEntryText.inputValue(), '기존 기록')
  const writes = await app.evaluate(() => globalThis.__hearingWrites ?? [])
  assert.ok(
    writes.some((write) => String(write.content).includes(urgentMemo)),
    '웹 조회 중 입력한 메모는 기존 기록과 합쳐져 저장되어야 한다'
  )
  console.log('hearing shell opens before web detail and preserves urgent input')

  const savedEntry = savedEntryText.locator('..')
  await savedEntry.locator('select[aria-label="발화자 수정"]').selectOption('plaintiff')
  await page.waitForTimeout(1_100)
  await savedEntry.waitFor({ state: 'visible' })
  assert.ok(await savedEntry.evaluate((message) => message.classList.contains('speaker-plaintiff')))
  const speakerWrites = await app.evaluate(() => globalThis.__hearingWrites ?? [])
  const savedSpeaker = speakerWrites
    .map((write) => JSON.parse(write.content))
    .flatMap((record) => record.entries)
    .findLast((entry) => entry.id === 'saved-entry')?.speakerId
  assert.equal(savedSpeaker, 'plaintiff', '수정한 발화자는 기일기록에 저장되어야 한다')
  console.log('saved hearing entry speaker can be changed')

  const revisedSavedMemo = '수정한 기존 기록'
  await savedEntryText.fill(revisedSavedMemo)
  await page.waitForTimeout(1_100)
  const textWrites = await app.evaluate(() => globalThis.__hearingWrites ?? [])
  const savedText = textWrites
    .map((write) => JSON.parse(write.content))
    .flatMap((record) => record.entries)
    .findLast((entry) => entry.id === 'saved-entry')?.text
  assert.equal(savedText, revisedSavedMemo, '수정한 진행 메모 본문은 기일기록에 저장되어야 한다')
  console.log('saved hearing entry text can be changed')

  const composer = shellPanel.locator('.hearing-composer textarea')
  const submit = shellPanel.locator('.hearing-composer .hearing-primary-btn', { hasText: '입력' })
  const dictationButton = shellPanel.locator('.hearing-dictation-btn')
  const speakerPicker = shellPanel.locator('select[title="화자 선택"]')
  const messages = shellPanel.locator('.hearing-message')
  const entryCountBeforeDictation = await messages.count()
  const resolveDictation = (index, result) => app.evaluate(async (_electron, { index, result }) => {
    const deadline = Date.now() + 5_000
    while (!globalThis.__hearingTranscriptions[index] && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const request = globalThis.__hearingTranscriptions[index]
    if (!request) throw new Error(`Dictation request ${index} did not arrive`)
    if (result.rejection) request.reject(new Error(result.rejection))
    else request.resolve(result)
    return request.payload.context
  }, { index, result })

  await speakerPicker.selectOption('court')
  await composer.fill('앞 뒤')
  await composer.evaluate((input) => input.setSelectionRange(2, 2))
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  assert.equal(await dictationButton.textContent(), '... 00:00')
  const recordingColor = await dictationButton.evaluate((button) => getComputedStyle(button).color)
  const [red, green, blue] = recordingColor.match(/\d+/g).map(Number)
  assert.ok(green > red && green > blue, `녹음 중 표시는 녹색이어야 한다: ${recordingColor}`)
  await dictationButton.click()
  const firstDictation = messages.nth(entryCountBeforeDictation)
  const firstStatus = firstDictation.locator('.hearing-dictation-status[role="status"]')
  await firstStatus.waitFor()
  assert.equal(await firstStatus.textContent(), '전사 중...')
  assert.equal(await firstDictation.locator('textarea').inputValue(), '앞 뒤')
  assert.equal(await composer.inputValue(), '', '녹음 정지 직후 기존 초안은 대화목록으로 옮겨져야 한다')
  assert.ok(await composer.isEnabled(), '전사 중에도 새 메모를 입력할 수 있어야 한다')
  assert.ok(await submit.isEnabled(), '전사 중에도 새 메모를 제출할 수 있어야 한다')
  assert.ok(await dictationButton.isEnabled(), '전사 중에도 다음 녹음을 시작할 수 있어야 한다')
  assert.ok(await firstDictation.locator('textarea').isDisabled(), '전사 중인 원본 초안은 수정할 수 없어야 한다')
  await composer.press('ArrowUp')
  assert.equal(await messages.count(), entryCountBeforeDictation + 1, '위쪽 방향키가 전사 대기 행을 제거하면 안 된다')
  assert.equal(await firstDictation.locator('textarea').inputValue(), '앞 뒤')
  assert.equal(await composer.inputValue(), '')

  await speakerPicker.selectOption('prosecutor')
  await composer.fill('전사 대기 중 직접 입력')
  await submit.click()
  assert.equal(await messages.last().locator('textarea').inputValue(), '전사 대기 중 직접 입력')
  await composer.fill('두 번째 초안')
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await page.screenshot({ path: '/tmp/legal-terminal-dictation-check.png' })
  const firstContext = await resolveDictation(0, { ok: true, text: '가운데', corrected: true })
  await page.waitForFunction(
    (index) => document.querySelectorAll('.hearing-message textarea')[index]?.value === '앞 가운데 뒤',
    entryCountBeforeDictation
  )
  assert.equal(firstContext.speaker, '재판부', '전사 요청은 정지 당시 화자를 사용해야 한다')
  assert.equal(await firstDictation.locator('select').inputValue(), 'court')
  assert.equal(await composer.inputValue(), '두 번째 초안', '완료된 전사는 새 초안을 덮어쓰면 안 된다')
  assert.equal(await dictationButton.getAttribute('aria-label'), '녹음 정지')
  assert.ok(await dictationButton.evaluate((button) => button.classList.contains('recording')),
    '이전 전사가 완료되어도 다음 녹음은 계속되어야 한다')
  console.log('hearing dictation moves progress to a row and keeps new input and recording available')

  await dictationButton.click()
  const secondDictation = messages.nth(entryCountBeforeDictation + 2)
  await secondDictation.locator('.hearing-dictation-status[role="status"]').waitFor()
  await speakerPicker.selectOption('court')
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  const thirdDictation = messages.nth(entryCountBeforeDictation + 3)
  await thirdDictation.locator('.hearing-dictation-status[role="status"]').waitFor()
  await composer.fill('새로 작성 중인 메모')
  await resolveDictation(2, { ok: true, text: '세 번째 발언', corrected: false })
  await page.waitForFunction(
    (index) => document.querySelectorAll('.hearing-message textarea')[index]?.value === '세 번째 발언',
    entryCountBeforeDictation + 3
  )
  assert.equal(await secondDictation.locator('.hearing-dictation-status').textContent(), '전사 중...')
  await resolveDictation(1, { ok: true, text: '두 번째 발언', corrected: false })
  await page.waitForFunction(
    (index) => document.querySelectorAll('.hearing-message textarea')[index]?.value === '두 번째 초안 두 번째 발언',
    entryCountBeforeDictation + 2
  )
  assert.equal(await secondDictation.locator('select').inputValue(), 'prosecutor')
  assert.equal(await thirdDictation.locator('select').inputValue(), 'court')
  assert.deepEqual(
    await messages.locator('textarea').evaluateAll((inputs) => inputs.map((input) => input.value)),
    [revisedSavedMemo, urgentMemo, '앞 가운데 뒤', '전사 대기 중 직접 입력', '두 번째 초안 두 번째 발언', '세 번째 발언'],
    '전사가 역순으로 완료되어도 발언 순서는 녹음 정지 순서를 유지해야 한다'
  )
  assert.equal(await composer.inputValue(), '새로 작성 중인 메모')
  await page.waitForTimeout(1_100)
  const dictationWrites = await app.evaluate(() => globalThis.__hearingWrites ?? [])
  const savedDictations = JSON.parse(dictationWrites.at(-1).content).entries
  assert.deepEqual(savedDictations.slice(entryCountBeforeDictation).map((entry) => entry.text), [
    '앞 가운데 뒤', '전사 대기 중 직접 입력', '두 번째 초안 두 번째 발언', '세 번째 발언'
  ], '완료된 전사 결과와 발언 순서는 자동 저장되어야 한다')
  assert.ok(savedDictations.every((entry) => !entry.dictation), '완료된 전사는 대기 상태로 저장되면 안 된다')
  console.log('hearing dictation resolves out of order without changing row order, speakers, or new drafts')

  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  const failedDictation = messages.last()
  await failedDictation.locator('.hearing-dictation-status[role="status"]').waitFor()
  await composer.fill('실패 후에도 새 입력')
  await resolveDictation(3, { ok: false, error: '전사 연결 실패' })
  await page.waitForFunction(() =>
    document.querySelector('.hearing-message:last-child .hearing-dictation-status')?.textContent?.includes('전사 연결 실패')
  )
  assert.equal(await failedDictation.locator('textarea').inputValue(), '새로 작성 중인 메모')
  assert.equal(await composer.inputValue(), '실패 후에도 새 입력')
  assert.ok(await composer.isEnabled())
  assert.ok(await dictationButton.isEnabled())
  assert.ok(await submit.isEnabled())
  await submit.click()
  assert.equal(await messages.last().locator('textarea').inputValue(), '실패 후에도 새 입력')
  assert.equal(await messages.locator('.hearing-dictation-status', { hasText: '전사 연결 실패' }).count(), 1)
  console.log('hearing dictation failure stays with its row and allows more input')

  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().locator('.hearing-dictation-status[role="status"]').waitFor()
  await resolveDictation(4, { rejection: 'IPC 전사 오류' })
  await page.waitForFunction(() =>
    document.querySelector('.hearing-message:last-child .hearing-dictation-status')?.textContent?.includes('IPC 전사 오류')
  )
  assert.ok(await composer.isEnabled())
  assert.ok(await dictationButton.isEnabled())
  console.log('hearing dictation handles rejected transcription requests without blocking input')

  const beforePendingDelete = await messages.locator('textarea').evaluateAll(
    (inputs) => inputs.map((input) => input.value)
  )
  await composer.fill('삭제할 녹음 초안')
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().locator('.hearing-dictation-status[role="status"]').waitFor()
  await composer.fill('삭제와 관계없는 새 초안')
  await messages.last().getByRole('button', { name: '진행 메모 삭제', exact: true }).click()
  assert.equal(await messages.count(), beforePendingDelete.length)
  await resolveDictation(5, { ok: true, text: '늦게 도착한 삭제된 발언', corrected: false })
  await page.waitForTimeout(1_100)
  assert.deepEqual(await messages.locator('textarea').evaluateAll(
    (inputs) => inputs.map((input) => input.value)
  ), beforePendingDelete, '전사 완료 후에도 삭제한 대화가 되살아나면 안 된다')
  assert.equal(await composer.inputValue(), '삭제와 관계없는 새 초안')
  const afterPendingDelete = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.deepEqual(afterPendingDelete.entries.map((entry) => entry.text), beforePendingDelete)
  console.log('deleted pending dictation stays deleted when transcription completes')

  for (let index = 1; index <= 16; index += 1) {
    await composer.fill(`연속 발언 ${index}`)
    await submit.click()
  }
  const latestMessage = shellPanel.locator('.hearing-message').last()
  await latestMessage.waitFor()
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const latestScrollMetrics = () => shellPanel.locator('.hearing-body').evaluate((body) => {
    const message = body.querySelector('.hearing-message:last-child')
    if (!message) return null
    const bodyRect = body.getBoundingClientRect()
    const messageRect = message.getBoundingClientRect()
    return {
      scrollTop: body.scrollTop,
      bodyTop: bodyRect.top,
      bodyBottom: bodyRect.bottom,
      messageTop: messageRect.top,
      messageBottom: messageRect.bottom
    }
  })
  const scrollMetrics = await latestScrollMetrics()
  assert.ok(
    scrollMetrics &&
      scrollMetrics.scrollTop > 0 &&
      scrollMetrics.messageBottom <= scrollMetrics.bodyBottom + 1 &&
      scrollMetrics.messageTop >= scrollMetrics.bodyTop - 1,
    `새 발언이 쌓이면 기일기록 스크롤이 마지막 발언을 따라가야 한다: ${JSON.stringify(scrollMetrics)}`
  )
  console.log('hearing record follows the latest statement')

  await shellPanel.locator('.hearing-body').evaluate((body) => body.scrollTo(0, 0))
  await page.locator('[data-work-side="right"] .tab', { hasText: '설정' }).click()
  await page.locator('[data-work-side="right"] .tab', { hasText: '기일기록' }).click()
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const restoredScrollMetrics = await latestScrollMetrics()
  assert.ok(
    restoredScrollMetrics &&
      restoredScrollMetrics.scrollTop > 0 &&
      restoredScrollMetrics.messageBottom <= restoredScrollMetrics.bodyBottom + 1 &&
      restoredScrollMetrics.messageTop >= restoredScrollMetrics.bodyTop - 1,
    `기일기록 탭에 돌아오면 마지막 발언이 보여야 한다: ${JSON.stringify(restoredScrollMetrics)}`
  )
  console.log('hearing record returns to the latest statement after tab changes')

  await page.waitForTimeout(1_100)
  const beforeDelete = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  await messages.nth(1).getByRole('button', { name: '진행 메모 삭제', exact: true }).click()
  await page.waitForTimeout(1_100)
  const afterDelete = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.deepEqual(afterDelete.entries, beforeDelete.entries.filter((_, index) => index !== 1),
    '선택한 대화만 삭제하고 다른 대화의 내용·화자·순서를 보존해 저장해야 한다')
  assert.deepEqual(afterDelete.requests, beforeDelete.requests)
  assert.deepEqual(afterDelete.result, beforeDelete.result)
  console.log('deleting one hearing entry preserves and saves all other entries')

  while (await messages.count()) {
    await messages.last().getByRole('button', { name: '진행 메모 삭제', exact: true }).click()
  }
  await shellPanel.locator('.hearing-log .hearing-empty-line').waitFor()
  await page.waitForTimeout(1_100)
  const emptyRecord = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.deepEqual(emptyRecord.entries, [], '마지막 대화 삭제도 자동 저장되어야 한다')
  await shellPanel.getByRole('button', { name: '읽기', exact: true }).click()
  await shellPanel.locator('.hearing-reader-item').first().click()
  assert.equal(await messages.count(), 0, '저장 기록을 다시 열어도 삭제한 대화가 되살아나면 안 된다')
  await shellPanel.locator('.hearing-log .hearing-empty-line').waitFor()
  console.log('deleting the final hearing entry persists after reopening the saved record')

  await shellPanel.getByRole('button', { name: '새 기록', exact: true }).click()
  const writesBeforeEmptyRecord = await app.evaluate(() => globalThis.__hearingWrites.length)
  await page.waitForTimeout(1_100)
  assert.equal(await app.evaluate(() => globalThis.__hearingWrites.length), writesBeforeEmptyRecord,
    '입력하지 않은 새 기록은 자동 저장하지 않아야 한다')
  await app.evaluate(() => { globalThis.__holdNextHearingWrite = true })
  await composer.fill('최초 저장 중 삭제할 대화')
  await submit.click()
  await app.evaluate(async () => {
    const deadline = Date.now() + 5_000
    while (!globalThis.__releaseHearingWrite && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    if (!globalThis.__releaseHearingWrite) throw new Error('첫 저장 요청이 도착하지 않았습니다.')
  })
  await messages.last().getByRole('button', { name: '진행 메모 삭제', exact: true }).click()
  await page.waitForTimeout(1_100)
  await app.evaluate(() => { globalThis.__releaseHearingWrite() })
  await page.waitForTimeout(1_100)
  const deletedDuringSave = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.deepEqual(deletedDuringSave.entries, [], '지연된 최초 저장이 삭제 결과를 덮어쓰면 안 된다')
  console.log('deleting during the first save leaves the final saved record empty')

  for (const destination of ['새 기록', '저장 기록']) {
    await composer.fill(`전환 전에 삭제할 대화: ${destination}`)
    await submit.click()
    await page.waitForTimeout(1_100)
    const originalPath = await app.evaluate(() => globalThis.__hearingWrites.at(-1).path)
    // 저장 목록은 삭제 전 내용이어도 전환 시 최신 파일을 읽어야 한다.
    if (destination === '저장 기록') {
      await shellPanel.getByRole('button', { name: '읽기', exact: true }).click()
      await shellPanel.locator('.hearing-reader-item').first().waitFor()
    }
    await messages.last().getByRole('button', { name: '진행 메모 삭제', exact: true }).click()
    if (destination === '새 기록') {
      await shellPanel.getByRole('button', { name: destination, exact: true }).click()
    } else {
      await shellPanel.locator('.hearing-reader-item').first().click()
    }
    await page.waitForTimeout(1_100)
    const switchedRecord = await app.evaluate((_electron, originalPath) =>
      JSON.parse(globalThis.__hearingWrites.findLast((write) => write.path === originalPath).content), originalPath)
    assert.deepEqual(switchedRecord.entries, [], `${destination}으로 즉시 전환해도 삭제를 먼저 저장해야 한다`)
    assert.equal(await messages.count(), 0, '전환 시 삭제 전 메모를 다시 표시하지 않아야 한다')
  }
  console.log('immediate new/saved record switches flush deletions and read current saved content')

  await shellPanel.locator('.hearing-template-btn', { hasText: '민사' }).click()
  const initialRosterCount = await speakerPicker.locator('option').count()
  const diarizationEntryOffset = await messages.count()
  let nextDiarizationIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  const diarizeToggle = shellPanel.getByRole('checkbox', { name: '화자 자동 분리' })
  await diarizeToggle.check()
  const countMode = shellPanel.getByRole('combobox', { name: '대화 인원', exact: true })
  assert.equal(await countMode.inputValue(), 'auto')
  await countMode.selectOption('custom')
  await shellPanel.getByRole('spinbutton', { name: '대화 인원 직접 입력' }).fill('6')
  await countMode.selectOption('auto')
  await composer.fill('녹음과 별개로 작성 중인 메모')
  const recordingStartedAt = Date.now()
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  assert.ok(await diarizeToggle.isDisabled(), '녹음 도중 화자 분리 방식을 바꾸지 못해야 한다')
  assert.ok(await countMode.isDisabled())
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  assert.equal(await composer.inputValue(), '녹음과 별개로 작성 중인 메모')
  await submit.click()
  const diarizedResult = {
    ok: true,
    text: '첫 질문 첫 답변 다음 질문',
    segments: [
      { speaker: 'A', text: '첫 질문', start: 0.5, end: 2, participantId: 'court', participantSource: 'context' },
      { speaker: 'B', text: '첫 답변', start: 2.5, end: 5, participantId: 'plaintiff', participantSource: 'context' },
      { speaker: 'A', text: '다음 질문', start: 6, end: 8, participantId: 'court', participantSource: 'context' }
    ]
  }
  await resolveDictation(nextDiarizationIndex++, diarizedResult)
  const detectedNames = shellPanel.locator('.hearing-detected-speakers [aria-label="화자 이름 수정"]')
  await detectedNames.first().waitFor()
  assert.equal(await app.evaluate(() => globalThis.__hearingTranscriptions.at(-1).payload.diarize), true)
  assert.deepEqual(await messages.locator('textarea').evaluateAll((inputs, offset) => inputs.slice(offset).map((input) => input.value), diarizationEntryOffset),
    ['첫 질문', '첫 답변', '다음 질문', '녹음과 별개로 작성 중인 메모'],
    '한 녹음의 발언 순서를 보존하고 전사 대기 중 작성한 메모도 유지해야 한다')
  assert.deepEqual(await detectedNames.evaluateAll((inputs) => inputs.map((input) => input.value)), ['A', 'B'],
    '기존 참여자가 있어도 새 목소리는 A, B로 구분해야 한다')
  assert.equal(await speakerPicker.locator('option').count(), initialRosterCount + 2)
  const detectedAId = await messages.nth(diarizationEntryOffset).getByRole('combobox').inputValue()
  const detectedBId = await messages.nth(diarizationEntryOffset + 1).getByRole('combobox').inputValue()
  assert.ok(!['court', 'plaintiff', 'defendant'].includes(detectedAId), '맥락 추정을 실제 참여자 지정으로 사용하면 안 된다')
  assert.notEqual(detectedAId, detectedBId)
  assert.equal(await messages.nth(diarizationEntryOffset + 2).getByRole('combobox').inputValue(), detectedAId)
  assert.equal(await messages.locator('span', { hasText: '맥락 추정·확인 필요' }).count(), 0)
  const firstPayload = await app.evaluate(() => globalThis.__hearingTranscriptions.at(-1).payload)
  assert.equal(firstPayload.provider, 'gemini')
  assert.equal(firstPayload.context.participants, undefined, '화자 분리 요청에 참여자 이름을 보내지 않아야 한다')
  assert.equal(firstPayload.context.recentDialogue, undefined, '화자 분리 요청에 이전 대화를 이름 추정용으로 보내지 않아야 한다')
  assert.equal(firstPayload.context.speaker, undefined, 'Current UI selection cannot be used as voice identity')
  await detectedNames.first().fill('질문자')
  await detectedNames.first().blur()
  for (const index of [0, 2]) {
    assert.equal(await messages.nth(diarizationEntryOffset + index).locator('select option:checked').textContent(), '질문자',
      '화자 이름을 한 번 수정하면 같은 화자의 모든 발언에 반영되어야 한다')
  }
  await page.waitForTimeout(1_100)
  const renamedRecordPath = await app.evaluate(() => globalThis.__hearingWrites.at(-1).path)
  await shellPanel.getByRole('button', { name: '새 기록', exact: true }).click()
  await shellPanel.locator('.hearing-log .hearing-empty-line').waitFor()
  assert.equal(await detectedNames.count(), 0, '새 기록에는 이전 화자 이름 상태가 남아 있으면 안 된다')
  await app.evaluate((_electron, recordPath) => {
    const saved = globalThis.__hearingWrites.findLast((write) => write.path === recordPath)
    const record = JSON.parse(saved.content)
    for (const entry of record.entries) {
      if (entry.recording) delete entry.recording.speakerKey
    }
    saved.content = JSON.stringify(record)
  }, renamedRecordPath)
  await shellPanel.getByRole('button', { name: '읽기', exact: true }).click()
  await shellPanel.locator('.hearing-reader-item').first().click()
  await detectedNames.first().waitFor()
  assert.equal(await shellPanel.locator('.hearing-path').textContent(), renamedRecordPath)
  assert.deepEqual(await detectedNames.evaluateAll((inputs) => inputs.map((input) => input.value)), ['질문자', 'B'],
    '화자 이름 수정은 다른 기록으로 전환 후 디스크에서 다시 읽어도 유지되어야 한다')
  const writesBeforeLegacySave = await app.evaluate(() => globalThis.__hearingWrites.length)
  await shellPanel.getByRole('button', { name: '저장', exact: true }).click()
  const loadedLegacyRecord = await app.evaluate(async (_electron, count) => {
    const deadline = Date.now() + 5000
    while (globalThis.__hearingWrites.length <= count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    if (globalThis.__hearingWrites.length <= count) throw new Error('불러온 기록의 저장 요청이 도착하지 않았습니다.')
    return JSON.parse(globalThis.__hearingWrites.at(-1).content)
  }, writesBeforeLegacySave)
  const loadedLegacyEntries = loadedLegacyRecord.entries.filter((entry) => entry.recording)
  assert.equal(loadedLegacyEntries.length, 3)
  assert.ok(loadedLegacyEntries.every((entry) => !entry.recording.speakerKey),
    '다시 저장한 현재 기록에도 speakerKey가 없어야 과거 형식의 실제 로드를 검증할 수 있다')
  for (const index of [0, 2]) {
    assert.equal(await messages.nth(diarizationEntryOffset + index).locator('select option:checked').textContent(), '질문자')
    assert.equal(await messages.nth(diarizationEntryOffset + index).getByRole('combobox').getAttribute('title'), '같은 화자의 모든 발언에 적용됩니다.')
  }
  await page.screenshot({ path: '/tmp/legal-terminal-diarization-check.png' })
  await messages.nth(diarizationEntryOffset).getByRole('combobox').selectOption('court')
  for (const index of [0, 2]) assert.equal(await messages.nth(diarizationEntryOffset + index).getByRole('combobox').inputValue(), 'court',
    'speakerKey 없는 과거 녹음도 한 곳의 화자를 바꾸면 같은 화자의 다른 발언을 함께 변경해야 한다')
  await shellPanel.locator('.hearing-detected-speakers select').first().selectOption('plaintiff')
  assert.equal(await shellPanel.locator('.hearing-detected-speakers select').count(), 0)
  await messages.nth(diarizationEntryOffset + 3).getByRole('combobox').selectOption('defendant')
  assert.equal(await messages.nth(diarizationEntryOffset).getByRole('combobox').inputValue(), 'court',
    '수동 메모의 화자 변경은 같은 화자의 녹음 발언에 영향을 주면 안 된다')
  assert.equal(await speakerPicker.locator('option').count(), initialRosterCount, '화자를 기존 참여자에게 지정해도 참여자 목록은 보존되어야 한다')
  await shellPanel.locator('.hearing-template-btn', { hasText: '형사' }).click()
  assert.equal(await messages.nth(diarizationEntryOffset).getByRole('combobox').inputValue(), 'court')
  assert.equal(await messages.nth(diarizationEntryOffset + 1).getByRole('combobox').inputValue(), 'plaintiff')
  const declaredRosterCount = await speakerPicker.locator('option').count()
  await page.waitForTimeout(1_100)
  const separatedRecord = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  const savedDiarization = separatedRecord.entries.slice(diarizationEntryOffset)
  assert.equal(savedDiarization[0].recording.id, savedDiarization[2].recording.id)
  assert.deepEqual(savedDiarization.slice(0, 3).map((entry) => [entry.recording.start, entry.recording.end]),
    [[0.5, 2], [2.5, 5], [6, 8]], '녹음 구간은 원본 값으로 저장해야 한다')
  assert.ok(Date.parse(savedDiarization[0].createdAt) >= recordingStartedAt)
  assert.equal(Date.parse(savedDiarization[2].createdAt) - Date.parse(savedDiarization[0].createdAt), 5500)
  console.log('recordings use A/B groups, persist global names and assignments, and keep manual edits individual')
  const unknownResult = { ...diarizedResult, segments: diarizedResult.segments.map(({ participantId, participantSource, ...segment }) => segment) }


  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await resolveDictation(nextDiarizationIndex++, unknownResult)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, diarizationEntryOffset + 7)
  const nextDetectedAId = await messages.nth(diarizationEntryOffset + 4).getByRole('combobox').inputValue()
  const nextDetectedBId = await messages.nth(diarizationEntryOffset + 5).getByRole('combobox').inputValue()
  assert.ok(nextDetectedAId && nextDetectedBId && nextDetectedAId !== nextDetectedBId,
    'Unrecognized voices must receive distinct stable speaker IDs')
  assert.equal(await messages.nth(diarizationEntryOffset + 6).getByRole('combobox').inputValue(), nextDetectedAId)
  assert.equal(await speakerPicker.locator('option').count(), declaredRosterCount + 2)
  assert.equal(await shellPanel.locator('.hearing-detected-speakers select').count(), 2)

  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await resolveDictation(nextDiarizationIndex++, { ok: false, error: '화자 전사 연결 실패' })
  await page.waitForFunction(() => document.querySelector('.hearing-message:last-child .hearing-dictation-status')
    ?.textContent?.includes('화자 전사 연결 실패'))
  assert.ok(await dictationButton.isEnabled(), '화자 분리 실패 후에도 다음 녹음이 가능해야 한다')
  await composer.press('ArrowUp')
  assert.equal(await messages.count(), diarizationEntryOffset + 8, '위쪽 방향키가 재시도할 녹음과 실패 행을 제거하면 안 된다')
  await messages.last().getByRole('button', { name: '전사 재시도', exact: true }).click()
  await messages.last().getByRole('status').waitFor()
  await resolveDictation(nextDiarizationIndex++, unknownResult)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, diarizationEntryOffset + 10)
  assert.equal(await messages.count(), diarizationEntryOffset + 10, '재녹음 없이 실패한 행을 화자별 발언으로 바꿔야 한다')
  assert.equal(await app.evaluate(() => globalThis.__hearingTranscriptions.at(-1).payload.audio.byteLength), 10)
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await resolveDictation(nextDiarizationIndex++, { ok: false, error: '다시 연결 실패' })
  const retryButton = messages.last().getByRole('button', { name: '전사 재시도', exact: true })
  await retryButton.waitFor()
  await retryButton.click()
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await resolveDictation(nextDiarizationIndex++, unknownResult)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, diarizationEntryOffset + 13)
  assert.equal(await dictationButton.getAttribute('aria-label'), '녹음 정지',
    '전사 재시도가 완료되어도 다른 녹음은 계속되어야 한다')
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await resolveDictation(nextDiarizationIndex++, unknownResult)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, diarizationEntryOffset + 16)

  const detectedPickers = shellPanel.locator('.hearing-detected-speakers select')
  const beforeMergeCount = await detectedPickers.count()
  const beforeMergeText = await messages.locator('textarea').evaluateAll((inputs) => inputs.map((input) => input.value))
  await detectedPickers.first().selectOption(nextDetectedBId)
  for (const index of [4, 5, 6]) assert.equal(await messages.nth(diarizationEntryOffset + index).getByRole('combobox').inputValue(), nextDetectedBId,
    '기존 참여자가 있어도 감지된 화자끼리 합칠 수 있어야 한다')
  await detectedPickers.first().selectOption('court')
  assert.equal(await detectedPickers.count(), beforeMergeCount - 2)
  for (const index of [4, 5, 6]) assert.equal(await messages.nth(diarizationEntryOffset + index).getByRole('combobox').inputValue(), 'court')
  assert.equal(await speakerPicker.locator('option').count(), declaredRosterCount + beforeMergeCount - 2)
  assert.deepEqual(await messages.locator('textarea').evaluateAll((inputs) => inputs.map((input) => input.value)), beforeMergeText,
    'Combining extra detected voices under a declared participant must preserve every transcript')
  await page.screenshot({ path: '/tmp/legal-terminal-speaker-merge-check.png' })

  const beforeReuse = await messages.count()
  const beforeReuseSpeakers = await speakerPicker.locator('option').count()
  const queuedIndex = nextDiarizationIndex
  for (let index = 0; index < 2; index++) {
    await dictationButton.click()
    await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
    await dictationButton.click()
    await messages.last().getByRole('status').waitFor()
  }
  assert.equal(await app.evaluate(() => globalThis.__hearingTranscriptions.length), queuedIndex + 1,
    'Later diarized requests must wait for earlier reference extraction, while recording remains available')
  const resolveKnownDictation = (index) => app.evaluate(async (_electron, index) => {
    const deadline = Date.now() + 5000
    while (!globalThis.__hearingTranscriptions[index] && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    const request = globalThis.__hearingTranscriptions[index]
    const reference = request.payload.knownSpeakers.find(({ participantId }) => participantId === 'court')
    if (!reference) throw new Error('Confirmed court sample missing; reference history: ' + JSON.stringify(globalThis.__hearingTranscriptions.filter(({ payload }) => payload.diarize).map(({ payload }) => payload.knownSpeakers.map(({ name, participantId }) => ({ name, participantId })))))
    request.resolve({ ok: true, segments: [
      { speaker: reference.name, text: '기존 재판부의 추가 질문', start: 0, end: 3, participantId: 'court', participantSource: 'voice' },
      { speaker: reference.name, text: '기존 재판부의 다음 질문', start: 4, end: 7, participantId: 'court', participantSource: 'voice' }
    ] })
  }, index)
  await resolveKnownDictation(nextDiarizationIndex++)
  await resolveKnownDictation(nextDiarizationIndex++)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, beforeReuse + 4)
  assert.equal(await speakerPicker.locator('option').count(), beforeReuseSpeakers, 'Known voices should not add speakers')
  for (let index = beforeReuse; index < beforeReuse + 4; index++) {
    assert.equal(await messages.nth(index).getByRole('combobox').inputValue(), 'court')
  }
  assert.ok(await app.evaluate((_electron, index) => globalThis.__hearingTranscriptions.slice(index).every(({ payload }) =>
    payload.knownSpeakers.length > 0 && payload.knownSpeakers.length <= 4 && payload.knownSpeakers.every(({ name, audio }) =>
      /^speaker_[0-3]$/.test(name) && Buffer.from(audio).toString('ascii', 0, 4) === 'RIFF')), queuedIndex))

  await page.evaluate(() => { globalThis.__failSpeakerDecode = true })
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await resolveKnownDictation(nextDiarizationIndex++)
  await page.waitForFunction((expected) => document.querySelectorAll('.hearing-message').length === expected, beforeReuse + 6)
  assert.equal(await messages.last().locator('textarea').inputValue(), '기존 재판부의 다음 질문')
  assert.equal(await messages.last().locator('.hearing-dictation-status').count(), 0,
    'Sample extraction failure must not discard a successful transcript')
  await page.evaluate(() => { globalThis.__failSpeakerDecode = false })
  const rosterBeforeDeclaredAssignment = await speakerPicker.locator('option').evaluateAll((options) => options.map((option) => option.value))
  await messages.nth(diarizationEntryOffset).getByRole('combobox').selectOption('defendant')
  for (const index of [diarizationEntryOffset, diarizationEntryOffset + 2, beforeReuse, beforeReuse + 5]) {
    assert.equal(await messages.nth(index).getByRole('combobox').inputValue(), 'defendant',
      '확인된 화자를 한 곳에서 바꾸면 다른 녹음의 같은 화자도 함께 변경되어야 한다')
  }
  assert.deepEqual(await speakerPicker.locator('option').evaluateAll((options) => options.map((option) => option.value)), rosterBeforeDeclaredAssignment,
    '기존 참여자의 발언을 다른 화자로 지정해도 참여자 자체를 삭제하면 안 된다')
  await messages.nth(diarizationEntryOffset).getByRole('combobox').selectOption('court')
  await diarizeToggle.uncheck()
  console.log('detected groups merge into any speaker, declared participants remain available, and queued recordings reuse confirmed voices')

  const ordinaryRetryIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  await speakerPicker.selectOption('court')
  await composer.fill('재시도할 초안')
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  const ordinaryRetryRow = messages.last()
  await ordinaryRetryRow.getByRole('status').waitFor()
  const ordinaryRetryCount = await messages.count()
  await resolveDictation(ordinaryRetryIndex, { ok: false, error: 'OpenAI API 크레딧이 소진되었습니다. 충전 후 다시 시도해 주세요.' })
  await ordinaryRetryRow.getByRole('button', { name: '전사 재시도', exact: true }).click()
  await ordinaryRetryRow.getByRole('status').waitFor()
  await speakerPicker.selectOption('prosecutor')
  await composer.fill('재시도 중 새 초안')
  await resolveDictation(ordinaryRetryIndex + 1, { rejection: '재시도 중 연결 끊김' })
  await ordinaryRetryRow.getByRole('button', { name: '전사 재시도', exact: true }).waitFor()
  assert.match(await ordinaryRetryRow.getByRole('status').textContent(), /재시도 중 연결 끊김/)
  assert.equal(await ordinaryRetryRow.locator('textarea').inputValue(), '재시도할 초안')
  assert.equal(await messages.count(), ordinaryRetryCount, '재시도 실패가 대화 항목을 추가하면 안 된다')
  await ordinaryRetryRow.getByRole('button', { name: '전사 재시도', exact: true }).evaluate((button) => {
    button.click()
    button.click()
  })
  const retryContext = await resolveDictation(ordinaryRetryIndex + 2, { ok: true, text: '복구된 발언', corrected: false })
  await page.waitForFunction(() => document.querySelector('.hearing-message:last-child textarea')?.value === '재시도할 초안 복구된 발언')
  assert.equal(retryContext.speaker, '재판부')
  assert.equal(await ordinaryRetryRow.getByRole('combobox').inputValue(), 'court')
  assert.equal(await composer.inputValue(), '재시도 중 새 초안')
  assert.equal(await messages.count(), ordinaryRetryCount)
  assert.equal(await app.evaluate(() => globalThis.__hearingTranscriptions.length), ordinaryRetryIndex + 3,
    '재시도 버튼을 연속 클릭해도 같은 녹음을 중복 전송하면 안 된다')
  assert.equal(await ordinaryRetryRow.getByRole('button', { name: '전사 재시도', exact: true }).count(), 0)
  assert.ok(await app.evaluate((_electron, index) => {
    const original = globalThis.__hearingTranscriptions[index].payload
    return original.diarize === false && globalThis.__hearingTranscriptions.slice(index + 1).every(({ payload }) =>
      payload.diarize === false && Buffer.from(original.audio).equals(Buffer.from(payload.audio)))
  }, ordinaryRetryIndex), '일반 받아쓰기도 재녹음 없이 원래 음성으로 재시도해야 한다')
  console.log('ordinary dictation survives quota and repeated connection failures, deduplicates retries, and preserves audio, speaker, and drafts')

  await shellPanel.getByRole('button', { name: '새 기록', exact: true }).click()
  // The click starts an async save/path lookup; wait until the new record is actually displayed.
  await shellPanel.locator('.hearing-log .hearing-empty-line').waitFor()
  await shellPanel.locator('.hearing-save-status', { hasText: '새 기록 · 입력하면 자동저장' }).waitFor()
  await shellPanel.locator('.hearing-template-btn', { hasText: '조정·면담' }).click()
  for (const label of ['김 변호사', '박 의뢰인']) {
    // Template/participant actions focus the composer on the next frame.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await shellPanel.getByPlaceholder('대화자명', { exact: true }).fill(label)
    await shellPanel.getByPlaceholder('대화자명', { exact: true }).press('Enter')
    await page.waitForFunction((name) => [...document.querySelectorAll('select[title="화자 선택"] option')]
      .some((option) => option.textContent.includes(name)), label)
  }
  const customParticipants = await speakerPicker.locator('option').evaluateAll((options) => options.map((option) => ({
    id: option.value, label: option.textContent.replace(/^\d+\.\s*/, '').trim()
  })))
  assert.deepEqual(customParticipants.map(({ label }) => label), ['김 변호사', '박 의뢰인'])
  await speakerPicker.selectOption(customParticipants[0].id)
  await composer.fill('앞선 상담에서 계약 해제를 논의했습니다.')
  await submit.click()
  await diarizeToggle.check()
  assert.equal(await countMode.inputValue(), '2')
  await countMode.selectOption('3')
  const customRequestIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  const customContext = await resolveDictation(customRequestIndex, { ok: true, segments: [
    { speaker: 'A', text: '김 변호사입니다. 지난 상담을 이어가겠습니다.', start: 0, end: 3,
      participantId: customParticipants[0].id, participantSource: 'context' },
    { speaker: 'B', text: '박 의뢰인입니다. 계약서를 가져왔습니다.', start: 3, end: 6,
      participantId: customParticipants[1].id, participantSource: 'context' },
    { speaker: 'C', text: '박 의뢰인입니다. 대금도 지급했습니다.', start: 7, end: 10,
      participantId: customParticipants[1].id, participantSource: 'context' }
  ] })
  assert.equal(customContext.participants, undefined)
  assert.equal(await app.evaluate(() => globalThis.__hearingTranscriptions.at(-1).payload.speakerLimit), 3)
  assert.equal(customContext.recentDialogue, undefined)
  await detectedNames.first().waitFor()
  assert.deepEqual(await detectedNames.evaluateAll((inputs) => inputs.map((input) => input.value)), ['A', 'B', 'C'])
  assert.equal(await speakerPicker.locator('option').count(), 5)
  const customDetectedIds = await messages.getByRole('combobox').evaluateAll((inputs) => inputs.slice(1).map((input) => input.value))
  assert.equal(new Set(customDetectedIds).size, 3, '같은 참여자로 추정된 B와 C도 별도 화자로 유지해야 한다')
  assert.ok(customDetectedIds.every((id) => !customParticipants.some((participant) => participant.id === id)))
  assert.equal(await messages.first().getByRole('combobox').inputValue(), customParticipants[0].id)
  await shellPanel.locator('.hearing-detected-speakers').scrollIntoViewIfNeeded()
  await page.screenshot({ path: '/tmp/legal-terminal-declared-participants-check.png' })
  await detectedPickers.first().selectOption(customParticipants[0].id)
  await detectedPickers.first().selectOption(customDetectedIds[2])
  await detectedNames.first().fill('상담 참석자')
  await detectedNames.first().blur()
  assert.deepEqual(await messages.getByRole('combobox').evaluateAll((inputs) => inputs.map((input) => input.value)),
    [customParticipants[0].id, customParticipants[0].id, customDetectedIds[2], customDetectedIds[2]])
  for (const index of [2, 3]) assert.equal(await messages.nth(index).locator('select option:checked').textContent(), '상담 참석자')
  await page.waitForTimeout(1100)
  const savedCustomRecord = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.deepEqual(savedCustomRecord.speakers.filter((speaker) => !speaker.detected).map(({ id, label }) => ({ id, label })), customParticipants)
  assert.deepEqual(savedCustomRecord.speakers.filter((speaker) => speaker.detected).map(({ id, label }) => ({ id, label })),
    [{ id: customDetectedIds[2], label: '상담 참석자' }])
  assert.ok(savedCustomRecord.entries.every((entry) => !entry.participantSource))
  await shellPanel.getByRole('button', { name: '보고서', exact: true }).click()
  const report = await app.evaluate(async () => {
    const deadline = Date.now() + 5000
    while (!globalThis.__hearingWrites.some((write) => write.path.endsWith('.md')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return globalThis.__hearingWrites.findLast((write) => write.path.endsWith('.md'))?.content
  })
  assert.equal((report?.match(/상담 참석자:/g) ?? []).length, 2, '보고서에도 합치고 이름을 수정한 화자를 모든 발언에 반영해야 한다')
  assert.doesNotMatch(report, /맥락 추정|참여자 확인 필요/)
  await page.locator('[data-work-side="right"] .tab', { hasText: '기일기록' }).click()
  console.log('custom rosters coexist with A/B/C groups; explicit merges and names persist into saved records and reports')

  await diarizeToggle.uncheck()
  const switchRequestIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  const switchRecordPath = await shellPanel.locator('.hearing-path').textContent()
  await composer.fill('사건 전환 전 초안')
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await messages.last().getByRole('status').waitFor()
  await composer.fill('다음 메모도 유지')
  await shellPanel.evaluate((panel) => { globalThis.__originalHearingPanel = panel })

  await page.locator('.activity-item[title*="새 사건 추가"]').click()
  await page.locator('.new-case-recent-row', { hasText: recent.name }).click()
  await shellPanel.waitFor({ state: 'hidden' })
  assert.equal(await page.evaluate(() => globalThis.__originalHearingPanel.isConnected), true,
    '사건을 전환해도 전사 중인 기일기록 화면은 제거되면 안 된다')
  assert.equal(await shellPanel.isVisible(), false)
  await page.keyboard.press('Control+Shift+D')
  assert.equal(await shellPanel.locator('.hearing-dictation-btn.recording').count(), 0,
    '다른 사건의 단축키로 숨겨진 기일기록의 녹음이 시작되면 안 된다')
  await resolveDictation(switchRequestIndex, { ok: true, text: '다른 사건을 보는 동안 완료' })
  await app.evaluate(async (_electron, recordPath) => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const saved = globalThis.__hearingWrites.findLast((write) => write.path === recordPath)
      if (saved?.content.includes('사건 전환 전 초안 다른 사건을 보는 동안 완료')) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('백그라운드 전사 결과가 원래 사건에 저장되지 않았습니다.')
  }, switchRecordPath)
  const originalCase = page.locator('.case-sidebar-case', { hasText: dashboardCase.caseNumber })
  const otherCase = page.locator('.case-sidebar-case', { hasText: recent.name })
  await originalCase.click()
  await shellPanel.waitFor({ state: 'visible' })
  assert.equal(await messages.last().locator('textarea').inputValue(), '사건 전환 전 초안 다른 사건을 보는 동안 완료')
  assert.equal(await composer.inputValue(), '다음 메모도 유지')

  for (const side of ['right', 'left']) {
    if (side === 'left') await page.locator('[data-work-side="right"] button[title="문서를 왼쪽으로 이동"]').click()
    const index = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
    await dictationButton.click()
    await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
    await otherCase.click()
    await shellPanel.waitFor({ state: 'hidden' })
    assert.equal(await shellPanel.locator('.hearing-dictation-btn.recording').count(), 1,
      `${side} 기일기록은 다른 사건을 보는 동안에도 녹음을 유지해야 한다`)
    await page.keyboard.press('Control+Shift+D')
    await originalCase.click()
    await shellPanel.waitFor({ state: 'visible' })
    assert.equal(await dictationButton.getAttribute('aria-label'), '녹음 정지')
    await dictationButton.click()
    await messages.last().getByRole('status').waitFor()
    await otherCase.click()
    await shellPanel.waitFor({ state: 'hidden' })
    await resolveDictation(index, { ok: false, error: '탭 전환 중 연결 실패' })
    await originalCase.click()
    await shellPanel.waitFor({ state: 'visible' })
    await messages.last().getByRole('button', { name: '전사 재시도', exact: true }).click()
    await otherCase.click()
    await shellPanel.waitFor({ state: 'hidden' })
    await resolveDictation(index + 1, { ok: true, text: `${side} 녹음 복구` })
    await originalCase.click()
    await shellPanel.waitFor({ state: 'visible' })
    await page.waitForFunction((text) => document.querySelector('.hearing-message:last-child textarea')?.value.endsWith(text), `${side} 녹음 복구`)
    assert.equal(await messages.last().getByRole('button', { name: '전사 재시도', exact: true }).count(), 0)
  }
  const switchWrites = await app.evaluate(() => globalThis.__hearingWrites)
  assert.ok(switchWrites.filter((write) => write.content.includes('다른 사건을 보는 동안 완료'))
    .every((write) => write.path === switchRecordPath), '전사 결과가 다른 사건 폴더에 저장되면 안 된다')
  console.log('case switches preserve recording, background transcription, unsent drafts, and retry audio in both panes')

  for (const savedRow of [true, false]) {
    const recoveryIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
    await composer.fill('다시 열어도 남을 초안')
    await dictationButton.click()
    await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
    await dictationButton.click()
    await messages.last().getByRole('status').waitFor()
    await resolveDictation(recoveryIndex, { ok: false, error: '긴 전사 시간 초과' })
    await messages.last().getByRole('button', { name: '전사 재시도', exact: true }).waitFor()
    const recoveryId = await app.evaluate((_electron, index) => globalThis.__hearingTranscriptions[index].payload.backupId, recoveryIndex)
    const recoveryPath = await shellPanel.locator('.hearing-path').textContent()
    await page.waitForTimeout(1100)
    const backups = await page.evaluate((caseId) => window.lt.dictation.backups({ caseKey: `case:${caseId}` }), dashboardCase.id)
    assert.ok(backups.some((backup) => backup.id === recoveryId), '실패한 음성은 디스크에 보존되어야 한다')
    if (!savedRow) await app.evaluate((_electron, { recoveryId, recoveryPath }) => {
      const saved = globalThis.__hearingWrites.findLast((write) => write.path === recoveryPath)
      const data = JSON.parse(saved.content)
      data.entries = data.entries.filter((entry) => entry.id !== recoveryId)
      saved.content = JSON.stringify(data)
    }, { recoveryId, recoveryPath })
    await page.locator('.work-left .tab.active .tab-close').click()
    await shellPanel.waitFor({ state: 'detached' })
    await app.evaluate(({ BrowserWindow }, recordPath) => {
      BrowserWindow.getAllWindows()[0].webContents.send('tabs:receive', {
        kind: 'doc', tab: { id: 'reopened-hearing', kind: 'hearing', title: '복구 검증', path: recordPath, side: 'left' }
      })
    }, recoveryPath)
    await shellPanel.waitFor({ state: 'visible' })
    if (savedRow) {
      await composer.fill('복구와 별개인 새 메모')
      await messages.last().getByRole('button', { name: '전사 재시도', exact: true }).click()
    } else {
      await shellPanel.getByRole('button', { name: /음성 복구$/ }).last().click()
    }
    await resolveDictation(recoveryIndex + 1, { ok: true, text: '재시작 후 복구된 발언' })
    await page.waitForFunction(() => document.querySelector('.hearing-message:last-child textarea')?.value === '다시 열어도 남을 초안 재시작 후 복구된 발언')
    if (savedRow) assert.equal(await composer.inputValue(), '복구와 별개인 새 메모')
    assert.equal(await app.evaluate((_electron, index) => globalThis.__hearingTranscriptions[index].payload.backupId, recoveryIndex + 1), recoveryId)
    assert.equal(await app.evaluate((_electron, index) => globalThis.__hearingTranscriptions[index].payload.audio.byteLength, recoveryIndex + 1), 10)
    await page.waitForFunction(async ({ id, caseId }) =>
      !(await window.lt.dictation.backups({ caseKey: `case:${caseId}` })).some((backup) => backup.id === id),
    { id: recoveryId, caseId: dashboardCase.id })
  }
  console.log('saved audio restores after closing/reopening, including a missing pending row, and is removed only after saving results')

  await diarizeToggle.check()
  await composer.fill('전사와 별개로 남길 메모')
  const fallbackIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await dictationButton.click()
  await resolveDictation(fallbackIndex, { ok: true, text: '대체 모델이 복구한 발언', corrected: false, fallback: 'whisper-1' })
  await page.waitForFunction(() => document.querySelector('.hearing-message:last-child textarea')?.value === '대체 모델이 복구한 발언')
  assert.equal(await composer.inputValue(), '전사와 별개로 남길 메모')
  assert.equal(await messages.last().getByRole('combobox').inputValue(), '')
  assert.equal(await messages.last().locator('option:checked').textContent(), '화자 미구분')
  assert.match(await messages.last().getByRole('status').textContent(), /화자 구분 없이 대체 전사로 복구/)
  assert.equal(await messages.last().locator('textarea').isEnabled(), true)
  await page.waitForTimeout(1100)
  const fallbackPath = await shellPanel.locator('.hearing-path').textContent()
  await page.locator('.work-left .tab.active .tab-close').click()
  await shellPanel.waitFor({ state: 'detached' })
  await app.evaluate(({ BrowserWindow }, recordPath) => {
    BrowserWindow.getAllWindows()[0].webContents.send('tabs:receive', {
      kind: 'doc', tab: { id: 'fallback-reopened', kind: 'hearing', title: '복구 결과', path: recordPath, side: 'left' }
    })
  }, fallbackPath)
  await shellPanel.waitFor({ state: 'visible' })
  await messages.last().getByRole('status').waitFor()
  assert.match(await messages.last().getByRole('status').textContent(), /화자 구분 없이 대체 전사로 복구/)
  assert.equal(await messages.last().locator('option:checked').textContent(), '화자 미구분')
  console.log('plain fallback is editable, leaves unrelated drafts alone, and keeps its unassigned-speaker notice after reopening')

  for (const diarize of [false, true]) {
    await diarizeToggle.setChecked(diarize)
    await composer.fill('자동 전사 중인 초안')
    const firstRequest = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
    const firstRow = await messages.count()
    const existingBackupIds = await page.evaluate(async (caseId) =>
      (await window.lt.dictation.backups({ caseKey: `case:${caseId}` })).map((backup) => backup.id), dashboardCase.id)
    const stoppedTracks = await page.evaluate(() => globalThis.__stoppedTracks)
    await dictationButton.click()
    await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
    await otherCase.click()
    await shellPanel.waitFor({ state: 'hidden' })
    await page.evaluate(() => {
      const recorder = globalThis.__recorders.at(-1)
      if (recorder.frames !== 16000 * 120) throw new Error('자동 전사 간격은 2분이어야 합니다.')
      recorder.emit()
      recorder.emit()
    })
    await originalCase.click()
    await shellPanel.waitFor({ state: 'visible' })
    assert.equal(await composer.inputValue(), '자동 전사 중인 초안', '자동 구간이 입력 중인 메모를 가져가면 안 된다')
    assert.equal(await dictationButton.getAttribute('aria-label'), '녹음 정지')
    assert.equal(await page.evaluate(() => globalThis.__stoppedTracks), stoppedTracks, '구간 경계에서 마이크가 끊기면 안 된다')
    await dictationButton.click()
    await page.waitForFunction((before) => globalThis.__stoppedTracks === before + 1, stoppedTracks)
    assert.equal(await composer.inputValue(), diarize ? '자동 전사 중인 초안' : '')
    await page.waitForFunction(async ({ caseId, existing }) =>
      (await window.lt.dictation.backups({ caseKey: `case:${caseId}` })).filter((backup) => !existing.includes(backup.id)).length === 3,
    { caseId: dashboardCase.id, existing: existingBackupIds })
    const batchIds = await page.evaluate(async ({ caseId, existing }) =>
      (await window.lt.dictation.backups({ caseKey: `case:${caseId}` })).filter((backup) => !existing.includes(backup.id)).map((backup) => backup.id),
    { caseId: dashboardCase.id, existing: existingBackupIds })
    const resolveBatch = (id, result) => app.evaluate(async (_electron, { id, result, from }) => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const request = globalThis.__hearingTranscriptions.slice(from).find(({ payload }) => payload.backupId === id)
        if (request) { request.resolve(result); return }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`구간 전사 요청이 도착하지 않았습니다: ${id}`)
    }, { id, result, from: firstRequest })
    const success = (text) => diarize
      ? { ok: true, segments: [{ speaker: 'A', text, start: 0, end: 1 }] }
      : { ok: true, text }
    if (diarize) {
      await resolveBatch(batchIds[0], success('첫 자동 구간'))
      await resolveBatch(batchIds[1], { ok: false, error: '중간 구간 연결 실패' })
      await resolveBatch(batchIds[2], success('마지막 짧은 구간'))
    } else {
      await resolveBatch(batchIds[2], success('마지막 짧은 구간'))
      await resolveBatch(batchIds[1], { ok: false, error: '중간 구간 연결 실패' })
      await resolveBatch(batchIds[0], success('첫 자동 구간'))
    }
    await messages.nth(firstRow + 1).getByRole('button', { name: '전사 재시도', exact: true }).click()
    await resolveDictation(firstRequest + 3, success('둘째 자동 구간'))
    const expected = ['첫 자동 구간', '둘째 자동 구간', diarize ? '마지막 짧은 구간' : '자동 전사 중인 초안 마지막 짧은 구간']
    await page.waitForFunction(({ offset, expected }) => {
      const values = [...document.querySelectorAll('.hearing-message textarea')].slice(offset).map((input) => input.value)
      return JSON.stringify(values) === JSON.stringify(expected)
    }, { offset: firstRow, expected })
    assert.equal(await page.evaluate(() => globalThis.__stoppedTracks), stoppedTracks + 1)
    const payloads = await app.evaluate((_electron, offset) => globalThis.__hearingTranscriptions.slice(offset).map(({ payload }) => ({
      id: payload.backupId, mimeType: payload.mimeType, bytes: [...payload.audio]
    })), firstRequest)
    assert.equal(payloads.length, 4, '두 자동 구간과 마지막 구간은 각각 한 번만 요청하고 실패 구간만 재시도한다')
    assert.equal(batchIds[1], payloads[3].id)
    assert.ok(payloads.every((payload) => payload.mimeType === 'audio/wav'))
    await page.waitForTimeout(1100)
    const times = await app.evaluate((_electron, offset) => JSON.parse(globalThis.__hearingWrites.at(-1).content)
      .entries.slice(offset).map((entry) => Date.parse(entry.createdAt)), firstRow)
    assert.deepEqual(times.map((time) => time - times[0]), [0, 120000, 240000], '구간 시각은 응답 도착 순서가 아닌 녹음 순서여야 한다')
  }
  console.log('two-minute automatic batches keep capture/drafts alive across case switches, preserve order, and retry only a failed batch')

  const endedRequest = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  const endedTrackCount = await page.evaluate(() => { globalThis.__endNextTrack = true; return globalThis.__stoppedTracks })
  await dictationButton.click()
  await page.waitForFunction((before) => globalThis.__stoppedTracks === before + 1, endedTrackCount)
  assert.equal(await dictationButton.getAttribute('aria-label'), '음성 받아쓰기', '준비 중 종료된 마이크가 녹음 중으로 남으면 안 된다')
  await resolveDictation(endedRequest, { ok: true, segments: [{ speaker: 'A', text: '연결 종료 전 마지막 음성', start: 0, end: 1 }] })
  await page.waitForFunction(() => document.querySelector('.hearing-message:last-child textarea')?.value === '연결 종료 전 마지막 음성')
  console.log('a microphone ending during asynchronous setup flushes its tail and releases capture')

  // Verify personal separate memo pad during diarized conversation transcription and sleep/online recovery.
  await diarizeToggle.check()
  const personalMemo = shellPanel.locator('textarea[aria-label="별도 메모"]')
  await personalMemo.waitFor({ state: 'visible' })
  const memoBeforeCount = await messages.count()
  const suspendReqIndex = await app.evaluate(() => globalThis.__hearingTranscriptions.length)
  await dictationButton.click()
  await shellPanel.locator('.hearing-dictation-btn.recording').waitFor()
  await personalMemo.focus()
  await personalMemo.fill('전사 중 내가 따로 적은 메모\n핵심 쟁점 확인 필요')
  await app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('power:suspend')
    }
  })
  await page.waitForFunction(() => document.querySelector('.hearing-dictation-btn')?.getAttribute('aria-label') === '음성 받아쓰기')
  assert.equal(await personalMemo.evaluate((el) => document.activeElement === el), true,
    '녹음이 종료되어도 별도 메모 작성 포커스를 빼앗으면 안 된다')
  assert.equal(await messages.count(), memoBeforeCount + 1, '절전 시 녹음 중인 구간을 전사 큐에 안전하게 넘겨야 한다')
  await resolveDictation(suspendReqIndex, { ok: false, retryable: true, error: '절전 복귀 후 네트워크 연결이 복구되지 않아 전사에 실패했습니다.' })
  await page.waitForFunction(() =>
    document.querySelector('.hearing-message:last-child .hearing-dictation-status')?.textContent?.includes('네트워크 연결이 복구되지 않아')
  )
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await resolveDictation(suspendReqIndex + 1, { ok: true, segments: [{ speaker: 'A', text: '절전 복귀 후 자동 재시도로 복구된 대화', start: 0, end: 2 }] })
  await page.waitForFunction(() =>
    document.querySelector('.hearing-message:last-child textarea')?.value === '절전 복귀 후 자동 재시도로 복구된 대화'
  )
  assert.equal(await personalMemo.inputValue(), '전사 중 내가 따로 적은 메모\n핵심 쟁점 확인 필요',
    '대화 전사 완료 후에도 별도 메모 내용은 그대로 유지되어야 한다')
  await page.waitForTimeout(1100)
  const memoSavedRecord = await app.evaluate(() => JSON.parse(globalThis.__hearingWrites.at(-1).content))
  assert.equal(memoSavedRecord.memo, '전사 중 내가 따로 적은 메모\n핵심 쟁점 확인 필요')
  const writesBeforeMemoReport = await app.evaluate(() => globalThis.__hearingWrites.length)
  await shellPanel.getByRole('button', { name: '보고서', exact: true }).click()
  const memoReportText = await app.evaluate(async (_electron, count) => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const found = globalThis.__hearingWrites.slice(count).findLast((write) => write.path.endsWith('.md'))
      if (found) return found.content
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return null
  }, writesBeforeMemoReport)
  assert.match(memoReportText ?? '', /## 5\. 별도 메모\n전사 중 내가 따로 적은 메모\n핵심 쟁점 확인 필요/)
  console.log('separate personal memo stays independent during diarization and sleep/online recovery auto-retries cleanly')

  await otherCase.click()
  const menu = page.locator('[data-work-side="right"] .tab-menu-trigger', {
    has: page.locator('text=▾')
  })
  await menu.click()
  const start = Date.now()
  await page
    .locator('[data-work-side="right"] .tab-menu-item[title="현재 사건의 기일 진행사항 기록"]')
    .click({ force: true })

  const panel = page.locator('.hearing-panel:visible')
  await panel.waitFor({ state: 'visible', timeout: 2_000 })
  assert.ok(Date.now() - start < 2_500, '원격 탭은 SSH 조회를 기다리지 않고 열려야 한다')
  assert.match(await panel.locator('.hearing-title').textContent(), /기일기록/)
  console.log('remote hearing tab opens without waiting for SSH')
} finally {
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
  await app.close().catch(() => {})
  await fs.rm(userData, { recursive: true, force: true })
}
