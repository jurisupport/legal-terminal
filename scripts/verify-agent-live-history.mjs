import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { cleanUserInstruction } from '../src/main/workLogData.ts'

const ast = path => ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const panel = ast('../src/renderer/src/agent/AgentPanel.tsx')
const sessions = ast('../src/main/sessions.ts')
const compile = (source, context, result) => Function(...Object.keys(context),
  ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + `\nreturn ${result}`)(...Object.values(context))
const helpers = (source, names) => source.statements.filter(node => names.includes(node.name?.text)).map(node => node.getText(source).replace(/^export\s+/, '')).join('\n')
const parse = compile(helpers(sessions, ['parseTranscriptMessages', 'extractTranscriptText', 'clipTranscriptText', 'recordValue']),
  { cleanUserInstruction, MAX_SESSION_HISTORY_MESSAGES: 100, MAX_SESSION_MESSAGE_CHARS: 20000 }, 'parseTranscriptMessages')
const parseAntigravity = compile(helpers(sessions, [
  'parseAntigravityTranscriptMessages', 'extractAntigravityUserText', 'unquoteToolArg', 'isInternalAntigravityPath', 'clipTranscriptText', 'recordValue'
]), { cleanUserInstruction, MAX_SESSION_HISTORY_MESSAGES: 100, MAX_SESSION_MESSAGE_CHARS: 20000 }, 'parseAntigravityTranscriptMessages')
const parseCodex = compile(helpers(sessions, [
  'parseCodexTranscriptMessages', 'extractCodexMessageText', 'isCodexBootstrapUserMessage', 'clipTranscriptText', 'recordValue'
]), { cleanUserInstruction, MAX_SESSION_HISTORY_MESSAGES: 100, MAX_SESSION_MESSAGE_CHARS: 20000 }, 'parseCodexTranscriptMessages')
const { mergeTranscriptTimeline, transcriptToTimeline } = compile(helpers(panel, ['mergeTranscriptTimeline', 'transcriptToTimeline']), {}, '({ mergeTranscriptTimeline, transcriptToTimeline })')
const history = messages => transcriptToTimeline({ sessionId: 'shared-session', messages }, 'Claude')
const user = (id, text = '반복 질문') => ({ id, role: 'user', text })
const assistant = (id, text = '답변') => ({ id, role: 'assistant', text })
const first = history([user('phone-1'), assistant('phone-answer-1')])
let items = mergeTranscriptTimeline([], first)
assert.equal(mergeTranscriptTimeline(items, first), items, 'unchanged polls must not rerender')
const tool = { id: 'tool', kind: 'process', processSteps: [{ id: 'edit', status: 'done' }] }
const quote = { preview: '인용', messageId: 'phone-answer-1' }
const local = { id: 'pc-2', kind: 'user', text: '반복 질문', quote, attachments: [{ label: '첨부' }] }
const localAnswer = { id: 'pc-answer', kind: 'assistant', text: '여러\n답변', status: 'done' }
items = [...items, local, tool, localAnswer]
const alternating = history([user('phone-1'), assistant('phone-answer-1'), user('pc-2'),
  assistant('native-pc-a', '여러'), assistant('native-pc-b', '답변'), user('phone-3'), assistant('phone-answer-3', '새 답변')])
