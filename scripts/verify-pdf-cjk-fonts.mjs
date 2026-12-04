// Run after npm run build. Verifies bundled pdf.js CMaps/standard fonts,
// Node-side PDF text extraction (projectDocumentText), and real Electron PdfViewer
// rendering of non-embedded Korean CIDFont PDFs (OZ Report UniKS-UCS2-H + EUC-KR BaseFont,
// and KSCms-UHC-H).
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { projectDocumentText } from '../src/main/projectAgentText.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputDir = path.join(root, 'output/playwright/pdf-cjk-fonts')

function ucs2Hex(str) {
  let hex = ''
  for (let i = 0; i < str.length; i++) {
    hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return `<${hex}>`
}

// Page 1: OZ Report Viewer style label PDF (EUC-KR BaseFont /#b1#bc#b8#b2 "굴림" and ",Bold",
//         Encoding /UniKS-UCS2-H, emb=no, uni=no, Adobe-Korea1).
// Page 2: Public agency / e-Court style PDF (Encoding /KSCms-UHC-H, HYGoThic-Medium, emb=no, uni=no).
function buildKoreanCidPdf() {
  const page1Stream = [
    'q 0 0 0 rg',
    '48 445 2 22 re f 52 445 1 22 re f 55 445 3 22 re f 60 445 1 22 re f',
    '63 445 2 22 re f 68 445 3 22 re f 73 445 1 22 re f 76 445 2 22 re f',
    'Q',
    'BT',
    `/F2 10 Tf 1 0 0 1 110 458 Tm ${ucs2Hex('등기')} Tj`,
    `/F1 9 Tf 1 0 0 1 145 458 Tm ${ucs2Hex('26/12/04')} Tj`,
    `/F1 9 Tf 1 0 0 1 200 458 Tm ${ucs2Hex('(사전접수)')} Tj`,
    `/F1 9 Tf 1 0 0 1 48 432 Tm ${ucs2Hex('18990-5150-6755')} Tj`,
    `/F1 11 Tf 1 0 0 1 48 412 Tm ${ucs2Hex('서울특별시 강서구 방화대로47길 55 301동')} Tj`,
    `/F1 11 Tf 1 0 0 1 48 396 Tm ${ucs2Hex('1201호 (방화동, 방화3단지아파트)')} Tj`,
    `/F2 12 Tf 1 0 0 1 48 376 Tm ${ucs2Hex('오병걸')} Tj`,
    `/F2 12 Tf 1 0 0 1 220 376 Tm ${ucs2Hex('07514')} Tj`,
    'ET',
    ''
  ].join('\n')

  // EUC-KR / UHC hex bytes for "전자소송" = C0FC C0DA BCD2 BCDB
  const page2Stream = [
    'BT',
    '/F3 14 Tf 1 0 0 1 60 720 Tm <C0FCC0DABCD2BCDB> Tj',
    'ET',
    ''
  ].join('\n')

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [ 3 0 R 5 0 R ] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 595 842 ] /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(page1Stream, 'latin1')} >>\nstream\n${page1Stream}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 595 842 ] /Resources << /Font << /F3 13 0 R >> >> /Contents 6 0 R >>',
    `<< /Length ${Buffer.byteLength(page2Stream, 'latin1')} >>\nstream\n${page2Stream}endstream`,
    // 7: Type0 Font (EUC-KR "굴림")
    '<< /BaseFont /#b1#bc#b8#b2 /DescendantFonts [ 9 0 R ] /Encoding /UniKS-UCS2-H /Subtype /Type0 /Type /Font >>',
    // 8: Type0 Font (EUC-KR "굴림,Bold")
    '<< /BaseFont /#b1#bc#b8#b2,Bold /DescendantFonts [ 10 0 R ] /Encoding /UniKS-UCS2-H /Subtype /Type0 /Type /Font >>',
    // 9: CIDFontType2 (굴림, non-embedded)
    '<< /BaseFont /#b1#bc#b8#b2 /CIDSystemInfo << /Ordering (Korea1) /Registry (Adobe) /Supplement 2 >> /DW 1000 /FontDescriptor 11 0 R /Subtype /CIDFontType2 /Type /Font /W [ 0 [ 500 ] 1 95 500 ] >>',
    // 10: CIDFontType2 (굴림,Bold, non-embedded)
    '<< /BaseFont /#b1#bc#b8#b2,Bold /CIDSystemInfo << /Ordering (Korea1) /Registry (Adobe) /Supplement 2 >> /DW 1000 /FontDescriptor 12 0 R /Subtype /CIDFontType2 /Type /Font /W [ 0 [ 500 ] 1 95 500 ] >>',
    // 11: FontDescriptor (굴림)
    '<< /Ascent 858 /CapHeight 714 /Descent -142 /Flags 32 /FontBBox [ 0 -142 1000 858 ] /FontName /#b1#bc#b8#b2 /ItalicAngle 0 /StemV 80 /Type /FontDescriptor >>',
    // 12: FontDescriptor (굴림,Bold)
    '<< /Ascent 858 /CapHeight 714 /Descent -142 /Flags 262176 /FontBBox [ 0 -142 1000 858 ] /FontName /#b1#bc#b8#b2,Bold /ItalicAngle 0 /StemV 120 /Type /FontDescriptor >>',
    // 13: Type0 Font (HYGoThic-Medium + KSCms-UHC-H)
    '<< /BaseFont /HYGoThic-Medium /DescendantFonts [ 14 0 R ] /Encoding /KSCms-UHC-H /Subtype /Type0 /Type /Font >>',
    // 14: CIDFontType2 (HYGoThic-Medium, non-embedded)
    '<< /BaseFont /HYGoThic-Medium /CIDSystemInfo << /Ordering (Korea1) /Registry (Adobe) /Supplement 2 >> /DW 1000 /FontDescriptor 15 0 R /Subtype /CIDFontType2 /Type /Font >>',
    // 15: FontDescriptor (HYGoThic-Medium)
    '<< /Ascent 858 /CapHeight 714 /Descent -142 /Flags 32 /FontBBox [ 0 -142 1000 858 ] /FontName /HYGoThic-Medium /ItalicAngle 0 /StemV 80 /Type /FontDescriptor >>'
  ]

  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

