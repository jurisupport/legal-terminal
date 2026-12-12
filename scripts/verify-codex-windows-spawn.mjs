import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const serviceExports = {}
const source =
  readFileSync(new URL('../src/main/agent/agent-service.ts', import.meta.url), 'utf8') +
  '\nexport const __codexLaunchTest = { resolveWindowsCodexExecutable, localCodexSpawnSpec, localCodexLoginSpawnSpec, isCodexCliNotFound, cleanEnv };'
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText

const noop = () => {}
const ctx = {
  exports: serviceExports,
  console,
  process,
  Buffer,
  AbortController,
  URL,
  URLSearchParams,
  TextDecoder,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  require(name) {
    if (name === '@anthropic-ai/claude-agent-sdk') return { query: noop }
    if (name === '../jurisupport') return { getAgentMcpConnection: noop, agentMcpAccountEpoch: () => 0, onAgentMcpAccountChange: noop, listTodos: async () => [] }
    if (name === './agentMcp') return { MANAGED_MCP: 'm', MANAGED_MCP_ENV: 'M', managedToolName: noop, managedToolDecision: noop, managedMcpApproval: noop, managedDisallowedTools: () => [], claudeManagedServers: noop, codexManagedConfig: noop, redactManagedSecrets: (v) => v }
    if (name === './projectMcpConfig') return { PROJECT_MCP: 'p', PROJECT_MCP_ENV: 'P', projectToolName: noop, projectToolDecision: noop, projectMcpToken: noop, projectDisallowedTools: () => [], claudeProjectServers: noop, codexProjectConfig: noop }
    if (name === '../projectAgent') return { acquireProjectMcp: noop, releaseProjectMcp: noop, disposeProjectMcp: noop, getProjectAgentContext: noop, getProjectWorkspace: noop, forwardProjectMcp: noop }
    if (name === './antigravity') return { ANTIGRAVITY_LOGIN_MESSAGE: '', ANTIGRAVITY_REMOTE_LOGIN_MESSAGE: '', antigravityExecutable: () => 'agy', remoteAntigravityCommand: noop, runAntigravityTurn: noop, runRemoteAntigravityTurn: noop }
    if (name === './agentExecutionLock') return { AGENT_BUSY_MESSAGE: 'busy', agentExecutionArgs: () => [], agentExecutionCommand: () => '' }
    if (name === './remoteAgentTransport') return { RemoteAgentTransport: class {}, probeRemoteAgentRun: noop }
    if (name === '../../shared/media') return { normalizeMediaSelection: noop, mediaSelectionText: noop }
    if (name === '../../shared/caseWorkFolder') return { isHomeLikeFolder: () => false }
    if (name === './claudeTranscriptMove') return { moveClaudeTranscript: async () => ({ ok: true, moved: false }) }
    if (name === './agentPrompt') return { currentAgentContext: async () => '', prependAgentContext: (_c, p) => p }
    if (name === '../sessions') return { rememberSessionMeta: async () => {}, readSessionTokenUsage: async () => null, sessionDepartment: () => undefined }
    if (name === './agentProgress') return { codexTurnRunStatus: () => 'idle', codexWorkStepStatus: () => 'completed' }
    if (name === '../sshOptions') return { buildSshArgs: () => [], getControlPathForProfile: () => '' }
    return require(name)
  }
}

vm.runInNewContext(compiled, ctx)
const {
  resolveWindowsCodexExecutable,
  localCodexSpawnSpec,
  localCodexLoginSpawnSpec,
  isCodexCliNotFound,
  cleanEnv
} = serviceExports.__codexLaunchTest

// 1. Windows npm codex.cmd on Path with spaces must run via cmd.exe /d /s /c with windowsVerbatimArguments.
const npmCmdPath = 'C:\\Users\\My Name\\AppData\\Roaming\\npm\\codex.cmd'
const cmdSpec = localCodexSpawnSpec(['app-server'], {
  platform: 'win32',
  env: {
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    Path: 'C:\\Windows\\System32;"C:\\Users\\My Name\\AppData\\Roaming\\npm"'
  },
  exists: (candidate) => candidate === npmCmdPath
})
assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe')
assert.equal(cmdSpec.windowsVerbatimArguments, true)
assert.deepEqual([...cmdSpec.args], ['/d', '/s', '/c', `""${npmCmdPath}" app-server"`])