items = mergeTranscriptTimeline(items, alternating)
assert.deepEqual(items.filter(x => x.kind === 'user').map(x => x.text), ['반복 질문', '반복 질문', '반복 질문'])
assert.equal(items.filter(x => x.kind === 'assistant').length, 3, 'local response chunks must not duplicate the live answer')
assert.equal(items.find(x => x.id === local.id).quote, quote)
assert.equal(items.find(x => x.id === tool.id), tool)
assert.equal(items.find(x => x.id === localAnswer.id), localAnswer)
assert.equal(mergeTranscriptTimeline(items, alternating), items)
const continued = alternating.map(x => x.id === 'history-phone-answer-3' ? { ...x, text: '새 답변 완성' } : x)
items = mergeTranscriptTimeline(items, continued)
assert.equal(items.at(-1).text, '새 답변 완성', 'remote partial answers update in place')
assert.equal(mergeTranscriptTimeline(items, []), items, 'empty/disconnected snapshots preserve history')
assert.equal(mergeTranscriptTimeline(items, continued.slice(-2)), items, 'bounded transcript tails preserve older turns')
assert.equal(mergeTranscriptTimeline(items, continued.slice(3)), items, 'a tail starting inside a local response must not duplicate its native chunks')
assert.deepEqual(mergeTranscriptTimeline(first, history([user('after-offline'), assistant('after-offline-answer')])).map(x => x.id),
  [...first, ...history([user('after-offline'), assistant('after-offline-answer')])].map(x => x.id), 'a newer tail without overlap appends after the displayed conversation')
const longLocal = [{ id: 'long-user', kind: 'user', text: '긴 작업' }, {
  id: 'long-answer', kind: 'assistant', text: '첫 블록\n다음 블록', transcriptIds: ['history-chunk1', 'history-chunk2']
}]
assert.equal(mergeTranscriptTimeline(longLocal, history([assistant('chunk1', '첫 블록'), assistant('chunk2', '다음 블록')])), longLocal,
  'native response identities cover a first poll whose 100-message tail omits the local user')

// Replayed legacy runs identify their turn by the native response UUID.
const legacy = [{ id: 'live-old', kind: 'user', text: '반복 질문' }, {
  id: 'live-answer', kind: 'assistant', text: '답변', transcriptIds: ['history-phone-answer-1']
}]
const bound = mergeTranscriptTimeline(legacy, first)
const repeated = mergeTranscriptTimeline(bound, [...first, ...history([user('phone-2'), assistant('phone-answer-2')])])
assert.equal(repeated.filter(x => x.kind === 'user').length, 2)
assert.equal(repeated.filter(x => x.kind === 'assistant').length, 2)
const failed = [{ id: 'failed-pc-user', kind: 'user', text: '반복 질문' }, { id: 'failure', kind: 'error', text: '실행 실패' }]
const retry = mergeTranscriptTimeline(failed, first)
assert.equal(retry.filter(x => x.kind === 'user').length, 2, 'a failed PC request and a phone retry are different turns')
assert.equal(retry.at(-1).text, '답변', 'a retry answer cannot be hidden by a same-text failed request')

