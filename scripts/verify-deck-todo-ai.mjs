// Exercise the actual renderer handler with synthetic workspaces, agents and todos.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
const code = (start, end) => {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + 1)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}
const legacy = code('const sendTodoToWorkBoard =', 'const activeCaseWorkspaceTab =')
assert.match(legacy, /sendImmediately: false/)
assert.match(code("case 'todo_start_ai':", '\n      }'), /sendTodoToWorkBoard\(target\)/)
assert.match(code("case 'todo_run_ai':", '\n      }'), /runDeckTodo/)
const js = ts.transpileModule(code('const todoWorkPrompt =', 'const sendTodoToWorkBoard =') +
  code('async function runDeckTodo(', 'async function startCaseTask(') + '\nrunDeckTodo',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

const panel = readFileSync(new URL('../src/renderer/src/agent/AgentPanel.tsx', import.meta.url), 'utf8')
const readyEffect = panel.match(/useEffect\((\(\) => \{\s+if \(!onTaskReady\)[\s\S]*?\n  \}), \[onTaskReady,/)[1]
const ready = { sessionReady: true, error: '', usesAgentAuth: true, authChecking: false, authStatus: 'authenticated',
  sendBlockedReason: '', queuesNewInput: false, input: '', attachments: [], quotedMessage: null, pendingHandoff: null }
const evaluate = (state) => {
  const result = []
  runInNewContext(`(${readyEffect})()`, { ...ready, ...state, onTaskReady: (error) => result.push(error || 'ready') })
  return result
}
assert.deepEqual(evaluate({}), ['ready'])
assert.deepEqual(evaluate({ sessionReady: false }), [])
assert.deepEqual(evaluate({ authChecking: true }), [])
for (const state of [{ error: 'failed' }, { authStatus: 'unauthenticated' }, { sendBlockedReason: 'blocked' },
  { queuesNewInput: true }, { input: 'existing' }, { attachments: [{}] }, { quotedMessage: {} }, { pendingHandoff: {} }]) {
  const result = evaluate(state)
  assert.equal(result.length, 1)
  assert.notEqual(result[0], 'ready')
}

function fixture(options = {}) {
  const task = { id: 't', title: '서면 검토', caseId: 'case-1', caseName: '합성 사건', status: 'pending', version: 2, ...options.task }
  const tab = { id: 'workspace', meta: { jsId: task.caseId }, drafts: '/drafts' }
  const existing = { id: 'existing', title: '이미 작업 중', kind: 'agent', caseTabId: tab.id, jsId: task.caseId }
  const tabs = { current: [existing] }
  const calls = []
  const account = { current: 1 }
  const ready = { current: new Map() }
  const actions = { current: new Map() }
  const create = (cwd) => {
    const agent = { id: 'new', cwd, caseTabId: tab.id, jsId: task.caseId, kind: 'agent', createdAt: Date.now() }
    tabs.current.push(agent)
    actions.current.set(agent.id, { broadcast: async ({ text }) => {
      calls.push(['send', text])
      if (options.switched) account.current++
      return { ok: !options.failed, error: 'send failed' }
    } })
    queueMicrotask(() => ready.current.get(agent.id)?.(options.blocked ? 'login' : undefined))
    return agent
  }
  const context = {
    isOpenTodoStatus: status => ['pending', 'open', 'in_progress'].includes(status),
    deckAgentReady: ready, deckRunPending: { current: false }, inlineActionsRef: actions, todoAccountGeneration: account,
    todoFolderLinksRef: { current: options.folder ? { t: { path: '/drafts' } } : {} },
    activeCaseTabIdRef: { current: tab.id }, termTabsRef: tabs, termStatusRef: { current: new Map([['existing', 'working']]) },
    openTaskWorkspace: async () => ({ task: { ...task, ...options.live }, tab }),
    createInlineAgent: (caseId) => { assert.equal(caseId, tab.id); return create(tab.drafts) },
    generalChatDirectory: '/legal-terminal-general', createCase: create, caseOpenProfileId: () => undefined,
    sshProfiles: [], caseOpenTarget: 'local', setMode() {}, setCompareWideGroupId() {}, setSessionBoardView() {},
    hasLocalTermWork: agent => options.busy || agent.id === 'existing', caseIdForTerm: term => term.caseTabId,
    setTermTabs: update => { tabs.current = update(tabs.current) }, sameTodoFolderPath: (a, b) => a === b,
    todoFolderDisplayName: () => '연결 폴더', todoSnapshot: { refresh() {} }, setTodoNonce() {},
    window: { setTimeout, clearTimeout, lt: { todo: { get: async () => ({ ok: true, todo: { ...task, ...options.live } }) } } },
    applyTodoStatusChange: async (item, status) => { calls.push([status, item.id]); return { changed: true } },
    appToast() {}
  }
  return { run: runInNewContext(js, context), task, calls, tabs }
}

for (const options of [{}, { task: { status: "open" } }, { task: { caseId: null } }, { task: { caseId: null }, folder: true }]) {
  const { run, task, calls, tabs } = fixture(options)
  await Promise.all([run(task), run(task)])
  await run(task)
  assert.deepEqual(calls.map(([kind]) => kind), ['send', 'in_progress'])
  assert.match(calls[0][1], /서면 검토/)
  assert.match(calls[0][1], /합성 사건/)
  assert.equal(tabs.current.length, 2)
  assert.equal(tabs.current[1].cwd, task.caseId || options.folder ? '/drafts' : '/legal-terminal-general')
}
for (const options of [{ failed: true }, { switched: true }, { task: { status: 'in_progress' } }]) {
  const { run, task, calls } = fixture(options)
  await run(task)
  assert.deepEqual(calls.map(([kind]) => kind), ['send'])
}
for (const options of [{ blocked: true }, { busy: true }, { live: { caseId: 'other' } }, { live: { status: 'completed' } }]) {
  const { run, task, calls } = fixture(options)
  await run(task)
  assert.deepEqual(calls, [])
}
console.log('Deck AI launch, duplicate suppression, workspace, send and status checks passed')
