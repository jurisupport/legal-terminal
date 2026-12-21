import assert from 'node:assert/strict'
import * as dictationTypes from '../src/shared/dictation.ts'
import { applySpeakerChecks, SpeakerReview } from '../src/renderer/src/hearing/speakerReview.ts'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as geminiDictation from '../src/main/geminiDictation.ts'
import { shouldUseDictationCorrection } from '../src/main/dictationGuard.ts'
import { shouldKeepPendingRecord } from '../src/renderer/src/hearing/loadPolicy.ts'

// Exercise the real transcription path without Electron, stored secrets, or network access.
const source = readFileSync(new URL('../src/main/dictation.ts', import.meta.url), 'utf8')
const api = {}
const settings = { dictationProvider: 'openai', openaiApiKeyEnc: 'v1:dGVzdC1rZXk=' }
let responses = []
let requests = []
let timer
let delays = []
let onDelay
runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, {
  exports: api,
  require: (name) => {
    if (name === '../shared/dictation') return dictationTypes
    if (name === 'electron') return { safeStorage: { isEncryptionAvailable: () => true, encryptString: (value) => Buffer.from(value), decryptString: (value) => value.toString() } }
    if (name === './settings') return { getSettings: async () => settings, setSettings: async (patch) => Object.assign(settings, patch) }
    if (name === './geminiDictation') return geminiDictation
    if (name === './dictationGuard') return { shouldUseDictationCorrection }
    throw new Error(`Unexpected import: ${name}`)
  },
  Buffer, Uint8Array, Blob, FormData, AbortController, Error,
  setTimeout: (callback, delay) => {
    if (delay <= 30_000) { delays.push(delay); onDelay?.(); queueMicrotask(callback); return {} }
    timer = { callback, delay }; return timer
  },
  clearTimeout: () => {},
  fetch: async (url, options) => {
    requests.push({ url, ...options, timeout: timer.delay })
    const next = responses.shift()
    assert.ok(next, 'Unexpected API request')
    if (typeof next === 'function') return next(options)
    return new Response(next.body, { status: next.status ?? 200, headers: next.headers })
  }
})

