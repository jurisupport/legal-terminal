import assert from 'node:assert/strict'
import { test } from 'node:test'
import { speechChunks, speechLimit, speechTimeline } from '../src/shared/readAloud.ts'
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
