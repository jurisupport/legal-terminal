import assert from 'node:assert/strict'
import { test } from 'node:test'
import { speechChunks, speechLimit, speechTimeline, speechWords, speechWordAt, speechWordTimes } from '../src/shared/readAloud.ts'
import { synthesizeSpeech } from '../src/main/geminiSpeech.ts'

test('Korean clauses, long documents and surrogate pairs stay in order', () => {
  assert.deepEqual(speechChunks(' \n\t '), [])
  const sentence = '계약 내용을 확인한 뒤 서명합니다. '
  const long = sentence.repeat(160) + '가'.repeat(139) + '📑'.repeat(500)
  const chunks = speechChunks(long)
  assert.ok(chunks.length > 4)
  assert.ok(chunks[0].length <= 140 && chunks[0].endsWith('.'))
  assert.ok(chunks.every(chunk => chunk.length <= speechLimit && chunk.isWellFormed()))
  assert.equal(chunks.join('').replaceAll(' ', ''), long.replaceAll(' ', ''))
  const unbroken = '나'.repeat(139) + '📑'.repeat(750)
  assert.equal(speechChunks(unbroken).join(''), unbroken)
})

test('Gemini uses only the requested text, stateless WAV, correct voice and a header key', async t => {
  const request = { text: '첫 문장을 읽어 주세요.', voice: 'Charon' }
  const signal = new AbortController().signal
  const wav = Buffer.alloc(128)
  wav.write('RIFF')
  wav.write('WAVE', 8)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    steps: [{ type: 'model_output', content: [{ type: 'audio', data: wav.toString('base64') }] }]
  }))
  for (const invalid of [{ text: '' }, { text: '가'.repeat(481) }, { voice: 'unknown' }]) {
    assert.ok((await synthesizeSpeech({ ...request, ...invalid }, 'fixture-key', signal)).error)
  }
  assert.ok((await synthesizeSpeech(request, undefined, signal)).error)
  assert.equal(fetch.mock.callCount(), 0)
  const result = await synthesizeSpeech(request, 'fixture-key', signal)
  assert.deepEqual(Buffer.from(result.audio), wav)
  const [url, options] = fetch.mock.calls[0].arguments
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
  assert.equal(options.headers['x-goog-api-key'], 'fixture-key')
  const body = JSON.parse(options.body)
  assert.equal(body.store, false)
  assert.equal(body.model, 'gemini-3.8-flash-tts')
  assert.equal(body.input[0].content[0].text, request.text)
  assert.equal(body.generation_config.speech_config[0].voice, 'Charon')
  assert.equal(body.response_format.mime_type, 'audio/wav')
  assert.ok(!options.body.includes('fixture-key'))
})

test('Failure, malformed audio and cancellation do not leak service data', async t => {
  const control = new AbortController()
  const send = () => synthesizeSpeech({ text: '본문', voice: 'Kore' }, 'key', control.signal)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('sensitive', { status: 429 }))
  const result = await send()
  assert.match(result.error, /한도/)
  assert.doesNotMatch(result.error, /sensitive/)
  fetch.mock.mockImplementation(async () => Response.json({ steps: [{ type: 'model_output', content: [{ type: 'audio', data: 'bad' }] }] }))
  assert.match((await send()).error, /음성/)
  fetch.mock.mockImplementation((_, { signal }) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(new Error('sensitive')), { once: true })))
  const pending = send()
  control.abort()
  assert.match((await pending).error, /중지/)
})

test('document timeline uses estimates only until WAV durations arrive and crosses boundaries', () => {
  const chunks = ['가'.repeat(100), '나'.repeat(200), '다'.repeat(50)]
  const partial = speechTimeline(chunks, [20, undefined, 10])
  assert.equal(partial.estimated, true)
  assert.equal(partial.total, 70)
  assert.deepEqual(partial.locate(40), { index: 1, fraction: 0.5 })
  const ready = speechTimeline(chunks, [20, 30, 12])
  assert.equal(ready.estimated, false)
  assert.equal(ready.total, 62)
  assert.deepEqual(ready.locate(-10), { index: 0, fraction: 0 })
  assert.deepEqual(ready.locate(20), { index: 1, fraction: 0 })
  assert.deepEqual(ready.locate(35), { index: 1, fraction: 0.5 })
  assert.deepEqual(ready.locate(90), { index: 2, fraction: 1 })
})

test('speech highlighting follows voiced frames, not leading silence or a long pause', () => {
  const pcm = new Float32Array(4000)
  pcm.fill(0.5, 400, 1400)
  pcm.fill(0.5, 2600, 3600)
  assert.deepEqual(speechWordTimes('계약 체결. 대금 지급', pcm, 1000), [0.4, 0.9, 2.6, 3.1])
  assert.deepEqual(speechWordTimes('하나 둘', new Float32Array(3000), 1000), [0, 2])
  const text = '첫째, 다음. ' + '가'.repeat(11) + '📑' + '나'.repeat(44)
  const words = speechWords(text).map(w => text.slice(w.from, w.to))
  assert.ok(words.every(w => w.isWellFormed() && Array.from(w).length <= 12))
  assert.equal(words.join(''), text.replaceAll(' ', ''))
})