const input = { audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', diarize: true }
const segments = [
  { speaker: 'A', text: '다음 기일은 9월 12일입니다.', start: 0, end: 2.5 },
  { speaker: 'B', text: '출석하겠습니다.', start: 2, end: 4 },
  { speaker: 'A', text: '네.', start: 5, end: 5.5 }
]
async function transcribe(reply, patch = {}, fallbackResponses = []) {
  requests = []
  responses = [{ body: JSON.stringify(reply) }, ...fallbackResponses]
  return api.transcribe({ ...input, ...patch })
}

let result = await transcribe({ segments })
assert.equal(result.ok, true)
assert.deepEqual(JSON.parse(JSON.stringify(result.segments)), segments)
assert.equal(result.text, segments.map((segment) => segment.text).join('\n'))
assert.equal(result.corrected, false)
assert.equal(requests.length, 1, 'Diarization must not apply text-only correction')
const request = requests[0]
assert.equal(request.url, 'https://api.openai.com/v1/audio/transcriptions')
assert.equal(request.headers.Authorization, 'Bearer test-key')
assert.equal(request.timeout, 600_000)
assert.equal(request.body.get('model'), 'gpt-4o-transcribe-diarize')
assert.equal(request.body.get('response_format'), 'diarized_json')
assert.equal(request.body.get('chunking_strategy'), 'auto')
assert.equal(request.body.get('language'), 'ko')
assert.equal(request.body.get('file').size, 3)
for (const forbidden of ['prompt', 'keywords[]', 'languages[]']) {
  assert.equal(request.body.has(forbidden), false)
}
assert.equal((await transcribe({ text: '전체 전사문', segments })).text, '전체 전사문')

const referenceAudio = Buffer.alloc(44 + 16_000 * 2 * 3)
referenceAudio.write('RIFF')
referenceAudio.writeUInt32LE(referenceAudio.length - 8, 4)
referenceAudio.write('WAVEfmt ', 8)
referenceAudio.writeUInt32LE(16, 16)
referenceAudio.writeUInt16LE(1, 20)
referenceAudio.writeUInt16LE(1, 22)
referenceAudio.writeUInt32LE(16_000, 24)
referenceAudio.writeUInt32LE(32_000, 28)
referenceAudio.writeUInt16LE(2, 32)
referenceAudio.writeUInt16LE(16, 34)
referenceAudio.write('data', 36)
referenceAudio.writeUInt32LE(referenceAudio.length - 44, 40)
const knownSpeakers = [{ name: 'speaker_0', audio: referenceAudio }, { name: 'speaker_1', audio: referenceAudio }]
await transcribe({ segments }, { audio: referenceAudio, mimeType: 'audio/wav' })
assert.equal(requests[0].body.get('file').name, 'dictation.wav')
assert.equal(requests[0].body.get('file').type, 'audio/wav')
result = await transcribe({ segments: [{ ...segments[0], speaker: 'speaker_1' }] }, { knownSpeakers })
assert.equal(result.ok, true)
assert.equal(result.segments[0].speaker, 'speaker_1')
assert.deepEqual(requests[0].body.getAll('known_speaker_names[]'), ['speaker_0', 'speaker_1'])
assert.deepEqual(requests[0].body.getAll('known_speaker_references[]'),
  knownSpeakers.map(() => `data:audio/wav;base64,${referenceAudio.toString('base64')}`))
for (const invalid of [null, {}, [null], Array(1), Array(5).fill(knownSpeakers[0]), [knownSpeakers[0], knownSpeakers[0]],
  [{ name: 'A', audio: referenceAudio }], [{ name: 'speaker_0', audio: new Uint8Array(64_044) }],
  [{ name: 'speaker_0', audio: referenceAudio.subarray(0, 100) }],
  [{ name: 'speaker_0', audio: new Uint8Array(320_046) }]]) {
  assert.equal((await transcribe({ segments }, { knownSpeakers: invalid })).ok, false)
  assert.equal(requests.length, 0, 'Malformed voice references must not be sent to the API')
}

for (const invalid of [
  {}, { text: '화자 정보 없음' }, { segments: [] }, { segments: [null] },
  ...[
    { speaker: '' }, { text: ' ' }, { speaker: 1 }, { text: null },
    { start: -1 }, { start: '0' }, { start: null }, { end: -1 }, { end: null }
  ].map((patch) => ({ segments: [segments[0], { ...segments[1], ...patch }] }))
]) {
  result = await transcribe(invalid, {}, [{ body: '{}' }])
  assert.equal(result.ok, false, JSON.stringify(invalid))
  assert.equal(result.segments, undefined, 'Never keep only part of a malformed transcript')
  assert.equal(requests.length, 2, 'Malformed diarization tries plain fallback without accepting partial segments')
}
for (const audio of [new Uint8Array(), new Uint8Array(25 * 1024 * 1024 + 1)]) {
  assert.equal((await transcribe({}, { audio })).ok, false)
  assert.equal(requests.length, 0, 'Invalid audio must not reach the API')
}
for (const [response, attempts] of [
  [{ body: 'Rate limit', status: 429 }, 3],
  [{ body: 'not JSON' }, 2],
  [() => { throw new Error('Network error') }, 3],
  [() => { timer.callback(); throw new Error('Aborted') }, 2]
]) {
  requests = []
  responses = Array(attempts).fill(response)
  result = await api.transcribe(input)
  assert.equal(result.ok, false)
  assert.ok(result.error)
  assert.equal(requests.length, attempts)
}
assert.match(result.error, /시간 초과/)

const fallbackText = '대체 전사로 보존한 원문입니다.'
const fallbackReply = { body: JSON.stringify({ text: fallbackText }) }
for (const diarize of [false, true]) {
  requests = []
  delays = []
  responses = [() => { throw new Error('Network failure') }, { status: 503, body: 'Overloaded' }, fallbackReply]
  result = await api.transcribe({ ...input, diarize, context: { court: '서울중앙지법' } })
  assert.equal(result.ok, true)
  assert.equal(result.text, fallbackText)
  assert.equal(result.fallback, 'whisper-1')
  assert.equal(result.segments, undefined)
  assert.deepEqual(requests.map((request) => request.body.get('model')),
    [diarize ? 'gpt-4o-transcribe-diarize' : 'gpt-transcribe', diarize ? 'gpt-4o-transcribe-diarize' : 'gpt-transcribe', 'whisper-1'])
  assert.ok(delays[0] >= 1000 && delays[1] >= 2000)
  const fallback = requests[2].body
  assert.equal(fallback.get('language'), 'ko')
  assert.equal(fallback.get('response_format'), 'json')
  assert.deepEqual([...fallback.keys()].sort(), ['file', 'language', 'model', 'response_format'])
  for (const request of requests) assert.deepEqual([...new Uint8Array(await request.body.get('file').arrayBuffer())], [1, 2, 3])
}

for (const first of [
  { status: 404, body: JSON.stringify({ error: { code: 'model_not_found' } }) },
  { body: 'broken json' }, { body: '{}' },
  () => { timer.callback(); throw new Error('Aborted') }
]) {
  requests = []
  responses = [first, fallbackReply]
  result = await api.transcribe(input)
  assert.equal(result.fallback, 'whisper-1')
  assert.equal(requests.length, 2, 'Missing models, unusable output and timeout go directly to fallback')
}

for (const status of [400, 401, 403, 413, 422]) {
  requests = []
  responses = [{ status, body: 'Cannot accept request' }]
  assert.equal((await api.transcribe(input)).ok, false)
  assert.equal(requests.length, 1, 'Authentication and invalid requests do not trigger paid fallback attempts')
}
for (const code of ['insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'organization_usage_limit_exceeded']) {
  requests = []
  responses = [{ status: 429, body: JSON.stringify({ error: { code } }) }]
  assert.equal((await api.transcribe(input)).ok, false)
  assert.equal(requests.length, 1)
}
for (const retryAfter of ['5', new Date(Date.now() + 10_000).toUTCString()]) {
  requests = []
  delays = []
  responses = [{ status: 429, body: 'Slow down', headers: { 'retry-after': retryAfter } }, { body: JSON.stringify({ segments }) }]
  assert.equal((await api.transcribe(input)).ok, true)
  assert.ok(delays[0] >= (retryAfter === '5' ? 5000 : 8000), 'Honor numeric and HTTP-date cooldowns')
  assert.equal(requests.length, 2)
}
requests = []
responses = [{ status: 503, body: 'Wait', headers: { 'retry-after': '120' } }]
assert.match((await api.transcribe(input)).error, /120초 후/)
assert.equal(requests.length, 1, 'Do not bypass long server cooldowns with fallback')

const cancelled = new AbortController()
requests = []
responses = [{ status: 503, body: 'Overloaded' }]
onDelay = () => cancelled.abort()
assert.match((await api.transcribe(input, cancelled.signal)).error, /취소/)
onDelay = undefined
assert.equal(requests.length, 1, 'Deleting audio during backoff prevents subsequent uploads')

for (const diarize of [false, true]) {
  requests = []
  responses = [{ status: 429, body: JSON.stringify({ error: {
    message: 'You have no credits remaining.', type: 'insufficient_quota', code: 'credit_balance_exhausted'
  } }) }]
  result = await api.transcribe({ ...input, diarize })
  assert.equal(result.ok, false)
  assert.match(result.error, /크레딧.*소진/)
  assert.match(result.error, /충전.*다시 시도/)
  assert.equal(requests.length, 1, '잔액 부족은 자동 재시도하지 않아야 한다')
}

// The existing short dictation request and guarded correction remain unchanged.
requests = []
responses = [{ body: JSON.stringify({ text: '기일은 9월 12일입니다.' }) },
  { body: JSON.stringify({ output_text: '기일은 9월 12일입니다.' }) }]
result = await api.transcribe({ ...input, diarize: undefined, context: { court: '서울중앙지법' } })
assert.equal(result.ok, true)
assert.equal(result.corrected, true)
assert.equal(result.segments, undefined)
assert.equal(requests.length, 2)
assert.equal(requests[0].timeout, 120_000)
assert.equal(requests[0].body.get('model'), 'gpt-transcribe')
assert.equal(requests[0].body.get('languages[]'), 'ko')
assert.match(requests[0].body.get('prompt'), /서울중앙지법/)
assert.deepEqual(requests[0].body.getAll('keywords[]'), ['서울중앙지법'])
assert.equal(requests[0].body.has('response_format'), false)
assert.equal(requests[1].url, 'https://api.openai.com/v1/responses')
assert.equal(JSON.parse(requests[1].body).model, 'gpt-5.4-mini')

requests = []
responses = [{ body: JSON.stringify({ text: '기일은 9월 12일입니다.' }) },
  { body: JSON.stringify({ output_text: '기일은 9월 13일입니다.' }) }]
result = await api.transcribe({ ...input, diarize: false })
assert.equal(result.corrected, false)
assert.equal(result.text, '기일은 9월 12일입니다.')
for (const [raw, corrected] of [
  ['인정합니다.', '부인합니다.'],
  ['합의 조건을 모두 확인한 뒤 서명하겠다는 것입니다.', '합의 조건을 확인한 뒤 서명하겠다는 것입니다.']
]) {
  responses = [{ body: JSON.stringify({ text: raw }) },
    { body: JSON.stringify({ output_text: corrected }) }]
  result = await api.transcribe({ ...input, diarize: false })
  assert.equal(result.text, raw, '교정이 내용을 바꾸거나 누락하면 원래 전사문을 돌려줘야 한다')
  assert.equal(result.corrected, false)
}
console.log('hearing diarization request, segments, validation, and ordinary dictation verified')

// A disk read may finish after one pending row has expanded into several speakers.
const panel = {}
const panelSource = readFileSync(new URL('../src/renderer/src/hearing/HearingRecordPanel.tsx', import.meta.url), 'utf8')
runInNewContext(ts.transpileModule(`${panelSource}\nObject.assign(exports, { mergePendingRecord, selectSpeakerReferences, applyDiarizedTranscript, assignRecordSpeaker, speakerAssignmentGroups, sanitizeRecord, buildReport, renameRecordSpeaker, alphabeticSpeakerLabel, createInitialRecord, recordHasContent })`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX }
}).outputText, { exports: panel, require: () => ({}) })
const base = { speakers: [], case: {}, requests: [], activeSpeakerId: '', result: {} }
const placeholder = { id: 'recording', dictation: { status: 'transcribing' } }
const manual = { id: 'manual', text: '수동 메모' }
const split = [
  { id: 'recording', text: '첫 질문', recording: { id: 'recording', start: 0, end: 1 } },
  { id: 'recording-segment-1', text: '답변', recording: { id: 'recording', start: 2, end: 3 } }
]
const merged = panel.mergePendingRecord(
  { ...base, entries: [placeholder, manual] },
  { ...base, entries: [...split, manual] }
)
assert.deepEqual(JSON.parse(JSON.stringify(merged.entries)), [...split, manual],
  'All speaker segments must replace the pending row together without moving past subsequent notes')