const EXPECTED_PAGE1_STRINGS = [
  '서울특별시 강서구 방화대로47길 55 301동',
  '1201호 (방화동, 방화3단지아파트)',
  '오병걸',
  '07514',
  '등기',
  '18990-5150-6755',
  '26/12/04',
  '(사전접수)'
]
const EXPECTED_PAGE2_STRING = '전자소송'

// 1. Verify bundled pdf.js static assets in out/renderer/pdfjs/
for (const rel of [
  'out/renderer/pdfjs/cmaps/UniKS-UCS2-H.bcmap',
  'out/renderer/pdfjs/cmaps/Adobe-Korea1-UCS2.bcmap',
  'out/renderer/pdfjs/cmaps/KSCms-UHC-H.bcmap',
  'out/renderer/pdfjs/standard_fonts/LiberationSans-Regular.ttf'
]) {
  const stat = await fs.stat(path.join(root, rel))
  assert.ok(stat.isFile() && stat.size > 0, `bundled pdf.js asset must exist: ${rel}`)
}

const pdfBuffer = buildKoreanCidPdf()

// 2. Verify main-process Node PDF text extraction (projectDocumentText)
const extracted = await projectDocumentText('/synthetic/oz-label.pdf', pdfBuffer, () => '')
for (const expected of EXPECTED_PAGE1_STRINGS) {
  assert.ok(
    extracted.text.includes(expected),
    `projectDocumentText must extract "${expected}" from UniKS-UCS2-H PDF; got:\n${extracted.text}`
  )
}
assert.ok(
  extracted.text.includes(EXPECTED_PAGE2_STRING),
  `projectDocumentText must extract "${EXPECTED_PAGE2_STRING}" from KSCms-UHC-H PDF; got:\n${extracted.text}`
)

// 3. Verify real Electron renderer PdfViewer renders Korean glyphs visibly and populates .textLayer
await fs.mkdir(outputDir, { recursive: true })
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-cjk-fonts-'))
const channels = [
  ...new Set(
    (await fs.readFile(path.join(root, 'src/preload/index.ts'), 'utf8'))
      .matchAll(/ipcRenderer\.invoke\('([^']+)'/g)
      .map((match) => match[1])
  )
]

