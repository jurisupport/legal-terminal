// Verifies the redefined Department feature:
// 1. Single-mode (2-step) direct execution with rules, tools, and defaultModel (no delegation)
// 2. Atomic saveDepartmentBundle (writes specialist files + department list in one transaction)
// 3. Workspace-scoped routines separated from office-wide department definitions
// 4. AI Department Wizard parser & fallback safety invariants (read-only tool enforcement, overlap warnings, unique names)
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { effectiveDepartmentMode } from '../src/shared/workBoard.ts'

const dir = await mkdtemp(join(tmpdir(), 'dept-redefinition-'))
const office = join(dir, 'office-departments')
const claudeDir = join(dir, 'claude-home')
process.env.LEGAL_TERMINAL_DEPARTMENTS_DIR = office
process.env.CLAUDE_CONFIG_DIR = claudeDir
const require = createRequire(import.meta.url)

// Bundle WorkBoard with mocked runner/remote/todos.
const { outputFiles: wbFiles } = await build({
  entryPoints: ['src/main/workBoard.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [{
    name: 'mock-deps',
    setup(b) {
      b.onResolve({ filter: /^\.\/workBoardRunner$/ }, () => ({ path: 'runner', namespace: 'mock' }))
      b.onResolve({ filter: /^\.\/remoteFs$/ }, () => ({ path: 'remote', namespace: 'mock' }))
      b.onResolve({ filter: /^\.\/workBoard(?:Todos|Scope)$/ }, ({ path }) => ({ path, namespace: 'mock' }))
      b.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({
        contents: path === 'remote'
          ? 'export {}'
          : path === 'runner'
            ? 'export const listBoardAgents=async()=>globalThis.__deptAgents;export const boardRunCost=e=>e?.costUsd;export const runBoardAgent=i=>globalThis.__deptRun(i)'
            : 'const fail=async()=>{throw Error("unexpected todo access")};export const readBoardTodos=fail,readBoardMcpTodos=fail,getBoardTodoAccount=fail,verifyBoardTodoScope=fail'
      }))
    }
  }]
})

// Bundle departmentWizard with mocked SDK/agent-service so parser & fallback can be tested deterministically.
const { outputFiles: wizFiles } = await build({
  entryPoints: ['src/main/departmentWizard.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  plugins: [{
    name: 'mock-sdk',
    setup(b) {
      b.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: 'sdk', namespace: 'mock' }))
      b.onResolve({ filter: /^\.\/agent\/agent-service$/ }, () => ({ path: 'agent-svc', namespace: 'mock' }))
      b.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({
        contents: path === 'sdk'
          ? 'export const query=()=>{throw Error("offline")}'
          : 'export const cleanEnv=()=>({});export const packagedClaudeAgentSdkExecutable=()=>undefined'
      }))
    }
  }]
})

const runs = []
globalThis.__deptAgents = []
globalThis.__deptRun = async (input) => {
  runs.push({
    title: input.task.title,
    delegation: input.delegation,
    department: input.department
  })
  return { text: '## 결론\n단일 부서 직접 완료 SINGLE_OK', costUsd: 0.1 }
}

const wbMod = { exports: {} }
new Function('module', 'exports', 'require', wbFiles[0].text)(wbMod, wbMod.exports, require)
const { WorkBoard } = wbMod.exports

const wizMod = { exports: {} }
new Function('module', 'exports', 'require', wizFiles[0].text)(wizMod, wizMod.exports, require)
const { fallbackDepartmentDraft, parseDepartmentDraftJson } = wizMod.exports