console.log('hearing diarization preserves segment order when a delayed disk read completes')

const plain = (value) => JSON.parse(JSON.stringify(value))
const overSplit = [...segments, { speaker: 'C', text: '같은 사람의 다른 발언', start: 6, end: 9 }]
const original = panel.applyDiarizedTranscript({ ...base, entries: [placeholder, manual] }, 'recording', 0, overSplit, [])
const [speakerA, speakerB, speakerC] = original.speakers.map(({ id }) => id)
assert.deepEqual(plain(original.speakers.map(({ label }) => label)), ['A', 'B', 'C'])
assert.equal(panel.alphabeticSpeakerLabel(25), 'Z')
assert.equal(panel.alphabeticSpeakerLabel(26), 'AA')
assert.equal(panel.alphabeticSpeakerLabel(701), 'ZZ')
const combined = panel.assignRecordSpeaker(original, speakerC, speakerA)
assert.equal(combined.speakers.length, 2, 'Detected speakers can merge with one another')
assert.equal(combined.entries[3].speakerId, speakerA)
assert.deepEqual(plain(combined.entries.map(({ text, recording }) => ({ text, recording }))),
  plain(original.entries.map(({ text, recording }) => ({ text, recording }))), 'Merging must preserve every word, time, and entry')
assert.equal(panel.assignRecordSpeaker(combined, speakerA, 'missing'), combined)
assert.equal(panel.assignRecordSpeaker(combined, speakerA, speakerA), combined)

const cache = new Map([['recording-segment-3', referenceAudio], ['recording-segment-1', referenceAudio]])
const references = panel.selectSpeakerReferences(original, cache)
const next = { ...combined, entries: [...combined.entries, { id: 'next', dictation: { status: 'transcribing' } }] }
const reused = panel.applyDiarizedTranscript(next, 'next', 1000, [
  { ...segments[0], speaker: references[1].name },
  { ...segments[1], speaker: references[0].name }
], references)
assert.equal(reused.speakers.length, 2, 'Known voices must not create new speakers')
assert.equal(reused.entries.at(-2).speakerId, speakerB)
assert.equal(reused.entries.at(-1).speakerId, speakerA, 'A merge during the API request must follow the sample entry')
assert.deepEqual(plain(reused.entries.slice(-2).map(({ text }) => text)), segments.slice(0, 2).map(({ text }) => text))
const unknown = panel.applyDiarizedTranscript(next, 'next', 1000, [segments[0]], references)
assert.equal(unknown.speakers.length, 3, 'Unknown A/B labels cannot be matched to previous labels by order')
const deletedSample = { ...next, entries: next.entries.filter(({ id }) => id !== references[0].entryId) }
assert.equal(panel.selectSpeakerReferences(deletedSample, cache).length, 1)
assert.equal(panel.applyDiarizedTranscript(deletedSample, 'next', 0,
  [{ ...segments[0], speaker: references[0].name }], references).speakers.length, 3,
  'Deleting the sample entry removes its identity evidence')
assert.equal(panel.selectSpeakerReferences({ ...base, entries: [] }, cache).length, 0, 'References must not leak to another record')
assert.equal(panel.applyDiarizedTranscript(combined, 'deleted-placeholder', 0, segments, references), combined)
const reassigned = { ...next, entries: next.entries.map((entry) => entry.id === references[0].entryId
  ? { ...entry, speakerId: speakerB } : entry) }
assert.equal(panel.selectSpeakerReferences(reassigned, cache).length, 1, 'Corrected sample entries group under the corrected speaker')
assert.equal(panel.applyDiarizedTranscript(reassigned, 'next', 0,
  [{ ...segments[0], speaker: references[0].name }], references).entries.at(-1).speakerId, speakerB)

const restored = panel.mergePendingRecord(original, combined, new Set([speakerC]))
assert.equal(restored.speakers.length, 2, 'A delayed disk read must not resurrect a merged speaker')
assert.equal(restored.entries[3].speakerId, speakerA, 'A delayed disk read must preserve reassigned speech')
assert.equal(panel.mergePendingRecord(original, original, new Set([speakerA])).speakers.length, 3,
  'Removing and then restoring a preset speaker must survive a delayed disk read')