async function electronCheck({ root, temp, outputDir, channels, pdfBase64, expectedPage1, expectedPage2 }) {
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const fs = require('node:fs')
  const path = require('node:path')
  app.setPath('userData', path.join(temp, 'profile'))
  const blockedRequests = []

  for (const channel of channels) {
    ipcMain.handle(channel, async () => {
      if (channel === 'caseManagement:get') return { ok: true, state: { generation: 'fixture', revision: 0, ui: { selectedTaskByCase: {}, focus: null, previousFocus: null, recovery: { caseId: null, seenCaseIds: [] } } } }
      if (channel === 'setup:status') return { items: [], ready: true }
      if (channel === 'settings:get' || channel === 'settings:set') return { draftsRoot: '/synthetic', pdfZoom: '100', sshProfiles: [], notificationSound: 'none', notifyDone: false }
      if (channel === 'app:info') return { platform: process.platform, version: 'CJK fixture', homeDirectory: '/synthetic' }
      if (channel === 'app:generalChatDirectory') return ''
      if (channel === 'fs:readBytes') return Uint8Array.from(Buffer.from(pdfBase64, 'base64')).buffer
      if (channel === 'fs:stat') return { ok: true, isDir: false, size: 6217, mtimeMs: 1 }
      if (['fs:list', 'fs:listPdfs', 'case:history', 'case:addHistory', 'sessions:list', 'sessions:byFolder', 'sessions:workLog'].includes(channel)) return []
      if (channel === 'sessions:byCase') return {}
      if (channel === 'sessions:transcript' || channel === 'sessions:current') return null
      if (channel === 'js:hasToken') return false
      if (channel === 'js:tokenStatus' || channel === 'dictation:keyStatus') return 'missing'
      if (channel === 'js:listCases') return { ok: true, cases: [] }
      if (channel === 'js:hearingSummary') return { ok: true, summary: { todayCount: 0, weekCount: 0 } }
      if (channel === 'js:upcomingHearings') return { ok: true, hearings: [], complete: true }
      if (channel.startsWith('case:get')) return undefined
      if (channel.startsWith('todo:')) return { ok: true, todos: [] }
      return { ok: true }
    })
  }

  await app.whenReady()
  session.defaultSession.webRequest.onBeforeRequest((request, callback) => {
    const blocked = !/^(file|data|blob):/.test(request.url)
    if (blocked) blockedRequests.push(request.url)
    callback({ cancel: blocked })
  })

  const win = new BrowserWindow({
    width: 1280,
    height: 960,
    show: false,
    webPreferences: {
      preload: path.join(root, 'out/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })

  const consoleMessages = []
  win.webContents.on('console-message', (event) => {
    consoleMessages.push({ level: event.level, message: event.message })
  })

  const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))
  const run = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`)
  const wait = async (condition, label) => {
    for (let i = 0; i < 200; i++) {
      if (await run(`return (${condition})`)) return
      await pause()
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }

  await win.loadFile(path.join(root, 'out/renderer/index.html'))
  await wait('document.querySelector("#root")?.children.length > 0', 'app mounted')

  win.webContents.send('tabs:receive', {
    kind: 'document',
    tab: {
      id: 'cjk-label-pdf',
      kind: 'pdf',
      path: '/synthetic/20261204_등기 주소라벨(오병걸, 2x8 4번).pdf',
      title: '20261204_등기 주소라벨(오병걸, 2x8 4번).pdf',
      side: 'left'
    }
  })

  await wait('document.querySelectorAll(".textLayer[data-pdf-page=\\"1\\"] span").length > 0', 'page 1 textLayer rendered')
  await pause(250)

  const page1 = await run(`
    const spans = [...document.querySelectorAll('.textLayer[data-pdf-page="1"] span')];
    const text = spans.map((s) => s.textContent || '').join(' ');
    const canvas = document.querySelector('.pdf-page canvas');
    const ctx = canvas.getContext('2d');
    const { width, height } = canvas;
    const data = ctx.getImageData(0, 0, width, height).data;
    // Count dark pixels in the text region (right of barcode / lower address block).
    // Barcode is at PDF x=[48..78], y=[445..467] (top-down y ~ 375..397pt out of 842pt).
    // Address & name text is below y=435pt (top-down y > 407pt, i.e. > 48% of page height).
    let textBlockDark = 0;
    const startY = Math.floor(height * 0.48);
    const endY = Math.floor(height * 0.62);
    for (let y = startY; y < endY; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if (data[idx + 3] > 0 && (data[idx] < 180 || data[idx + 1] < 180 || data[idx + 2] < 180)) {
          textBlockDark++;
        }
      }
    }
    return { text, width, height, textBlockDark, canvasPng: canvas.toDataURL('image/png') };
  `)

  fs.writeFileSync(
    path.join(outputDir, 'oz-label-canvas.png'),
    Buffer.from(page1.canvasPng.split(',')[1], 'base64')
  )
  fs.writeFileSync(path.join(outputDir, 'oz-label-viewer.png'), (await win.webContents.capturePage()).toPNG())

  for (const expected of expectedPage1) {
    if (!page1.text.includes(expected)) {
      throw new Error(`Page 1 textLayer missing "${expected}"; got: ${page1.text}`)
    }
  }
  if (page1.textBlockDark < 200) {
    throw new Error(`Page 1 canvas text block rendered too few dark pixels (${page1.textBlockDark}); glyphs may be invisible`)
  }

  // Navigate to page 2 (KSCms-UHC-H + OffscreenCanvas prefetch path)
  await run(`document.querySelector('.pdf-toolbar [title="다음 페이지"]').click()`)
  await wait('document.querySelectorAll(".textLayer[data-pdf-page=\\"2\\"] span").length > 0', 'page 2 textLayer rendered')
  await pause(200)

  const page2 = await run(`
    const spans = [...document.querySelectorAll('.textLayer[data-pdf-page="2"] span')];
    const text = spans.map((s) => s.textContent || '').join(' ');
    const canvas = document.querySelector('.pdf-page canvas');
    const ctx = canvas.getContext('2d');
    const { width, height } = canvas;
    const data = ctx.getImageData(0, 0, width, height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0 && (data[i] < 180 || data[i + 1] < 180 || data[i + 2] < 180)) dark++;
    }
    return { text, dark };
  `)

  if (!page2.text.includes(expectedPage2)) {
    throw new Error(`Page 2 textLayer missing "${expectedPage2}"; got: ${page2.text}`)
  }
  if (page2.dark < 100) {
    throw new Error(`Page 2 canvas rendered too few dark pixels (${page2.dark})`)
  }

  const cmapWarnings = consoleMessages.filter((m) => /cMapUrl|cMapPacked|Unable to load .*CMap/i.test(m.message))
  if (cmapWarnings.length > 0) {
    throw new Error(`Unexpected CMap warnings/errors: ${JSON.stringify(cmapWarnings)}`)
  }
  if (blockedRequests.length > 0) {
    throw new Error(`Unexpected external network requests: ${JSON.stringify(blockedRequests)}`)
  }

  console.log(
    JSON.stringify({
      ok: true,
      page1TextBlockDark: page1.textBlockDark,
      page2Dark: page2.dark,
      canvasSize: `${page1.width}x${page1.height}`
    })
  )
  app.quit()
}

const runnerScript = path.join(temp, 'runner.cjs')
await fs.writeFile(
  runnerScript,
  `(${electronCheck.toString()})(${JSON.stringify({
    root,
    temp,
    outputDir,
    channels,
    pdfBase64: pdfBuffer.toString('base64'),
    expectedPage1: EXPECTED_PAGE1_STRINGS,
    expectedPage2: EXPECTED_PAGE2_STRING
  })}).catch((err) => { console.error(err); process.exit(1) })\n`
)

const electronBin = path.join(root, 'node_modules/.bin/electron')
const child = spawn(electronBin, [runnerScript], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
})
const exitCode = await new Promise((resolve) => child.on('exit', resolve))
await fs.rm(temp, { recursive: true, force: true })
assert.equal(exitCode, 0, 'Electron CJK PDF verification must exit 0')
console.log('PDF CJK fonts: bundled CMaps/standard_fonts, Node extraction, and Electron PdfViewer canvas/textLayer rendering passed')
