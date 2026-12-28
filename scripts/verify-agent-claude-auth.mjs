// No account access: exercise the actual auth handlers with synthetic CLI processes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'

const service = readFileSync(new URL('../src/main/agent/agent-service.ts', import.meta.url), 'utf8')
const panel = readFileSync(new URL('../src/renderer/src/agent/AgentPanel.tsx', import.meta.url), 'utf8')
function handler(name) {
  const source = service.match(new RegExp(`(?:export )?function ${name}\\([^]*?\\n}`))?.[0]
  assert.ok(source, `Missing handler: ${name}`)
  return source.replace(/^export /, '')
}
const events = [], launches = [], turns = [], usageChecks = []
const browserRequests = []
const loginUrl = 'https://claude.com/cai/oauth/authorize?code=true&client_id=test&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile&code_challenge=test&code_challenge_method=S256&state=example'
const sessions = new Map()
class FakeProcess extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  stdin = new EventEmitter()
  kill() { this.emit('close', null) }
}
const processInfo = { platform: 'win32', env: {} }
const bundled = 'C:\\Program Files\\Legal Terminal\\claude.exe'
const context = vm.createContext({
  process: processInfo, Buffer, queueMicrotask, sessions, URL,
  shell: { openExternal: async (url, options) => {
    browserRequests.push({ url, activate: options.activate })
    if (processInfo.platform === 'win32') throw Error('no default browser')
  } },
  spawn: (...args) => { const child = new FakeProcess(); launches.push({ args, child }); return child },
  localClaudeAuthExecutable: () => bundled,
  cleanEnv: () => ({}),
  emit: (_session, event) => events.push(event),
  sshErrorMessage: error => error.message,
  asRecord: value => value && typeof value === 'object' ? value : undefined,
  stringValue: value => typeof value === 'string' ? value : undefined,
  sshBin: 'ssh', sshArgs: (_ssh, opts) => opts?.controlMaster ? ['ControlMaster=auto'] : [], remoteClaudeAuthStatusCommand: () => 'remote auth status',
  remoteClaudeAuthCommand: () => 'remote auth login', stopClaudeAuthCallbackForward() {},
  emitCurrentSessionStatus() {},
  handleAssistantMessage() {}, handleResultMessage() {}, emitProcessEvent() {},
  refreshClaudeUsageSummary: session => usageChecks.push(session.id),
  rememberClaudeUsageSummary() {}, accumulateResultUsage() {}, recordTurnCost() {}, hasRunningClaudeTasks: () => false,
  maybeGenerateSessionTitle() {}, scheduleWorkSummary() {},
  projectSessionError() {}, isEmptyAgentInput: input => !input.text,
  startAgentTurn: (session, input) => turns.push({ session, input })
})
const names = ['projectWorkspaceUpdating', 'isAuthFailureOutput', 'loggedInFromAuthStatusOutput', 'emitAuthStatus',
  'stripAnsi', 'cleanProcessText', 'completeAuthOutputLines', 'extractUrls', 'isCompleteClaudeAuthUrl',
  'remoteClaudeAuthOutput', 'emitAuthOutput', 'openClaudeAuthUrls', 'launchClaudeAuthPage',
  'refreshAgentAuthStatus', 'startAgentAuthLogin', 'startNextQueuedMessage', 'handleSdkMessage',
  'handleResultMessage', 'sendAgentMessage', 'parseSideQueryOutput']