const many = {
  ...base,
  speakers: Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, label: `s${i}`, detected: i !== 5 })),
  entries: Array.from({ length: 6 }, (_, i) => ({ id: `e${i}`, speakerId: `s${i}` }))
}
const selected = panel.selectSpeakerReferences(many, new Map(many.entries.map(({ id }) => [id, referenceAudio])))
assert.equal(selected.length, 4)
assert.equal(selected[0].entryId, 'e5', 'User-named speakers should be prioritized within the API limit')
console.log('voice references, speaker reuse, manual merges, deletion, record scope, and pending corrections verified')

const roster = [{ id: 'mediator', label: '조정위원', role: 'court' }, { id: 'client', label: '홍길동', role: 'plaintiff' }]
const declared = { ...base, speakers: roster, activeSpeakerId: 'client', entries: [placeholder],
  hearing: { type: 'hearing', dateTime: '2026-10-12T10:00:00+09:00' } }
const matchedSegments = [
  { ...segments[0], participantId: 'mediator', participantSource: 'context' },
  segments[1],
  { ...segments[2], speaker: 'C', participantId: 'mediator', participantSource: 'context' }
]
const matched = panel.applyDiarizedTranscript(declared, 'recording', 0, matchedSegments, [])
assert.deepEqual(plain(matched.speakers.map(({ label }) => label)), ['조정위원', '홍길동', 'A', 'B', 'C'],
  'A declared roster must not prevent anonymous voice groups')
const groups = panel.speakerAssignmentGroups(matched)
assert.deepEqual(plain(groups.map(({ label }) => label)), ['A', 'B', 'C'])
assert.deepEqual(plain(matched.entries.map(({ speakerId }) => speakerId)), plain(groups.map(({ id }) => id)),
  'Two voices suggested as the same participant must remain distinct')
assert.ok(matched.entries.every(({ participantSource }) => participantSource === undefined))
assert.deepEqual(plain(matched.entries.map(({ text, recording }) => [text, recording.start, recording.end])),
  matchedSegments.map(({ text, start, end }) => [text, start, end]), 'Grouping must not rewrite speech')

const repeated = panel.applyDiarizedTranscript(declared, 'recording', 0, segments, [])
const [a, b] = panel.speakerAssignmentGroups(repeated)
const renamed = panel.renameRecordSpeaker(repeated, a.id, '  김 변호사  ')
assert.equal(renamed.speakers.find(({ id }) => id === a.id).label, '김 변호사')
assert.deepEqual(plain(renamed.entries), plain(repeated.entries), 'Rename preserves IDs, content, order and timestamps')
assert.equal(panel.renameRecordSpeaker(renamed, a.id, '   '), renamed, 'Empty names are ignored')
assert.equal(panel.renameRecordSpeaker(renamed, 'missing', '이름'), renamed)
const delayedRename = panel.mergePendingRecord(repeated, renamed, new Set(), new Map([[a.id, '김 변호사']]))
assert.equal(delayedRename.speakers.find(({ id }) => id === a.id).label, '김 변호사',
  'A late disk read must not undo a rename')
assert.equal(panel.mergePendingRecord(renamed, repeated).speakers.find(({ id }) => id === a.id).label, '김 변호사',
  'Unedited defaults must not overwrite a saved speaker name')
const syncLinks = { syncedAt: '2026-10-14T00:00:00Z', todoId: 'saved-record',
  followups: [{ action: '서면 검토', source: 'record-source', todoId: 'open-followup' }] }
const linkedRename = panel.mergePendingRecord({ ...repeated, jsSync: syncLinks }, renamed,
  new Set(), new Map([[a.id, '김 변호사']]))
assert.deepEqual(plain(linkedRename.jsSync), syncLinks, 'A rename during loading must preserve saved followup and record-sync links')
assert.deepEqual(plain(panel.sanitizeRecord(plain(linkedRename)).jsSync), syncLinks,
  'Speaker normalization and reloading must preserve followup task links')
const report = panel.buildReport(panel.sanitizeRecord(plain(renamed)))
assert.equal(report.match(/김 변호사:/g)?.length, 2, 'All A entries use the renamed label after reload and export')
assert.equal(report.match(/ B:/g)?.length, 1, 'Renaming A leaves B untouched')
assert.doesNotMatch(report, /맥락 추정|참여자 확인 필요/)
const duplicateNames = panel.renameRecordSpeaker(renamed, b.id, '김 변호사')
assert.equal(new Set(duplicateNames.entries.map(({ speakerId }) => speakerId)).size, 2,
  'Display names never silently merge distinct voice identities')
const renamedCache = new Map([['recording', referenceAudio], ['recording-segment-1', referenceAudio]])
const renamedReferences = panel.selectSpeakerReferences(renamed, renamedCache)
assert.equal(renamedReferences.length, 2, 'Anonymous voices can be reused without a participant guess')
assert.ok(renamedReferences.every(({ participantId }) => participantId === undefined))
const reusedNamed = panel.applyDiarizedTranscript({ ...renamed, entries: [...renamed.entries, { id: 'next' }] },
  'next', 10_000, [{ ...segments[0], speaker: renamedReferences[0].name }], renamedReferences)
assert.equal(reusedNamed.entries.at(-1).speakerId, a.id, 'Renaming preserves identity across recordings')
assert.equal(reusedNamed.speakers.length, renamed.speakers.length)
const assigned = panel.assignRecordSpeaker(reusedNamed, a.id, 'mediator')
assert.deepEqual(plain(assigned.entries.map(({ speakerId }) => speakerId)), ['mediator', b.id, 'mediator', 'mediator'],
  'Reassignment changes all entries of the source voice, across recordings')
assert.deepEqual(plain(assigned.entries.map(({ text, recording }) => ({ text, recording }))),
  plain(reusedNamed.entries.map(({ text, recording }) => ({ text, recording }))))
const reassignedParticipant = panel.assignRecordSpeaker(assigned, 'mediator', 'client')
assert.ok(reassignedParticipant.speakers.some(({ id }) => id === 'mediator'), 'Keep declared participants when moving their speech')
assert.deepEqual(plain(reassignedParticipant.entries.map(({ speakerId }) => speakerId)), ['client', b.id, 'client', 'client'])
assert.equal(panel.selectSpeakerReferences(reassignedParticipant, renamedCache)[0].participantId, 'client')
assert.equal(panel.assignRecordSpeaker(matched, groups[1].id, 'invented'), matched)