// Antigravity & Codex assign disk transcript IDs without client user UUIDs; PC turns must bind cleanly without duplicating.
const agPhoneHistory = transcriptToTimeline({
  sessionId: 'ag-shared',
  ...parseAntigravity([
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-13T12:00:00Z', content: '<USER_REQUEST>\n이메일 확인해줘\n</USER_REQUEST>' },
    { step_index: 10, type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:01:00Z', model: 'gemini-4-neon-high', content: '이메일 3통을 확인했습니다.' }
  ].map(JSON.stringify).join('\n'), 'ag-shared')
}, 'Antigravity')
assert.equal(agPhoneHistory.length, 2)
let agItems = mergeTranscriptTimeline([], agPhoneHistory)
const agPcTool = { id: 'ag-tool', kind: 'process', processSteps: [{ id: 'search', status: 'done' }] }
agItems = [
  ...agItems,
  { id: 'pc-ag-user-1', kind: 'user', text: '진행상황 확인해봐' },
  agPcTool,
  { id: 'pc-ag-ans-1', kind: 'assistant', text: '추가 회신은 없습니다.', status: 'done' }
]
const agAfterPcAndPhone = transcriptToTimeline({
  sessionId: 'ag-shared',
  ...parseAntigravity([
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-13T12:00:00Z', content: '<USER_REQUEST>\n이메일 확인해줘\n</USER_REQUEST>' },
    { step_index: 10, type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:01:00Z', model: 'gemini-4-neon-high', content: '이메일 3통을 확인했습니다.' },
    { step_index: 11, type: 'USER_INPUT', created_at: '2026-12-13T12:02:00Z', content: '<USER_REQUEST>\n<legal-terminal-case-context>\n{}\n</legal-terminal-case-context>\n<legal-terminal-user-request>\n진행상황 확인해봐\n</legal-terminal-user-request>\n</USER_REQUEST>' },
    { step_index: 12, type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:02:30Z', model: 'gemini-4-neon-high', content: '잠시 확인 중입니다.' },
    { step_index: 13, type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:03:00Z', model: 'gemini-4-neon-high', content: '추가 회신은 없습니다.' },
    { step_index: 14, type: 'USER_INPUT', created_at: '2026-12-13T12:04:00Z', content: '<USER_REQUEST>\n진행상황 확인해봐\n</USER_REQUEST>' },
    { step_index: 15, type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:04:30Z', model: 'gemini-4-neon-high', content: '추가 회신은 없습니다.' }
  ].map(JSON.stringify).join('\n'), 'ag-shared')
}, 'Antigravity')
agItems = mergeTranscriptTimeline(agItems, agAfterPcAndPhone)
assert.equal(agItems.filter(x => x.kind === 'user').length, 3, 'PC Antigravity turn binds cleanly and repeated phone turn appends')
assert.equal(agItems.filter(x => x.kind === 'assistant').length, 3, 'multi-block PC Antigravity response must not duplicate')
assert.equal(agItems.find(x => x.id === 'ag-tool'), agPcTool, 'local Antigravity tool steps are preserved')
assert.equal(mergeTranscriptTimeline(agItems, agAfterPcAndPhone), agItems, 'subsequent Antigravity polls are idempotent')

// Fresh PC Antigravity turn followed by phone turn must not duplicate the initial PC turn on first poll.
const freshAgPc = [
  { id: 'fresh-u1', kind: 'user', text: '이메일 확인해줘' },
  { id: 'fresh-a1', kind: 'assistant', text: '이메일 3통을 확인했습니다.', status: 'done' }
]
const freshMerged = mergeTranscriptTimeline(freshAgPc, agPhoneHistory)
assert.equal(freshMerged.filter(x => x.kind === 'user').length, 1, 'fresh PC turn binds to first Antigravity transcript poll')
assert.equal(freshMerged.filter(x => x.kind === 'assistant').length, 1)

// Codex transcript parser skips bootstrap instructions and extracts real user/assistant turns + model.
const codexParsed = parseCodex([
  { type: 'turn_context', payload: { model: 'gpt-6.3-astra' } },
  { type: 'response_item', timestamp: '2026-12-13T09:18:15.200Z', payload: { type: 'message', id: 'msg_boot', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>rules</INSTRUCTIONS>' }] } },
  { type: 'response_item', timestamp: '2026-12-13T09:18:15.206Z', payload: { type: 'message', id: 'msg_u1', role: 'user', content: [{ type: 'input_text', text: '<legal-terminal-case-context>{}</legal-terminal-case-context>\n<legal-terminal-user-request>\n퇴고 좀 해봐\n</legal-terminal-user-request>' }] } },
  { type: 'response_item', timestamp: '2026-12-13T09:18:18.439Z', payload: { type: 'message', id: 'msg_a1', role: 'assistant', content: [{ type: 'output_text', text: '퇴고를 시작합니다.' }] } }
].map(JSON.stringify).join('\n'), 'codex-shared')
assert.equal(codexParsed.model, 'gpt-6.3-astra')
assert.deepEqual(codexParsed.messages.map(m => ({ id: m.id, role: m.role, text: m.text })), [
  { id: 'msg_u1', role: 'user', text: '퇴고 좀 해봐' },
  { id: 'msg_a1', role: 'assistant', text: '퇴고를 시작합니다.' }
])

const lines = [
  { type: 'user', uuid: 'u-1', message: { role: 'user', content: '원격 질문' } },
  { type: 'assistant', uuid: 'a-1', message: { role: 'assistant', id: 'same-model-message', content: [{ type: 'text', text: '첫 블록' }] } },
  { type: 'assistant', uuid: 'a-2', message: { role: 'assistant', id: 'same-model-message', content: [{ type: 'text', text: '다음 블록' }] } }
].map(JSON.stringify)
const full = parse(lines.join('\n'), 'shared-session').messages
assert.deepEqual(full.map(x => x.id), ['u-1', 'a-1', 'a-2'])
assert.deepEqual(parse(lines.slice(1).join('\n'), 'shared-session').messages, full.slice(1), 'native IDs survive tail truncation')
assert.equal(parse([...lines, '{"type":"assistant",'].join('\n'), 'shared-session').messages.length, 3, 'incomplete writes are retried next poll')
assert.deepEqual(parse(JSON.stringify({ type: 'user', uuid: 'attachment-only', message: { role: 'user', content: '[legal-terminal attachments]\n첨부 파일' } }), 'shared-session').messages,
  [{ id: 'attachment-only', role: 'user', text: '[첨부 자료]' }], 'attachment-only turns retain their identity')

// Claude stores API request blobs after real turns; their embedded messages are copies, not new turns.
const requestBlobs = [
  { role: 'user', content: '원격 질문' },
  { role: 'assistant', content: [{ type: 'text', text: '첫 블록' }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'loaded-tool', content: 'ok' }, { type: 'text', text: 'Tool loaded.' }] },
  { role: 'user', content: [{ type: 'text', text: '[Image: original 3750x1667, displayed at 2000x889. Multiply coordinates by 1.88 to map to original image.]' }] }
].map((message, index) => JSON.stringify({ type: 'api-request-blob', sessionId: 'shared-session', hash: `blob-${index}`, message }))
const withRequestBlobs = parse([...lines, ...requestBlobs].join('\n'), 'shared-session').messages
assert.deepEqual(withRequestBlobs, full, 'API request caches must not replay old questions, answers or tool metadata')
const displayed = history(full)
assert.equal(mergeTranscriptTimeline(displayed, history(withRequestBlobs)), displayed,
  'polling a transcript with newly written API cache records must leave the displayed conversation unchanged')
assert.deepEqual(parse([...lines, ...Array(101).fill(requestBlobs[0])].join('\n'), 'shared-session').messages, full,
  'request caches must not consume the 100-message history window')
assert.deepEqual(parse([...requestBlobs, ...lines].join('\n'), 'shared-session').messages, full,
  'real messages after request cache records retain their native IDs and order')

const service = ast('../src/main/agent/agent-service.ts')
const remotePromptLine = compile(helpers(service, ['remotePromptLine']), {}, 'remotePromptLine')
assert.equal(JSON.parse(remotePromptLine('첨부와 인용이 있는 요청', 'stable-user-id')).uuid, 'stable-user-id')
assert.equal(Object.hasOwn(JSON.parse(remotePromptLine('probe')), 'uuid'), false)

const component = panel.statements.find(node => node.name?.text === 'AgentPanel')
const pollEffect = component.body.statements.find(node => ts.isExpressionStatement(node) &&
  node.getText(panel).startsWith('useEffect(') && node.getText(panel).includes('liveHistoryPendingRef.current')).getText(panel)
const tick = () => new Promise(resolve => setImmediate(resolve))
let cleanup, event, interval, loads = 0, remembered = 0, resolveLoad, rejectLoad
const listeners = new Map()
let polled = []
let lastLoadOptions
const context = {
  useEffect: callback => { cleanup = callback() },
  provider: 'claude', resumeSessionId: 'shared-session', visible: true, status: 'idle',
  id: 'panel-id', ssh: undefined, agentLabel: 'Claude', historyLoadRef: { current: Promise.resolve() },
  liveHistoryPendingRef: { current: false },
  isActiveAgentStatus: status => ['working', 'waiting_permission', 'waiting_user'].includes(status),
  eventSessionId: event => event.sessionId,
  window: {
    lt: { agent: { onEvent: callback => { event = callback; return () => { event = undefined } } } },
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name)
  },
  document: {
    hidden: false,
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name)
  },
  setInterval: (callback, delay) => { assert.equal(delay, 2500); interval = callback; return 1 },
  clearInterval: () => { interval = undefined },
  loadSessionTranscript: (_id, _ssh, options) => {
    assert.equal(options.refresh, true)
    lastLoadOptions = options
    loads++
    return new Promise((resolve, reject) => { resolveLoad = resolve; rejectLoad = reject })
  },
  setResumedModel: () => {}, rememberPrompts: () => { remembered++ },
  transcriptToTimeline, mergeTranscriptTimeline,
  setItems: update => { polled = update(polled) }
}
compile(pollEffect, context, 'undefined')
await tick()
assert.equal(loads, 1)
interval(); listeners.get('focus')(); listeners.get('online')()
await tick()
assert.equal(loads, 1, 'focus and interval must not overlap reads')
resolveLoad({ sessionId: 'shared-session', messages: [user('first')] })
await tick()
assert.equal(polled.length, 1)
context.document.hidden = true
interval()
assert.equal(loads, 1, 'background windows do not poll')
context.document.hidden = false
listeners.get('visibilitychange')()
await tick()
assert.equal(loads, 2, 'returning to the foreground refreshes immediately')
event({ type: 'message:user', sessionId: 'panel-id' })
resolveLoad({ sessionId: 'shared-session', messages: [user('first'), user('stale')] })
await tick()
assert.equal(polled.length, 1, 'an old snapshot must not cross a new local turn')
interval()
assert.equal(loads, 2, 'active local turns suspend polling')
event({ type: 'status', sessionId: 'panel-id', status: 'done' })
interval()
await tick()
assert.equal(loads, 3)
rejectLoad(new Error('offline'))
await tick()
assert.equal(polled.length, 1)
interval()
await tick()
assert.equal(loads, 4, 'connection failure is retried')
cleanup()
const oldResolve = resolveLoad
context.resumeSessionId = 'other-session'
compile(pollEffect, context, 'undefined')
await tick()
assert.equal(loads, 4, 'remounting while a request is pending does not reuse the stale response')
oldResolve({ sessionId: 'shared-session', messages: [user('late')] })
await tick()
assert.equal(polled.length, 1, 'unmounted session cannot add stale messages')
interval()
await tick()
assert.equal(loads, 5)
resolveLoad(null)
await tick()
cleanup()
assert.equal(listeners.size, 0)
assert.equal(interval, undefined)
assert.equal(remembered, 0, 'polling must not reset prompt recall or its saved draft')
// Antigravity and Codex sessions also poll with their provider when visible and idle.
for (const activeProvider of ['antigravity', 'codex']) {
  Object.assign(context, { visible: true, status: 'idle', provider: activeProvider, resumeSessionId: `${activeProvider}-session` })
  compile(pollEffect, context, 'undefined')
  await tick()
  assert.equal(lastLoadOptions.provider, activeProvider, `${activeProvider} polls must pass provider`)
  resolveLoad(null)
  await tick()
  cleanup()
}
const loadsAfterProviders = loads
for (const inactive of [{ visible: false }, { visible: true, status: 'working' }, { status: 'idle', resumeSessionId: undefined }]) {
  Object.assign(context, inactive)
  compile(pollEffect, context, 'undefined')
  await tick()
  assert.equal(loads, loadsAfterProviders, 'only visible idle sessions with a resumeSessionId poll')
  assert.equal(interval, undefined)
}

console.log('Live history: alternating PC/mobile turns, repeated prompts, stable IDs, response updates and rich local data preserved')
console.log('Polling: focus/resume, hidden windows, active turns, single-flight, disconnect retries and stale completion guards pass')