// 2. Windows auth status with codex.cmd resolved via APPDATA\npm fallback.
const appDataCmd = 'C:\\Users\\ytk\\AppData\\Roaming\\npm\\codex.cmd'
const statusSpec = localCodexSpawnSpec(['login', 'status'], {
  platform: 'win32',
  env: { Path: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\ytk\\AppData\\Roaming' },
  exists: (candidate) => candidate === appDataCmd
})
assert.equal(statusSpec.command, 'cmd.exe')
assert.equal(statusSpec.windowsVerbatimArguments, true)
assert.deepEqual([...statusSpec.args], ['/d', '/s', '/c', `"${appDataCmd} login status"`])

// 3. Windows native codex.exe spawns directly without cmd.exe.
const nativeExe = 'C:\\Users\\ytk\\.cargo\\bin\\codex.exe'
const exeSpec = localCodexSpawnSpec(['app-server'], {
  platform: 'win32',
  env: { Path: 'C:\\Users\\ytk\\.cargo\\bin;C:\\Users\\ytk\\AppData\\Roaming\\npm' },
  exists: (candidate) => candidate === nativeExe || candidate === appDataCmd
})
assert.equal(exeSpec.command, nativeExe)
assert.deepEqual([...exeSpec.args], ['app-server'])
assert.equal(exeSpec.windowsVerbatimArguments, undefined)

// 4. Windows fallback when Codex is not found delegates to cmd.exe with bare `codex` and recognizes exit 9009.
const missingSpec = localCodexSpawnSpec(['login', 'status'], {
  platform: 'win32',
  env: { Path: 'C:\\Windows\\System32' },
  exists: () => false
})
assert.equal(missingSpec.command, 'cmd.exe')
assert.equal(missingSpec.windowsVerbatimArguments, true)
assert.deepEqual([...missingSpec.args], ['/d', '/s', '/c', '"codex login status"'])
assert.equal(isCodexCliNotFound(9009, '', 'win32'), true)
assert.equal(isCodexCliNotFound(9009, '', 'darwin'), false)
assert.equal(isCodexCliNotFound(127, '', 'darwin'), true)
assert.equal(isCodexCliNotFound(1, "'codex' is not recognized as an internal or external command", 'win32'), true)

// 5. Windows login command wraps resolved path with call and quotes paths with spaces.
const loginSpec = localCodexLoginSpawnSpec({
  platform: 'win32',
  env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', Path: 'C:\\Users\\My Name\\AppData\\Roaming\\npm' },
  exists: (candidate) => candidate === npmCmdPath
})
assert.equal(loginSpec.command, 'C:\\Windows\\System32\\cmd.exe')
assert.equal(loginSpec.windowsVerbatimArguments, true)
assert.deepEqual([...loginSpec.args], [
  '/d',
  '/s',
  '/c',
  `"call "${npmCmdPath}" logout >NUL 2>&1 & call "${npmCmdPath}" login --device-auth"`
])

// 6. cleanEnv on Windows preserves Path without injecting POSIX PATH.
const winEnv = cleanEnv('win32', {
  Path: 'C:\\Windows\\System32;C:\\Users\\ytk\\AppData\\Roaming\\npm',
  CLAUDECODE: '1',
  LEGAL_TERMINAL_BROWSER_TOKEN: 'secret'
})
assert.equal(winEnv.Path, 'C:\\Windows\\System32;C:\\Users\\ytk\\AppData\\Roaming\\npm')
assert.equal(winEnv.PATH, undefined)
assert.equal(winEnv.CLAUDECODE, undefined)
assert.equal(winEnv.LEGAL_TERMINAL_BROWSER_TOKEN, undefined)

// 7. macOS/Linux behavior remains unchanged.
const macSpec = localCodexSpawnSpec(['app-server'], { platform: 'darwin', executionArgs: ['-c', 'lock'] })
assert.equal(macSpec.command, 'python3')
assert.deepEqual([...macSpec.args], ['-c', 'lock', 'codex', 'app-server'])
const macDirect = localCodexSpawnSpec(['login', 'status'], { platform: 'darwin' })
assert.equal(macDirect.command, 'codex')
assert.deepEqual([...macDirect.args], ['login', 'status'])
const macEnv = cleanEnv('darwin', { PATH: '/usr/bin' })
assert.equal(macEnv.PATH, '/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/usr/bin')
const macFinderEnv = cleanEnv('darwin', { HOME: '/Users/test', PATH: '/usr/bin:/bin' })
assert.equal(macFinderEnv.PATH, '/Users/test/.local/bin:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/usr/bin:/bin')
const macShellEnv = cleanEnv('darwin', { HOME: '/Users/test', PATH: '/Users/test/.local/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin' })
assert.equal(macShellEnv.PATH, '/Users/test/.local/bin:/usr/local/bin:/opt/homebrew/bin:/opt/local/bin:/usr/bin')
assert.equal(resolveWindowsCodexExecutable({ Path: '' }, () => false), undefined)

console.log('windows codex spawn resolution, quoting, not-found detection, and PATH preservation passed')