const old = { ...declared, entries: [
  { ...repeated.entries[0], speakerId: 'mediator', participantSource: 'context' },
  { ...repeated.entries[1], speakerId: '' },
  { ...repeated.entries[2], speakerId: 'mediator', participantSource: 'context' }
] }
const migrated = panel.sanitizeRecord(plain(old))
assert.deepEqual(plain(panel.speakerAssignmentGroups(migrated).map(({ label }) => label)), ['A', 'B'])
assert.equal(migrated.entries[0].speakerId, migrated.entries[2].speakerId)
assert.notEqual(migrated.entries[0].speakerId, migrated.entries[1].speakerId)
assert.ok(migrated.entries.every(({ participantSource }) => participantSource === undefined))
assert.deepEqual(plain(panel.sanitizeRecord(plain(migrated))), plain(migrated), 'Migration is stable after saving and reopening')
console.log('anonymous A/B/C groups, global rename and assignment, voice reuse, roster preservation, reload and report labels verified')

const fallbackRecord = panel.sanitizeRecord({ ...plain(renamed), entries: [{
  id: 'fallback-entry', speakerId: '', text: '화자 없는 복구 원문', transcriptionFallback: true,
  createdAt: '2026-10-23T00:00:00.000Z'
}] })
assert.equal(fallbackRecord.entries[0].transcriptionFallback, true)
assert.equal(fallbackRecord.entries[0].speakerId, '')
const fallbackReport = panel.buildReport(fallbackRecord)
assert.match(fallbackReport, /화자 미구분: 화자 없는 복구 원문 \[대체 전사로 복구됨\]/)
assert.doesNotMatch(fallbackReport, /사전준비: 화자 없는/)
console.log('transcription retry limits, model fallback, cooldown/cancellation, and unassigned fallback reports verified')

// Run the actual load, rename, autosave, and flush callbacks with controlled file I/O.
const panelAst = ts.createSourceFile('panel.tsx', panelSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const componentBody = panelAst.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'HearingRecordPanel').body
const callbackNames = ['touch', 'loadFromPath', 'renameSpeaker', 'flushAutoSave']
const callbackStatements = callbackNames.map((name) => componentBody.statements.find((statement) =>
  ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => declaration.name.getText(panelAst) === name)))
const autosaveStatement = componentBody.statements.find((statement) =>
  ts.isExpressionStatement(statement) && statement.getText(panelAst).includes('saveTimer.current = window.setTimeout'))