let board
try {
  // 1. effectiveDepartmentMode defaults & explicit modes
  assert.equal(effectiveDepartmentMode({ agents: [] }), 'single')
  assert.equal(effectiveDepartmentMode({ agents: ['a'] }), 'team')
  assert.equal(effectiveDepartmentMode({ mode: 'single', agents: ['a'] }), 'single')
  assert.equal(effectiveDepartmentMode({ mode: 'team', agents: [] }), 'team')

  // 2. Wizard JSON parser safety & fallback
  const existing = [{ name: '송무지원팀', color: '#376ac6', description: '사건 기록 분석과 판례 조사', agents: [] }]
  const parsed = parseDepartmentDraftJson(
    '```json\n{"name":"송무지원팀","color":"#148369","description":"사건 기록 분석과 판례 조사","rules":"출처 필수","mode":"single","defaultModel":"opus","tools":{"korean-law":"allow","bash":"allow","mcp":"ask"},"members":[]}\n```',
    { goal: '판례 조사' },
    existing
  )
  assert.ok(parsed)
  assert.equal(parsed.draft.name, '송무지원팀 2', 'deduplicates existing team name')
  assert.equal(parsed.draft.tools['korean-law'], 'allow')
  assert.equal(parsed.draft.tools.bash, undefined, 'never allows non-read-only bash without approval')
  assert.equal(parsed.draft.tools.mcp, 'ask')
  assert.ok(parsed.overlapWarnings.length > 0, 'detects overlapping description with existing department')

  const fb = fallbackDepartmentDraft({ goal: '계약서 독소 조항 검토', wantTeam: true }, existing)
  assert.equal(fb.usedFallback, true)
  assert.equal(fb.draft.mode, 'team')
  assert.equal(fb.draft.members.length, 2)

  // 3. WorkBoard single-mode execution + atomic bundle save + workspace-scoped routines
  const folder = join(dir, 'tasks')
  const privateDir = join(dir, 'profile')
  board = new WorkBoard(dir, folder, privateDir, () => {})
  await board.start()

  await board.saveDepartmentBundle({
    teams: [
      {
        name: '계약자문팀',
        color: '#148369',
        mode: 'single',
        defaultModel: 'opus',
        description: '계약서 리스크 검토',
        rules: '단일 부서 규칙 SINGLE_RULE',
        tools: { 'korean-law': 'allow' },
        agents: []
      },
      {
        name: '송무팀',
        color: '#376ac6',
        mode: 'team',
        description: '판례 및 사실관계 협업',
        rules: '팀 규칙',
        agents: ['판례-조사원']
      }
    ],
    newMembers: [
      { name: '판례-조사원', description: '대법원 판례 조사', prompt: '판례를 조사한다', model: 'opus' }
    ]
  })

  // Verify specialist file was written atomically beside teams.yaml.
  const specialistFile = await readFile(join(claudeDir, 'agents', '판례-조사원.md'), 'utf8')
  assert.match(specialistFile, /name: 판례-조사원/)
  const teamsYaml = await readFile(join(office, 'teams.yaml'), 'utf8')
  assert.match(teamsYaml, /mode: single/)
  assert.match(teamsYaml, /default_model: opus/)

  // Run a single-mode department task — must NOT set delegation and must pass role: 'single' + defaultModel.
  await board.add([{ title: '계약서 검토', body: '독소 조항 검토', team: '계약자문팀', approval: 'none' }])
  const start = Date.now()
  while (Date.now() - start < 4000) {
    const snap = await board.snapshot()
    if (snap.tasks.some((t) => t.title === '계약서 검토' && t.status === 'done')) break
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(runs.length, 1)
  assert.equal(runs[0].delegation, undefined, 'single-mode department runs directly without head delegation')
  assert.deepEqual(runs[0].department, {
    team: '계약자문팀',
    role: 'single',
    rules: '단일 부서 규칙 SINGLE_RULE',
    defaultModel: 'opus',
    tools: { 'korean-law': 'allow' }
  })

  // Workspace-scoped routines saved to board's routines.yaml (NOT teams.yaml) and triggered cleanly.
  await board.saveRoutines([
    { id: 'morning-check', team: '계약자문팀', title: '아침 계약 점검', body: '진행 중인 계약 검토 정리', time: '00:00', days: 'daily', approval: 'none' }
  ])
  const routinesYaml = await readFile(join(folder, 'routines.yaml'), 'utf8')
  assert.match(routinesYaml, /morning-check/)
  assert.doesNotMatch(await readFile(join(office, 'teams.yaml'), 'utf8'), /morning-check/, 'workspace routine is separated from office teams.yaml')

  const waitRoutine = Date.now()
  let routineTask
  while (Date.now() - waitRoutine < 4000) {
    const snap = await board.snapshot()
    routineTask = snap.tasks.find((t) => t.routine === 'morning-check')
    if (routineTask) break
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.ok(routineTask, 'workspace-scoped routine created a board card')
  assert.equal(routineTask.team, '계약자문팀')

  console.log('부서 재정의 검증 통과: 단일 실행 모드 · 원자적 번들 저장 · 워크스페이스 정기 업무 분리 · AI 위저드 파서/폴백')
} finally {
  board?.stop()
  await rm(dir, { recursive: true, force: true })
}