const workspaceUpdateState = ['projectWorkspaceUpdates', 'PROJECT_WORKSPACE_UPDATING'].map(name => {
  const source = service.match(new RegExp(`const ${name} = [^\\n]+`))?.[0]
  assert.ok(source, `Missing project update state: ${name}`)
  return source
}).join('\n')
vm.runInContext(ts.transpileModule(workspaceUpdateState + '\n' + names.map(handler).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText, context)
const expired = 'Failed to authenticate: OAuth session expired and could not be refreshed'
assert.equal(context.isAuthFailureOutput(expired), true, 'recognize the screenshot error')
assert.equal(context.isAuthFailureOutput('authentication_failed'), true)
assert.equal(context.isAuthFailureOutput('API Error: 429 rate limit exceeded'), false)
// Title and summary questions run on the session's own login: the server's JSON answer, its login failure, and other errors.
const sideQuery = (stdout, stderr = '') => JSON.parse(JSON.stringify(context.parseSideQueryOutput(stdout, stderr)))
assert.deepEqual(sideQuery('banner\n{"type":"result","subtype":"success","is_error":false,"result":"임차권등기명령 신청서"}'), { text: '임차권등기명령 신청서' })
assert.deepEqual(sideQuery('{"type":"result","subtype":"success","is_error":true,"result":"' + expired + '"}'), { authFailed: true })
assert.deepEqual(sideQuery('{"type":"result","subtype":"success","is_error":true,"result":"Prompt is too long"}'), {})
assert.deepEqual(sideQuery('', 'Not logged in · Please run /login'), { authFailed: true })
assert.deepEqual(sideQuery('', 'ssh: connect to host timed out'), {})

for (const platform of ['win32', 'darwin']) {
  processInfo.platform = platform
  const session = { id: platform, provider: 'claude', source: 'local', cwd: '/project workspace', queue: [] }
  sessions.set(session.id, session)
  context.refreshAgentAuthStatus(session)
  assert.equal(session.authStatus, 'checking')
  let launch = launches.at(-1)
  assert.equal(launch.args[0], bundled)
  assert.deepEqual(Array.from(launch.args[1]), ['auth', 'status'])
  assert.equal(launch.args[2].cwd, session.cwd)
  assert.equal(launch.args[2].shell, undefined, 'native binary paths must not be shell-interpreted')
  launch.child.stdout.emit('data', Buffer.from('{"loggedIn":true}'))
  launch.child.emit('close', 0)
  assert.equal(session.authStatus, 'authenticated')

  assert.equal(usageChecks.at(-1), session.id, 'check both plan windows as soon as Claude login is confirmed')
  context.handleSdkMessage(session, { type: 'assistant', error: 'authentication_failed', message: { content: [] } })
  assert.equal(session.authStatus, 'unauthenticated', 'an expired live session must invalidate the old auth status')
  session.authStatus = 'authenticated'
  context.handleSdkMessage(session, { type: 'result', subtype: 'success', is_error: true, result: expired })
  assert.equal(session.authStatus, 'unauthenticated')
  assert.equal(events.at(-1).message, expired, 'show the failure rather than a misleading success subtype')
  assert.equal(session.turnCount, undefined, 'failed results must not count as a completed turn')
  session.authStatus = 'authenticated'
  context.handleSdkMessage(session, { type: 'result', subtype: 'error_during_execution', errors: [expired] })
  assert.equal(session.authStatus, 'unauthenticated')
  session.authStatus = 'authenticated'
  context.handleSdkMessage(session, { type: 'assistant', message: { content: [{ type: 'text', text: expired }] } })
  assert.equal(session.authStatus, 'authenticated', 'ordinary answers about auth must not invalidate login')

  session.authStatus = 'unauthenticated'
  assert.equal(context.sendAgentMessage(session.id, { text: 'retry' }).ok, false, 'reject new requests until re-login')
  session.queue.push({ queueId: 'queued', input: { text: 'next request' } })
  const before = turns.length
  context.startNextQueuedMessage(session)
  assert.equal(session.queue.length, 1, 'keep queued requests until login succeeds')
  assert.equal(turns.length, before)
  assert.equal(context.startAgentAuthLogin(session.id).ok, true)
  launch = launches.at(-1)
  assert.equal(launch.args[0], bundled)
  assert.deepEqual(Array.from(launch.args[1]), ['auth', 'login', '--claudeai'])
  assert.equal(launch.args[2].cwd, session.cwd)
  assert.equal(launch.args[2].shell, undefined)
  assert.equal(context.startAgentAuthLogin(session.id).ok, false, 'do not start a second login')
  const opens = browserRequests.length
  launch.child.stdout.emit('data', Buffer.from(loginUrl.replace('claude.com', 'example.org') + '\n'))
  launch.child.stdout.emit('data', Buffer.from('If the browser did not open, visit: ' + loginUrl.slice(0, -3)))
  launch.child.stderr.emit('data', Buffer.from('waiting\n'))
  assert.equal(browserRequests.length, opens, 'do not launch unrelated, incomplete or cross-stream links')
  launch.child.stdout.emit('data', Buffer.from(loginUrl.slice(-3) + '\r\nPaste code here if prompted > '))
  launch.child.stderr.emit('data', Buffer.from(loginUrl + '\n'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(browserRequests.slice(opens), [{ url: loginUrl, activate: true }])
  assert.ok(events.some(event => event.sessionId === session.id && event.urls?.[0] === loginUrl))
  assert.equal(events.some(event => event.sessionId === session.id && event.browserOpenFailed), platform === 'win32')
  launch.child.emit('close', 0)
  const status = launches.at(-1)
  status.child.stdout.emit('data', Buffer.from('{"loggedIn":true}'))
  status.child.emit('close', 0)
  await new Promise(resolve => queueMicrotask(resolve))
  assert.equal(session.authStatus, 'authenticated')
  assert.equal(session.authProcess, undefined)
  assert.equal(session.queue.length, 0)
  assert.equal(turns.length, before + 1, 'resume the queued request exactly once')

  assert.equal(context.startAgentAuthLogin(session.id).ok, true)
  const retry = launches.at(-1).child
  launch.child.stdout.emit('data', Buffer.from(loginUrl + '\n'))
  const end = platform === 'darwin' ? '\x1b\\' : '\x07'
  retry.stderr.emit('data', Buffer.from('\x1b]8;;' + loginUrl.slice(0, 34)))
  assert.equal(browserRequests.length, opens + 1)
  retry.stderr.emit('data', Buffer.from(loginUrl.slice(34) + end + 'Sign in\x1b]8;;' + end))
  assert.deepEqual(browserRequests.slice(opens + 1), [{ url: loginUrl, activate: true }], 'split terminal links can be reopened on retry')
  retry.emit('close', 1)
  launches.at(-1).child.emit('close', 1)

  context.refreshAgentAuthStatus(session)
  launches.at(-1).child.stdout.emit('data', Buffer.from('{"loggedIn":false}'))
  launches.at(-1).child.emit('close', 1)
  assert.equal(session.authStatus, 'unauthenticated')
  context.refreshAgentAuthStatus(session)
  launches.at(-1).child.emit('error', Object.assign(new Error('missing binary'), { code: 'ENOENT' }))
  launches.at(-1).child.emit('close', -1)
  assert.equal(session.authStatus, 'unavailable')
}

const changingProject = { id: 'changing-project', provider: 'claude', source: 'local', cwd: '/project',
  workspaceContext: { kind: 'project', projectId: 'project-1' }, queue: [{ queueId: 'preserved', input: { text: 'later' } }] }
sessions.set(changingProject.id, changingProject)
vm.runInContext("projectWorkspaceUpdates.add('project-1')", context)
const launchCount = launches.length, turnCount = turns.length
assert.equal(context.sendAgentMessage(changingProject.id, { text: 'wait for folder change' }).ok, false)
assert.equal(context.startAgentAuthLogin(changingProject.id).ok, false)
context.startNextQueuedMessage(changingProject)
assert.equal(launches.length, launchCount, 'folder update must not launch login')
assert.equal(turns.length, turnCount, 'folder update must not start queued work')
assert.equal(changingProject.queue.length, 1, 'queued work is retained during folder update')
vm.runInContext("projectWorkspaceUpdates.delete('project-1')", context)

const remote = { id: 'remote', provider: 'claude', source: 'ssh', ssh: {}, queue: [] }
sessions.set(remote.id, remote)
context.refreshAgentAuthStatus(remote)
assert.equal(launches.at(-1).args[0], 'ssh')
assert.equal(context.startAgentAuthLogin(remote.id).ok, true)
assert.equal(launches.at(-1).args[0], 'ssh', 'remote sessions still authenticate on their own host')
const sshLogin = launches.at(-1).child
const sshOpenCount = browserRequests.length
sshLogin.stdout.emit('data', Buffer.from('__LT_CLAUDE_AUTH_PID__=42\r\n'))
sshLogin.stdout.emit('data', Buffer.from(loginUrl + ' Paste code here if prompted > '))
assert.deepEqual(browserRequests.slice(sshOpenCount), [{ url: loginUrl, activate: true }], 'manual SSH login opens immediately without waiting for port forwarding')
sshLogin.emit('close', 0)
launches.at(-1).child.stdout.emit('data', Buffer.from('{"loggedIn":true}'))
launches.at(-1).child.emit('close', 0)

const shortUrl = 'https://claude.ai/oauth/authorize?z-' + 'aB_7-'.repeat(8) + 'abc'
for (const invalid of [shortUrl.slice(0, -1), shortUrl + 'x', shortUrl + '&extra=1', shortUrl + '#fragment',
  shortUrl.replace('claude.ai', 'example.org'), shortUrl.replace('https:', 'http:'), shortUrl.replace('z-', 'x-')]) {
  assert.equal(context.isCompleteClaudeAuthUrl(invalid), false)
}
assert.equal(context.startAgentAuthLogin(remote.id).ok, true)
const shortLogin = launches.at(-1)
const shortOpens = browserRequests.length
shortLogin.child.stdout.emit('data', Buffer.from('__LT_CLAUDE_AUTH_PID__=43\r\nIf the browser didn\'t open, visit:\r\n' + shortUrl.slice(0, -4)))
assert.equal(browserRequests.length, shortOpens)
shortLogin.child.stdout.emit('data', Buffer.from(shortUrl.slice(-4) + '\r\nPaste code here if prompted > '))
shortLogin.child.stderr.emit('data', Buffer.from(shortUrl + '\n'))
assert.deepEqual(browserRequests.slice(shortOpens), [{ url: shortUrl, activate: true }], 'open a complete short Claude link only once')
assert.ok(events.some(event => event.sessionId === remote.id && event.urls?.[0] === shortUrl))
assert.ok(shortLogin.args[1].includes('none') && !shortLogin.args[1].includes('ControlMaster=auto'), 'keep login independent of shared SSH sessions')
shortLogin.child.emit('close', 255)
const failure = events.findLast(event => event.type === 'auth:done')
assert.equal(failure.ok, false)
assert.match(failure.message, /SSH.*\/login/)
launches.at(-1).child.emit('close', 1)
assert.equal(context.startAgentAuthLogin(remote.id).ok, true)
launches.at(-1).child.stdout.emit('data', Buffer.from('__LT_CLAUDE_AUTH_PID__=44\n' + shortUrl + '\n'))
assert.equal(browserRequests.length, shortOpens + 2, 'a new login can open the browser after SSH disconnects')
assert.match(panel, /const usesAgentAuth = provider === 'claude' \|\| provider === 'codex'/)

const require = createRequire(import.meta.url)
const sdkRequire = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'))
const binaryName = process.platform === 'win32' ? 'claude.exe' : 'claude'
const resolver = vm.createContext({ process, createRequire, require, dirname, join,
  CLAUDE_AGENT_SDK_BINARY_BY_PLATFORM: { [process.platform]: binaryName },
  packagedClaudeAgentSdkExecutable: () => undefined })
vm.runInContext(ts.transpileModule(handler('localClaudeAuthExecutable'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 }
}).outputText, resolver)
assert.equal(resolver.localClaudeAuthExecutable(), join(dirname(sdkRequire.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), binaryName), 'development uses the installed SDK binary')
resolver.packagedClaudeAgentSdkExecutable = () => bundled
assert.equal(resolver.localClaudeAuthExecutable(), bundled, 'installed apps prefer their unpacked SDK binary')
console.log('Claude auth: Windows/macOS browser launch, split links, retry, expiry, queue, missing CLI and SSH routing passed (no account access)')