assert.ok(callbackStatements.every(Boolean) && autosaveStatement, 'Real hearing callbacks must be available to the regression')
const callbackSource = [...callbackStatements, autosaveStatement].map((statement) => statement.getText(panelAst)).join('\n')
const callbackCode = ts.transpileModule(`${callbackSource}\nObject.assign(exports, { loadFromPath, renameSpeaker, flushAutoSave })`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText
function renameHarness() {
  const record = panel.createInitialRecord()
  record.updatedAt = '2026-10-01T00:00:00.000Z'
  const writes = []
  const context = {
    exports: {}, record, initialCase: undefined, initialHearing: undefined,
    draftsDir: '/records', recordPath: '/records/hearing.json', loadState: 'idle', hasContent: false,
    latestRecordRef: { current: record }, loadedPathRef: { current: undefined }, loadStateRef: { current: 'idle' },
    hasContentRef: { current: false }, saveTimer: { current: null }, pendingSaveRef: { current: Promise.resolve() },
    deletedEntryIdsRef: { current: new Set() }, removedSpeakerIdsRef: { current: new Set() },
    renamedSpeakerLabelsRef: { current: new Map() }, speakerReferencesRef: { current: new Map() },
    pendingDictationsRef: { current: new Set() }, lastSavedSourceStampRef: { current: record.updatedAt },
    onSavedPathRef: { current: undefined }, shouldKeepPendingRecord, ...panel,
    useCallback: (callback) => callback,
    useEffect: (callback) => { context.autosave = callback },
    setRecord: (value) => {
      context.record = typeof value === 'function' ? value(context.record) : value
      context.latestRecordRef.current = context.record
    },
    setRecordPath: (path) => { context.recordPath = path },
    updateLoadState: (state) => { context.loadState = state; context.loadStateRef.current = state },
    setSaveStatus: () => {}, setSaveMessage: () => {}, setLastSavedAt: () => {},
    buildHearingRecordTitle: () => '기일기록',
    saveRecord: async (saved) => {
      writes.push(plain(saved))
      context.lastSavedSourceStampRef.current = saved.updatedAt
      return context.recordPath
    },
    window: {
      lt: { fs: { stat: async () => ({ ok: true }), readText: async () => ({ text: JSON.stringify(record) }) } },
      setTimeout: (callback) => { context.timer = callback; return 1 },
      clearTimeout: () => { context.timer = undefined }
    }
  }
  runInNewContext(callbackCode, context)
  return { context, callbacks: context.exports, writes }
}
for (const exists of [true, false]) {
  const { context, callbacks, writes } = renameHarness()
  let finishStat
  context.window.lt.fs.stat = () => new Promise((resolve) => { finishStat = resolve })
  const loading = callbacks.loadFromPath('/records/hearing.json')
  callbacks.renameSpeaker('court', '김 재판장')
  context.autosave()
  assert.equal(context.timer, undefined, 'A rename must wait for the file read before saving')
  finishStat({ ok: exists, missing: !exists })
  await loading
  assert.equal(context.record.speakers.find(({ id }) => id === 'court').label, '김 재판장',
    `A name-only edit must survive a delayed initial ${exists ? 'read' : 'missing-file result'}`)
  context.autosave()
  assert.equal(typeof context.timer, 'function', 'Name-only edits must schedule autosave on an otherwise empty record')
  context.timer()
  assert.equal(writes[0].speakers.find(({ id }) => id === 'court').label, '김 재판장')
  assert.equal(writes[0].entries.length, 0)
  await callbacks.flushAutoSave()
  assert.equal(writes.length, 1, 'Flushing an already saved rename must not write it twice')
}
const flushingRename = renameHarness()
flushingRename.callbacks.renameSpeaker('court', '담당 재판장')
await flushingRename.callbacks.flushAutoSave()
assert.equal(flushingRename.writes[0].speakers.find(({ id }) => id === 'court').label, '담당 재판장',
  'Closing a blank record before the autosave timer must preserve a name-only edit')
const unchangedRename = renameHarness()
unchangedRename.callbacks.renameSpeaker('court', '  재판부  ')
unchangedRename.callbacks.renameSpeaker('court', '   ')
unchangedRename.callbacks.renameSpeaker('missing', '이름')
assert.equal(unchangedRename.context.renamedSpeakerLabelsRef.current.size, 0, 'Unchanged, empty, and missing names must not create dirty edits')
assert.equal(unchangedRename.context.record.updatedAt, '2026-10-01T00:00:00.000Z')
unchangedRename.context.autosave()
await unchangedRename.callbacks.flushAutoSave()
assert.equal(unchangedRename.context.timer, undefined)
assert.equal(unchangedRename.writes.length, 0, 'Focusing and blurring a name must not create an empty record')
console.log('name-only edits survive delayed loads, empty-record autosave and close; unchanged blur stays clean')

// Verify separate personal memo persistence, concurrent merge, and report formatting.
const memoOnly = { ...panel.createInitialRecord(), memo: '별도로 기록할 쟁점 메모' }
assert.equal(panel.recordHasContent(memoOnly), true, 'A record with only a personal memo counts as having content')
assert.equal(panel.sanitizeRecord(plain(memoOnly)).memo, '별도로 기록할 쟁점 메모')
assert.equal(panel.sanitizeRecord(plain(panel.createInitialRecord())).memo, undefined)
const mergedMemo = panel.mergePendingRecord(
  { ...base, entries: [], memo: '기존 별도 메모' },
  { ...base, entries: [], memo: '전사 중 추가한 메모' }
)
assert.equal(mergedMemo.memo, '기존 별도 메모\n\n전사 중 추가한 메모')
const memoReport = panel.buildReport(memoOnly)
assert.match(memoReport, /## 5\. 별도 메모\n별도로 기록할 쟁점 메모/)
assert.match(memoReport, /## 6\. 결과/)
assert.match(memoReport, /## 7\. 후속 조치/)
console.log('personal memo persistence, concurrent merge, and report output verified')

// Verify laptop lid-close (suspend) and reopen (resume) transcription recovery without losing diarization.
let online = true
api.setDictationOnlineCheck(() => online)
requests = []
delays = []
let abortObserved = false
let firstAttemptStarted
const firstStartedPromise = new Promise((resolve) => { firstAttemptStarted = resolve })
responses = [
  (options) => new Promise((_resolve, reject) => {
    firstAttemptStarted()
    options.signal.addEventListener('abort', () => {
      abortObserved = true
      reject(new Error('Aborted'))
    }, { once: true })
  }),
  () => { throw new Error('fetch failed') },
  () => { throw new Error('ENOTFOUND') },
  { body: JSON.stringify({ segments }) }
]
const sleepRecoveryPromise = api.transcribe(input)
await firstStartedPromise
online = false
api.notifyDictationPowerSuspend()
await Promise.resolve()
assert.equal(abortObserved, true, 'Suspend must abort stale in-flight socket cleanly')
assert.equal(requests.length, 1, 'Suspended transcription must not retry until resume')
api.notifyDictationPowerResume()
online = true
result = await sleepRecoveryPromise
assert.equal(result.ok, true, 'Post-resume retries must recover once Wi-Fi reconnects')
assert.equal(result.fallback, undefined, 'Sleep/resume recovery must preserve diarization without falling back to whisper-1')
assert.equal(requests.length, 4)
assert.ok(requests.every((req) => req.body.get('model') === 'gpt-4o-transcribe-diarize'))

// User cancellation during suspend must stop immediately without further uploads.
requests = []
const cancelDuringSuspend = new AbortController()
api.notifyDictationPowerSuspend()
const cancelledWhileSleeping = api.transcribe(input, cancelDuringSuspend.signal)
await Promise.resolve()
cancelDuringSuspend.abort()
result = await cancelledWhileSleeping
assert.equal(result.ok, false)
assert.match(result.error, /취소/)
assert.equal(requests.length, 0)
api.notifyDictationPowerResume()

// Sustained offline after resume must fail with retryable=true without wasting whisper-1 fallback.
requests = []
online = false
responses = Array(10).fill(() => { throw new Error('fetch failed') })
result = await api.transcribe(input)
assert.equal(result.ok, false)
assert.equal(result.retryable, true)
assert.match(result.error, /네트워크 연결이 복구되지 않아/)
assert.ok(requests.every((req) => req.body.get('model') === 'gpt-4o-transcribe-diarize'))
online = true
console.log('suspend/resume transcription recovery, offline retryability, and cancellation verified')

// New recordings default to Gemini, even on an installation that only has an old OpenAI key.
delete settings.dictationProvider
requests = []
assert.equal(await api.keyStatus('gemini'), 'missing')
assert.match((await api.transcribe(input)).error, /Gemini API 키/)
assert.equal(requests.length, 0)
await assert.rejects(api.setKey('sk-wrong-provider', 'gemini'), /서비스/)
await api.setKey('mock-google-key', 'gemini')
assert.equal(await api.keyStatus('gemini'), 'ok')
assert.equal(settings.openaiApiKeyEnc, 'v1:dGVzdC1rZXk=')
assert.ok(settings.geminiApiKeyEnc.startsWith('v1:'))

function geminiReply(value, finishReason = 'STOP') {
  const text = JSON.stringify(value)
  return { candidates: [{ finishReason, content: { parts: [
    { thought: true, text: 'Never include hidden parts' }, { text: text.slice(0, 5) }, { text: text.slice(5) }
  ] } }] }
}
const geminiUrl = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent'
const legalText = '아니요, 3천만 원을 받은 적 없습니다.'
const geminiPlain = await transcribe(geminiReply({ text: legalText }), { diarize: false, mimeType: 'audio/webm;codecs=opus' })
assert.deepEqual(plain(geminiPlain), { ok: true, text: legalText, corrected: false })
assert.equal(requests.length, 1)
assert.equal(requests[0].url, geminiUrl)
assert.equal(requests[0].headers['x-goog-api-key'], 'mock-google-key')
assert.equal(requests[0].headers.Authorization, undefined)
const questionBody = JSON.parse(requests[0].body)
assert.doesNotMatch(requests[0].body, /mock-google-key|법정|기일기록/)
assert.deepEqual(questionBody.contents[0].parts.at(-1).inlineData, { mimeType: 'audio/webm', data: 'AQID' })
assert.equal(questionBody.generationConfig.responseMimeType, 'application/json')
assert.deepEqual(questionBody.generationConfig.responseJsonSchema.required, ['text'])

const firstReply = await transcribe(geminiReply({ segments }), { context: {} })
assert.deepEqual(plain(firstReply.segments), segments)
const first = panel.applyDiarizedTranscript({ ...base, entries: [placeholder] }, 'recording', 0, firstReply.segments, [], 'gemini')
const audioByEntry = new Map([['recording', referenceAudio], ['recording-segment-1', referenceAudio]])
const refs = panel.selectSpeakerReferences(first, audioByEntry, false, 'gemini')
assert.equal(refs.length, 2)
assert.equal(panel.selectSpeakerReferences(first, audioByEntry, false, 'openai').length, 0)
const nextTurns = [
  { speaker: 'speaker_1', text: '네.', start: 0.1, end: 0.7 },
  { speaker: 'speaker_0', text: legalText, start: 0.75, end: 3 }
]
const dialogue = { audio: referenceAudio, mimeType: 'audio/wav', knownSpeakers: refs,
  context: { participants: roster, speaker: '민감한 화자', client: '민감한 이름', caseNumber: '테스트사건번호' } }
const geminiDialogue = await transcribe(geminiReply({ segments: nextTurns }), dialogue)
assert.deepEqual(plain(geminiDialogue.segments), nextTurns)
assert.equal(requests.length, 1)
assert.equal(requests[0].url, geminiUrl)
assert.doesNotMatch(requests[0].body, /민감한|테스트사건번호|홍길동|recording-segment|mock-google-key/)
const body = JSON.parse(requests[0].body)
assert.match(body.systemInstruction.parts[0].text, /법정/)
assert.deepEqual(body.generationConfig.responseJsonSchema.required, ['segments'])
const parts = body.contents[0].parts
assert.equal(parts.length, 6)
assert.match(parts[0].text, /speaker_0/)
assert.match(parts[2].text, /speaker_1/)
assert.match(parts[4].text, /전사 대상.*3\.000초/)
assert.ok([1, 3, 5].every(i => parts[i].inlineData.mimeType === 'audio/wav' &&
  parts[i].inlineData.data === referenceAudio.toString('base64')))
const continued = panel.applyDiarizedTranscript({ ...first, entries: [...first.entries, { id: 'chunk2' }] },
  'chunk2', 120_000, geminiDialogue.segments, refs, 'gemini')
assert.equal(continued.speakers.length, 2, 'A reversal in speaking order must not create speakers C and D')
assert.equal(continued.entries.at(-2).speakerId, first.entries[1].speakerId)
assert.equal(continued.entries.at(-1).speakerId, first.entries[0].speakerId)

const labelsSent = () => JSON.parse(requests[0].body).generationConfig.responseJsonSchema
  .properties.segments.items.properties.speaker.enum
for (const speakerLimit of [0, -1, 1.1, 13, NaN, '2', null]) {
  assert.equal((await transcribe(geminiReply({ segments }), { speakerLimit })).ok, false)
  assert.equal(requests.length, 0)
}
const four = [...overSplit, { speaker: 'D', text: '네, 맞습니다.', start: 10, end: 11 }]
const two = await transcribe(geminiReply({ segments: four }), { speakerLimit: 2 })
assert.deepEqual(labelsSent(), ['A', 'B', 'unknown'])
assert.deepEqual(plain(two.segments.map(turn => turn.speaker)), ['A', 'B', 'A', 'unknown', 'unknown'])
assert.deepEqual(plain(two.segments.map(turn => turn.text)), four.map(turn => turn.text))
const capped = panel.applyDiarizedTranscript({ ...base, entries: [placeholder] }, 'recording', 0, four, [], 'gemini', 2)
assert.equal(capped.speakers.length, 2, 'A raw C/D response must not create extra groups')
assert.ok(capped.entries.slice(3).every(entry => entry.speakerReview === 'uncertain' && !entry.speakerId && !entry.recording.speakerKey))
const reloaded = panel.sanitizeRecord(plain(capped))
assert.equal(reloaded.speakers.length, 2)
assert.match(panel.buildReport(reloaded), /화자 확인 필요.*같은 사람의 다른 발언/)
const noRef = panel.applyDiarizedTranscript({ ...reloaded, entries: [...reloaded.entries, { id: 'noRef' }] },
  'noRef', 120000, segments, [], 'gemini', 2)
assert.equal(noRef.speakers.length, 2)
assert.ok(noRef.entries.slice(-3).every(turn => !turn.speakerId && turn.speakerReview === 'uncertain'),
  'Do not guess identities from the order of unanchored voices in the next chunk')
const anchors = panel.selectSpeakerReferences(capped, new Map([...audioByEntry, ['recording-segment-2', referenceAudio]]),
  false, 'gemini', 2)
assert.deepEqual(plain(anchors.map(ref => ref.entryId)), ['recording', 'recording-segment-1'])
assert.equal((await transcribe(geminiReply({ segments: nextTurns }), { ...dialogue, speakerLimit: 2 })).ok, true)
assert.deepEqual(labelsSent(), ['speaker_0', 'speaker_1', 'unknown'])
await transcribe(geminiReply({ segments: nextTurns }), { ...dialogue, speakerLimit: 3 })
assert.deepEqual(labelsSent(), ['speaker_0', 'speaker_1', 'A', 'unknown'])
await transcribe(geminiReply({ segments }), { speakerLimit: 6 })
assert.deepEqual(labelsSent(), ['A', 'B', 'C', 'D', 'E', 'F', 'unknown'])
assert.equal((await transcribe(geminiReply({ segments }), { ...dialogue, speakerLimit: 1 })).ok, false)
assert.equal(requests.length, 0)
console.log('Two-speaker cap, stable reference order, custom limits, unresolved turns and report/reload verified')

// Exercise the renderer clip collection and the main-process review validator together.
const wav = Buffer.from(referenceAudio)
wav.fill(1, 44)
const review = new SpeakerReview()
review.collect('recording', wav, [{ start: 0, end: 3 }])
review.collect('another', wav, [{ start: 0, end: 0.8 }, { start: 1, end: 2 }, { start: 2.1, end: 2.2 }])
const turnsToCheck = [...capped.entries, ...['another', 'another-segment-1', 'another-segment-2'].map(id => ({
  id, speakerId: speakerA, text: legalText, createdAt: 'original-time'
}))]
requests = []
responses = [{ body: JSON.stringify(geminiReply({ matches: [
  { index: 2, reference: -1 }, { index: 0, reference: 0 }, { index: 1, reference: 1 }
] })) }]
let reviewInput
const comparison = await review.finish(anchors, () => turnsToCheck, input => {
  reviewInput = input
  return api.reviewSpeakers(input)
})
assert.equal(comparison.error, '')
assert.equal(comparison.compared, 3)
assert.deepEqual(reviewInput.clips.map(audio => audio.length), [64044, 25644, 32044])
assert.equal(requests.length, 1)
assert.equal(requests[0].url, geminiUrl)
assert.equal(requests[0].timeout, 120000)
assert.doesNotMatch(requests[0].body, /mock-google-key|recording-segment|3천만|another|original-time/)
assert.equal(JSON.parse(requests[0].body).contents[0].parts.length, 10)
const checkedTurns = applySpeakerChecks(turnsToCheck, comparison.checks)
assert.equal(checkedTurns[0], turnsToCheck[0])
assert.equal(checkedTurns.at(-3).speakerReview, 'conflict')
assert.equal(checkedTurns.at(-3).suggestedSpeakerId, speakerB)
assert.equal(checkedTurns.at(-2).speakerReview, 'uncertain')
assert.equal(checkedTurns.at(-1).speakerReview, 'uncertain')
for (const key of ['text', 'createdAt', 'speakerId']) {
  assert.deepEqual(checkedTurns.map(turn => turn[key]), turnsToCheck.map(turn => turn[key]))
}
for (const modified of [
  turnsToCheck.filter(turn => turn.id !== 'recording-segment-1'),
  turnsToCheck.map(turn => turn.id === 'another' ? { ...turn, speakerConfirmed: true } : turn)
]) assert.equal(applySpeakerChecks(modified, comparison.checks).at(-3).speakerReview, undefined)
for (const matches of [[], [0, 0, 2].map(index => ({ index, reference: 0 })),
  [0, 1, 2].map(index => ({ index, reference: 2 }))]) {
  requests = []
  responses = [{ body: JSON.stringify(geminiReply({ matches })) }]
  assert.equal((await api.reviewSpeakers(reviewInput)).ok, false)
  assert.equal(requests.length, 1)
}
requests = []
for (const clips of [[], [referenceAudio], [new Uint8Array(8044)], Array(49).fill(reviewInput.clips[0])]) {
  assert.equal((await api.reviewSpeakers({ ...reviewInput, clips })).ok, false)
  assert.equal(requests.length, 0)
}
const longReview = new SpeakerReview()
const longEntries = [...capped.entries]
for (let i = 0; i < 52; i++) {
  const id = 'turn-' + i
  longReview.collect(id, wav, [{ start: 1, end: 2 }])
  if (i !== 2) longEntries.push({ id, speakerId: speakerB, speakerConfirmed: i === 0 })
}
const sizes = []
const partial = await longReview.finish(anchors, () => longEntries, async ({ clips }) => {
  sizes.push(clips.length)
  return sizes.length === 1 ? { ok: true, matches: clips.map(() => 0) } : { ok: false, error: 'offline' }
})
assert.deepEqual(sizes, [46, 4])
assert.equal(partial.compared, 46)
assert.equal(partial.error, 'offline')
assert.equal(partial.checks.has('turn-0'), false)
assert.equal(partial.checks.has('turn-2'), false)
const cancelledReview = new SpeakerReview()
cancelledReview.collect('recording', wav, [{ start: 0, end: 1 }])
cancelledReview.cancel()
assert.equal((await cancelledReview.finish(anchors, () => longEntries, api.reviewSpeakers)).cancelled, true)
assert.equal(requests.length, 0)
console.log('Speaker review across chunks, batched audio, manual corrections, cancellation and failure isolation verified')

for (const patch of [{ end: 20 }, { start: 0 }, { start: -1 }, { speaker: 'speaker_3' }, { end: '2' }]) {
  const turns = [nextTurns[0], { ...nextTurns[1], ...patch }]
  const restoredText = await transcribe(geminiReply({ segments: turns }), dialogue)
  assert.equal(restoredText.text, '네.\n' + legalText)
  assert.equal(restoredText.fallback, 'gemini-4-hydrogen')
  assert.equal(restoredText.segments, undefined)
  assert.equal(requests.length, 1)
}
for (const invalid of [geminiReply({ text: '' }), geminiReply({ segments: [] }),
  geminiReply({ segments: [nextTurns[0], null] }), geminiReply({ segments: nextTurns }, 'MAX_TOKENS'),
  { promptFeedback: { blockReason: 'SAFETY' } }, { candidates: [] }]) {
  assert.equal((await transcribe(invalid, dialogue)).ok, false)
  assert.equal(requests.length, 1)
}
for (const status of [400, 401, 403, 404, 429, 503]) {
  const error = { body: JSON.stringify({ error: { message: 'sensitive-input' } }), status }
  requests = []
  responses = [error, error]
  const failure = await api.transcribe(input)
  assert.equal(failure.ok, false)
  assert.doesNotMatch(failure.error, /sensitive-input/)
  assert.equal(requests.length, status === 429 || status >= 500 ? 2 : 1)
  assert.ok(requests.every(({ url }) => url === geminiUrl))
}
requests = []
responses = [{ body: '{}', status: 429, headers: { 'Retry-After': '90' } }]
assert.match((await api.transcribe(input)).error, /90초/)
assert.equal(requests.length, 1)
requests = []
responses = [{ body: '{"error":{"details":[{"retryDelay":"42.1s"}]}}', status: 429 }]
assert.match((await api.transcribe(input)).error, /43초/)
assert.equal(requests.length, 1)
requests = []
responses = [{ body: '{"error":{"message":"quota per day"}}', status: 429 }]
assert.match((await api.transcribe(input)).error, /결제/)
assert.equal(requests.length, 1)
settings.dictationProvider = 'openai'
assert.equal((await transcribe(geminiReply({ segments: nextTurns }), { ...dialogue, provider: 'gemini' })).ok, true)
assert.equal(requests[0].url, geminiUrl, 'The recording retains its chosen service')
await api.setKey('', 'gemini')
assert.equal(await api.keyStatus('gemini'), 'missing')
assert.equal(await api.keyStatus('openai'), 'ok')
console.log('Gemini 4 Hydrogen request, key isolation, speaker continuity, malformed output and retry boundaries verified')
