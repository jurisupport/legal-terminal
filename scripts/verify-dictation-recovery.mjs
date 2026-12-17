import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import * as dictationTypes from '../src/shared/dictation.ts'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const userData = await fs.mkdtemp(path.join(tmpdir(), 'dictation-recovery-'))
const directory = path.join(userData, 'dictation-recovery')
const source = await fs.readFile(new URL('../src/main/dictationRecovery.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText
let calls = []
let response = async () => ({ ok: true, text: '보존된 전사 결과', corrected: false })
function load() {
  const api = {}
  runInNewContext(compiled, {
    exports: api, Buffer, Uint8Array, Error, AbortController,
    require: (name) => {
      if (name === '../shared/dictation') return dictationTypes
      if (name === 'electron') return { app: { getPath: (key) => { assert.equal(key, 'userData'); return userData } } }
      if (name === 'crypto') return crypto
      if (name === 'fs/promises') return fs
      if (name === 'path') return path
      if (name === './dictation') return { transcribe: async (input, signal) => { calls.push(input); return response(input, signal) } }
      throw new Error(`Unexpected import: ${name}`)
    }
  })
  return api
}
function backup(id = 'entry-one', patch = {}) {
  return {
    id, recordId: 'record-one', caseKey: 'case-one', recordPath: '/original/hearing.json',
    recordJson: JSON.stringify({ id: 'record-one', entries: [{ id, text: '', dictation: { status: 'transcribing' } }] }),
    selection: { value: '기존 내용', start: 2, end: 3, message: '' }, startedAt: 100,
    input: { audio: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/webm', diarize: true }, ...patch
  }
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

try {
  let api = load()
  assert.deepEqual(plain(await api.listDictationBackups({ caseKey: 'case-one' })), [])
  const original = backup()
  await api.saveDictationBackup(original)
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(path.join(directory, 'entry-one.json'))).mode & 0o777, 0o600)
  }

  // Discard all module state: stopped audio and its hearing snapshot must still recover.
  api = load()
  let listed = await api.listDictationBackups({ caseKey: 'case-one' })
  assert.equal(listed.length, 1)
  assert.deepEqual(plain(listed[0]), plain(original))
  assert.deepEqual([...listed[0].input.audio], [1, 2, 3, 4])
  await api.saveDictationBackup(backup('entry-other', { caseKey: 'case-other' }))
  assert.deepEqual(plain((await api.listDictationBackups({ caseKey: 'case-one' })).map(({ id }) => id)), ['entry-one'])
  assert.deepEqual(plain((await api.listDictationBackups({ caseKey: 'case-other' })).map(({ id }) => id)), ['entry-other'])

  // Retry metadata may improve after a preceding queued recording resolves; original audio cannot change.
  const updated = {
    ...original.input, backupId: original.id, audio: new Uint8Array([99]), mimeType: 'bad/new-type',
    context: { caseNumber: '2026가단123', participants: [{ id: 'judge', label: '재판부' }] },
    knownSpeakers: [{ name: 'speaker_0', audio: new Uint8Array([10, 11]), participantId: 'judge' }],
    geminiApiKey: 'never-store-this-secret', openaiApiKey: 'never-store-this-secret'
  }
  response = async () => ({ ok: false, error: 'network unavailable' })
  assert.equal((await api.transcribeWithBackup(updated)).ok, false)
  assert.deepEqual([...calls.at(-1).audio], [1, 2, 3, 4])
  assert.equal(calls.at(-1).mimeType, 'audio/webm')
  assert.equal(calls.at(-1).provider, 'openai', 'Legacy recordings keep the original service')
  api = load()
  listed = await api.listDictationBackups({ caseKey: 'case-one' })
  assert.deepEqual(plain(listed[0].input.context), plain(updated.context))
  assert.deepEqual([...listed[0].input.knownSpeakers[0].audio], [10, 11])
  assert.equal((await fs.readFile(path.join(directory, 'entry-one.json'), 'utf8')).includes('never-store-this-secret'), false)

  response = async () => { throw new Error('connection reset') }
  await assert.rejects(api.transcribeWithBackup(updated), /connection reset/)
  assert.equal((await api.listDictationBackups({ caseKey: 'case-one' })).length, 1)

  const entered = deferred()
  const finish = deferred()
  response = async () => { entered.resolve(); return finish.promise }
  const count = calls.length
  const first = api.transcribeWithBackup(updated)
  const second = api.transcribeWithBackup(updated)
  await entered.promise
  assert.equal(calls.length, count + 1, 'Concurrent retries share one HTTP request')
  const success = { ok: true, text: '긴 전사의 완성본', corrected: false,
    segments: [{ speaker: 'speaker_0', text: '긴 전사의 완성본', start: 0, end: 2, participantId: 'judge', participantSource: 'voice' }] }
  finish.resolve(success)
  assert.deepEqual(plain(await first), success)
  assert.deepEqual(plain(await second), success)
  api = load()
  const cachedCalls = calls.length
  await api.saveDictationBackup(backup('entry-one', { input: { audio: new Uint8Array([99]), mimeType: 'audio/ogg' } }))
  assert.deepEqual(plain(await api.transcribeWithBackup(updated)), success)
  assert.equal(calls.length, cachedCalls, 'Success survives reload and idempotent save without a second HTTP request')

  // A removed recording must not be recreated by a late network response.
  await api.saveDictationBackup(backup('entry-remove'))
  const removingEntered = deferred()
  const removingFinish = deferred()
  let removingSignal
  response = async (_input, signal) => { removingSignal = signal; removingEntered.resolve(); return removingFinish.promise }
  const removed = api.transcribeWithBackup({ ...original.input, backupId: 'entry-remove' })
  await removingEntered.promise
  await api.removeDictationBackup('entry-remove')
  assert.equal(removingSignal.aborted, true, 'Deletion cancels active requests and their automatic retries')
  removingFinish.resolve(success)
  await removed
  await assert.rejects(fs.stat(path.join(directory, 'entry-remove.json')), { code: 'ENOENT' })
  await assert.rejects(api.transcribeWithBackup({ ...original.input, backupId: 'entry-remove' }), /복구 음성이 없습니다/)

  await api.saveDictationBackup(backup('entry-fallback', { caseKey: 'fallback-case' }))
  response = async () => ({ ok: true, text: '화자 없이 복구한 전사', corrected: false, fallback: 'whisper-1' })
  const fallbackInput = { ...original.input, backupId: 'entry-fallback' }
  const fallbackResult = plain(await api.transcribeWithBackup(fallbackInput))
  api = load()
  const fallbackCalls = calls.length
  assert.deepEqual(plain(await api.transcribeWithBackup(fallbackInput)), fallbackResult)
  assert.equal(fallbackResult.fallback, 'whisper-1')
  assert.equal(calls.length, fallbackCalls, 'Cached fallback retains its provenance without another API call')
  await api.removeDictationBackup('entry-fallback')

  for (const speakerLimit of [0, 1.5, '2', 13]) {
    await assert.rejects(api.saveDictationBackup(backup('entry-invalid', {
      input: { ...original.input, provider: 'gemini', speakerLimit }
    })), /올바르지/)
  }
  const geminiBackup = backup('entry-gemini', { caseKey: 'gemini-case',
    input: { ...original.input, provider: 'gemini', speakerLimit: 2 } })
  await api.saveDictationBackup(geminiBackup)
  const geminiRetry = { ...updated, provider: 'openai', speakerLimit: 3, backupId: geminiBackup.id,
    knownSpeakers: [{ ...updated.knownSpeakers[0], entryId: 'previous-segment-2' }] }
  response = async () => ({ ok: true, text: '화자 없는 대화', corrected: false, fallback: 'gemini-4-hydrogen' })
  const geminiResult = await api.transcribeWithBackup(geminiRetry)
  assert.equal(calls.at(-1).provider, 'gemini', 'Retry must not redirect saved audio')
  assert.equal(calls.at(-1).speakerLimit, 2, 'A retry retains the original speaker cap')
  api = load()
  const [persisted] = await api.listDictationBackups({ caseKey: 'gemini-case' })
  assert.equal(persisted.input.knownSpeakers[0].entryId, 'previous-segment-2')
  assert.equal(persisted.input.speakerLimit, 2)
  const beforeRecovery = calls.length
  assert.deepEqual(plain(await api.transcribeWithBackup(geminiRetry)), plain(geminiResult))
  assert.equal(calls.length, beforeRecovery)
  await api.removeDictationBackup(geminiBackup.id)

  for (const id of ['', '../escape', '/tmp/escape', 'entry.json', 'entry\\escape', 'a'.repeat(129)]) {
    await assert.rejects(api.saveDictationBackup(backup(id)), /올바르지/)
    await assert.rejects(api.removeDictationBackup(id), /올바르지/)
    await assert.rejects(api.transcribeWithBackup({ ...original.input, backupId: id }), /올바르지/)
  }
  for (const patch of [
    { recordJson: 'broken json' }, { recordId: 'different-record' }, { caseKey: '' }, { startedAt: -1 },
    { selection: { ...original.selection, end: 999 } },
    { input: { ...original.input, provider: 'unknown' } },
    { input: { ...original.input, audio: new Uint8Array() } },
    { input: { ...original.input, audio: new Uint8Array(25 * 1024 * 1024 + 1) } },
    { recordJson: 'x'.repeat(8 * 1024 * 1024 + 1) }
  ]) await assert.rejects(api.saveDictationBackup(backup('entry-invalid', patch)))
  await assert.rejects(api.saveDictationBackup(backup('entry-one', { caseKey: 'different-case' })), /올바르지/)

  await fs.writeFile(path.join(directory, 'entry-damaged.json'), '{broken')
  const outside = path.join(userData, 'unrelated.json')
  await fs.writeFile(outside, 'do not modify')
  try { await fs.symlink(outside, path.join(directory, 'entry-link.json'), 'file') }
  catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    console.log('Windows symlink permission unavailable; symlink filesystem check runs on macOS')
  }
  api = load()
  listed = await api.listDictationBackups({ caseKey: 'case-one' })
  assert.equal(listed.length, 1, 'One corrupt or symlinked entry must not hide valid backups')
  assert.equal(await fs.readFile(path.join(directory, 'entry-damaged.json'), 'utf8'), '{broken')
  assert.equal(await fs.readFile(outside, 'utf8'), 'do not modify')
  assert.deepEqual(plain(await api.transcribeWithBackup(updated)), success)
  await api.removeDictationBackup('entry-one')
  await api.removeDictationBackup('entry-one')
  assert.equal((await api.listDictationBackups({ caseKey: 'case-one' })).length, 0)
  assert.equal((await api.listDictationBackups({ caseKey: 'case-other' })).length, 1)

  response = async () => ({ ok: false, error: 'direct API result' })
  const directCalls = calls.length
  assert.equal((await api.transcribeWithBackup(original.input)).error, 'direct API result')
  assert.equal(calls.length, directCalls + 1, 'Callers without backupId retain the original transcription path')
  assert.equal((await fs.readdir(directory)).some((name) => name.endsWith('.tmp')), false)
  // Capture a short stream, then kill the app before stop, including a torn last sample.
  const owner = new EventEmitter()
  owner.isDestroyed = () => false
  const wavSecond = Buffer.alloc(32044)
  wavSecond.write('RIFF')
  wavSecond.write('WAVEfmt ', 8)
  wavSecond.write('data', 36)
  for (const [offset, value] of [[4, 32036], [16, 16], [24, 16000], [28, 32000], [40, 32000]]) wavSecond.writeUInt32LE(value, offset)
  for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wavSecond.writeUInt16LE(value, offset)
  function tick(id, offset) {
    const audio = Buffer.from(wavSecond)
    audio.fill(offset + 1, 44)
    const metadata = backup(id, { caseKey: 'crash', input: { mimeType: 'audio/wav', provider: 'gemini', diarize: true } })
    return { id, offset, audio, ...(offset ? {} : { metadata }) }
  }
  const crash = 'capture-crash'
  await Promise.all([0, 1, 2].map(offset => api.appendDictationCheckpoint(tick(crash, offset), owner)))
  const journal = path.join(directory, crash + '.part')
  if (process.platform !== 'win32') assert.equal((await fs.stat(journal)).mode & 0o777, 0o600)
  assert.equal((await api.listDictationBackups({ caseKey: 'crash' })).length, 0, 'Live journal is never transcribed')
  await assert.rejects(api.appendDictationCheckpoint(tick(crash, 4), owner))
  await assert.rejects(api.appendDictationCheckpoint(tick(crash, 2), owner))
  await assert.rejects(api.appendDictationCheckpoint(tick('../escape', 0), owner))
  await assert.rejects(api.appendDictationCheckpoint({ ...tick('bad', 0), audio: new Uint8Array(32044) }, owner))
  await fs.appendFile(journal, Buffer.from([4, 4, 4]))
  api = load()
  response = async () => success
  const beforeRestart = calls.length
  await Promise.all([api.resumeInterruptedDictations(), api.listDictationBackups({ caseKey: 'crash' })])
  const [restored] = await api.listDictationBackups({ caseKey: 'crash' })
  assert.equal(restored.id, crash)
  assert.equal(restored.autoRecover, true)
  const wav = Buffer.from(restored.input.audio)
  assert.equal(wav.readUInt32LE(4), wav.length - 8)
  assert.equal(wav.readUInt32LE(40), 96002)
  assert.deepEqual(wav.subarray(44), Buffer.concat([1, 2, 3].map(value => Buffer.alloc(32000, value)).concat([Buffer.from([4, 4])])))
  assert.equal(calls.length, beforeRestart + 1)
  assert.equal(calls.at(-1).provider, 'gemini')
  assert.deepEqual(Buffer.from(calls.at(-1).audio), wav)
  api = load()
  await api.resumeInterruptedDictations()
  assert.equal(calls.length, beforeRestart + 1, 'Restart reuses the cached transcript')
  await assert.rejects(fs.stat(journal), { code: 'ENOENT' })
  await api.removeDictationBackup(crash)

  const normal = 'capture-normal'
  await api.appendDictationCheckpoint(tick(normal, 0), owner)
  const full = backup(normal, { caseKey: 'crash', autoRecover: true })
  const pendingWrite = api.appendDictationCheckpoint(tick(normal, 1), owner)
  await api.saveDictationBackup(full)
  await pendingWrite
  await assert.rejects(fs.stat(path.join(directory, normal + '.part')), { code: 'ENOENT' })
  assert.deepEqual(plain(await api.listDictationBackups({ caseKey: 'crash' })), [plain(full)])
  await api.removeDictationBackup(normal)
  await api.appendDictationCheckpoint(tick('capture-reload', 0), owner)
  owner.emit('render-process-gone')
  assert.equal((await api.listDictationBackups({ caseKey: 'crash' }))[0].input.audio.length, 32044)
  await api.removeDictationBackup('capture-reload')
  console.log('1s journal: ordered append, torn write, crash, cached restart, final WAV and renderer reload passed')
  // Reproduce closing the lid at 3:59.5 with the production worklet, filesystem and recovery code.
  const worklet = await fs.readFile(new URL('../src/renderer/src/hearing/dictationRecorder.worklet.js', import.meta.url), 'utf8')
  let Recorder
  const writes = []
  const expected = Buffer.alloc(239 * 32000)
  const input = new Float32Array(16000)
  function deliver(data) {
    const id = 'capture-test-' + data.startSeconds
    const metadata = backup(id, { caseKey: 'long', startedAt: data.startSeconds * 1000, autoRecover: true,
      input: { mimeType: 'audio/wav', provider: 'gemini' } })
    if (data.checkpoint) writes.push(api.appendDictationCheckpoint({ id, audio: data.audio, offset: data.offset,
      metadata: data.offset ? undefined : metadata }, owner))
    else writes.push(api.saveDictationBackup({ ...metadata, input: { ...metadata.input, audio: data.audio } }))
  }
  runInNewContext(worklet, {
    sampleRate: 16000,
    AudioWorkletProcessor: class {
      port = { postMessage: (data, transfer) => deliver(structuredClone(data, { transfer })) }
    },
    registerProcessor: (_, value) => { Recorder = value }
  })
  const processor = new Recorder({ processorOptions: { segmentFrames: 120 * 16000, checkpoints: true } })
  for (let second = 0; second < 240; second++) {
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin(i * (second + 1) / 3000) / 2
      if (second < 239) expected.writeInt16LE(Math.round(input[i] * (input[i] < 0 ? 32768 : 32767)), second * 32000 + i * 2)
    }
    processor.process([[second === 239 ? input.subarray(0, 8000) : input]])
  }
  await Promise.all(writes)
  api = load() // no stop message, no suspend notification
  const recovered = await api.listDictationBackups({ caseKey: 'long' })
  assert.deepEqual(plain(recovered.map(b => (b.input.audio.length - 44) / 32000)), [120, 119])
  assert.ok(Buffer.concat(recovered.map(b => b.input.audio.subarray(44))).equals(expected),
    'Every sample through the last saved second must survive once, in order')
  for (const entry of recovered) await api.removeDictationBackup(entry.id)
  console.log('239.5s hard stop: 120s + 119s recovered without gaps or duplicates')
  console.log('dictation recovery: durable audio/result, reload, retry, concurrency, isolation, removal and corruption checks passed')
} finally {
  await fs.rm(userData, { recursive: true, force: true })
}