test('CodeMirror tracks the selected occurrence, scrolls only near an edge and clears on edit', async () => {
  const { EditorState } = await import('@codemirror/state')
  const { speechFollow, speechHighlightField } = await import('../src/renderer/src/speechFollow.ts')
  const prefix = '계약 체결\n'.repeat(500)
  const doc = prefix + '**계약** 체결'
  let state = EditorState.create({ doc, selection: { anchor: prefix.length, head: doc.length }, extensions: [speechHighlightField] })
  let visible = false, scrolls = 0
  const editor = {
    get state() { return state },
    dom: { isConnected: true },
    scrollDOM: { clientHeight: 300, getBoundingClientRect: () => ({ top: 0, bottom: 300, height: 300 }) },
    coordsAtPos: () => visible ? { top: 80, bottom: 100 } : null,
    dispatch(spec) {
      scrolls += spec.effects.length - 1
      state = state.update(spec).state
    }
  }
  const mark = () => {
    const iter = state.field(speechHighlightField).iter()
    return iter.value ? [iter.from, iter.to] : null
  }
  const follow = speechFollow(['계약 체결'], { editor, selected: true })
  follow(0, 0)
  assert.deepEqual(mark(), [prefix.length + 2, prefix.length + 4])
  assert.equal(scrolls, 1)
  visible = true
  follow(0, 1)
  assert.deepEqual(mark(), [doc.length - 2, doc.length])
  assert.equal(scrolls, 1)
  assert.equal(state.doc.toString(), doc)
  assert.equal(state.selection.main.from, prefix.length)
  follow(-1, -1)
  assert.equal(mark(), null)
  follow(0, 0)
  state = state.update({ changes: { from: 0, insert: '수정' } }).state
  follow(0, 1)
  assert.equal(mark(), null)
})

test('DOM follow stays within the selected copy and scrolls down, back, then clears', async t => {
  const { speechFollow } = await import('../src/renderer/src/speechFollow.ts')
  const highlights = new Map()
  const pane = { clientHeight: 200, clientWidth: 400, scrollHeight: 1500, scrollWidth: 400, scrollTop: 0, scrollLeft: 0,
    closest: () => null, getBoundingClientRect: () => ({ top: 0, left: 0 }) }
  const doc = {
    scrollingElement: pane, defaultView: { CSS: { highlights } },
    createTreeWalker: () => ({ nextNode: () => null }),
    createRange: () => ({
      setStart(node, offset) { this.startContainer = node; this.start = offset },
      setEnd(node, offset) { this.end = offset },
      getBoundingClientRect() {
        return { top: (this.start === 6 ? 20 : 1100) - pane.scrollTop, left: 0, width: 30, height: 20 }
      }
    })
  }
  const node = { nodeType: 3, isConnected: true, ownerDocument: doc, parentElement: pane, length: 11,
    substringData: (from, size) => '계약 체결 계약 체결'.slice(from, from + size) }
  const saved = ['Node', 'NodeFilter', 'Highlight'].map(key => [key, globalThis[key]])
  t.after(() => { for (const [key, value] of saved) value === undefined ? delete globalThis[key] : globalThis[key] = value })
  globalThis.Node = { TEXT_NODE: 3 }
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  globalThis.Highlight = class { constructor(range) { this.range = range } }
  const follow = speechFollow(['계약', '체결'], { commonAncestorContainer: node, startContainer: node,
    startOffset: 6, endContainer: node, endOffset: 11, intersectsNode: () => true })
  follow(0, 0)
  assert.equal(highlights.get('speech-word').range.start, 6)
  assert.equal(pane.scrollTop, 0)
  follow(1, 0)
  assert.equal(highlights.get('speech-word').range.end, 11)
  assert.ok(pane.scrollTop > 1000)
  follow(0, 0)
  assert.ok(pane.scrollTop < 20)
  follow(-1, -1)
  assert.equal(highlights.size, 0)
})

test('a sentence starts after its real pause even when adjacent sentences run at different speeds', () => {
  const pcm = new Float32Array(5000)
  pcm.fill(0.5, 200, 1400)
  pcm.fill(0.5, 2200, 4600)
  const source = '계약 체결. 대금 지급.'
  const times = speechWordTimes(source, pcm, 1000)
  assert.deepEqual(times, [0.2, 0.8, 2.2, 3.4])
  assert.deepEqual(speechWordTimes(source, pcm.reverse(), 1000), [0.4, 1.6, 3.6, 4.2])
  assert.equal(speechWordAt(times, 0.19), -1)
  assert.equal(speechWordAt(times, 2.19), 1)
  assert.equal(speechWordAt(times, 2.2), 2)
  assert.equal(speechWordAt(times, 3.7), 3)
  assert.equal(speechWordAt(times, 0.3), 0)
})

test('sentence anchors ignore extra breaths and allow missing punctuation pauses', () => {
  const pcm = new Float32Array(6800)
  pcm.fill(0.5, 0, 700)
  pcm.fill(0.5, 900, 1600)
  pcm.fill(0.5, 2300, 4900)
  pcm.fill(0.5, 5400, 6800)
  const times = speechWordTimes('계약 체결. 대금, 지급. 소유 이전.', pcm, 1000)
  assert.equal(times[2], 2.3)
  assert.equal(times[4], 5.4)
  assert.ok(times.every((t, i) => i === 0 || t > times[i - 1]))
  assert.equal(speechWordTimes('의무 이행 합의 완료', pcm.subarray(0, 1600), 1000)[2], 0.9)
})

test('Korean amounts, article numbers and percentages reflect spoken length', () => {
  const pcm = new Float32Array(3500).fill(0.5)
  assert.equal(speechWordTimes('100,000,000원 지급한다.', pcm, 1000)[1], 1.5)
  assert.equal(speechWordTimes('100000000원 지급한다.', pcm, 1000)[1], 1.5)
  for (const [written, spoken] of [['제123조', '제백이십삼조'], ['5%', '오퍼센트'], ['3.5%', '삼점오퍼센트'],
    ['1,000,000,000원', '십억원'], ['2026년', '이천이십육년']]) {
    assert.deepEqual(speechWordTimes(written + ' 적용', pcm, 1000), speechWordTimes(spoken + ' 적용', pcm, 1000))
  }
})
