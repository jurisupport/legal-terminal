// 사건 작업폴더가 홈 폴더로 고정되던 문제(2026-12-06 핸드오버)의 순수 로직 검증.
// 실행: node --experimental-strip-types --no-warnings scripts/verify-case-work-folder.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { cwdInsideFolder, isHomeLikeFolder, sameSshMachine } from '../src/shared/caseWorkFolder.ts'
import { casePairingsForCase } from '../src/main/caseSyncData.ts'
import { homeSessionMoveKey, planHomeCaseSessionMoves } from '../src/main/caseSessionMigrationData.ts'
import {
  claudeProjectDirName,
  moveLocalClaudeTranscript,
  parseRemoteTranscriptMoveOutput,
  remoteTranscriptMoveCommand
} from '../src/main/agent/claudeTranscriptMove.ts'

// ── 홈 폴더 판정 ──
for (const home of ['~', '/~', '$HOME', '', '/Users/haheebong', '/Users/haheebong/', '/home/me', '/root', 'ssh://p1/~', 'ssh://p1/Users/haheebong', 'C:\\Users\\me']) {
  assert.equal(isHomeLikeFolder(home), true, home)
}
for (const folder of ['/Users/haheebong/작성서류/사건A', '/Volumes/M2SSD/OneDrive-work/작성서류/사건', 'ssh://p1/Users/me/cases/x', '/srv/cases']) {
  assert.equal(isHomeLikeFolder(folder), false, folder)
}
assert.equal(isHomeLikeFolder('/opt/me', '/opt/me'), true)

// ── 하위 폴더 판정(한글 NFD/NFC 무시) ──
assert.equal(cwdInsideFolder('/a/작성서류/사건A', '/a/작성서류/사건A/'), true)
assert.equal(cwdInsideFolder('/a/작성서류/사건A/sub', '/a/작성서류/사건A'), true)
assert.equal(cwdInsideFolder('/a/작성서류/사건AB', '/a/작성서류/사건A'), false)
assert.equal(cwdInsideFolder('/a/작성서류/사건A'.normalize('NFD'), '/a/작성서류/사건A'), true)
assert.equal(cwdInsideFolder('/Users/me', ''), false)

assert.equal(sameSshMachine({ host: 'Mini.local', user: 'me' }, { host: 'mini.local', user: 'me', port: 22 }), true)
assert.equal(sameSshMachine({ host: 'mini', user: 'me' }, { host: 'mini', user: 'you' }), false)

// ── 같은 사건의 모든 프로필 연결(caseId 기준) ──
const records = [
  { key: 'remote:p1:case-1', drafts: 'ssh://p1/Users/me/작성서류/사건A', updatedAt: '2026-11-12T00:00:00.000Z' },
  { key: 'remote:p2:case-1', drafts: 'ssh://p2/~', updatedAt: '2026-12-05T00:00:00.000Z' },
  { key: 'case-1', drafts: '/Volumes/M2SSD/작성서류/사건A', updatedAt: '2026-11-01T00:00:00.000Z' },
  { key: 'remote:p1:case-10', drafts: 'ssh://p1/x', updatedAt: '2026-12-06T00:00:00.000Z' },
  { key: 'case-10', drafts: '/y', updatedAt: '2026-12-06T00:00:00.000Z' }
]
assert.deepEqual(casePairingsForCase(records, 'case-1').map((r) => r.key), ['remote:p2:case-1', 'remote:p1:case-1', 'case-1'])
assert.deepEqual(casePairingsForCase(records, ''), [])

// ── Claude projects 폴더 이름 규칙 ──
assert.equal(claudeProjectDirName('/Users/haheebong'), '-Users-haheebong')
assert.equal(claudeProjectDirName('/Volumes/M2SSD/OneDrive-work/작성서류'), '-Volumes-M2SSD-OneDrive-work-----')

// ── 원격 출력 해석 ──
assert.deepEqual(parseRemoteTranscriptMoveOutput('OK moved\n'), { ok: true, moved: true })
assert.deepEqual(parseRemoteTranscriptMoveOutput('OK same'), { ok: true, moved: false })
const b64 = Buffer.from('/Users/haheebong').toString('base64')
assert.deepEqual(parseRemoteTranscriptMoveOutput(`NEED ${b64}`), { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/haheebong' })
assert.deepEqual(parseRemoteTranscriptMoveOutput('SAME '), { ok: true, moved: false, needsMove: false, recordedCwd: undefined })
assert.equal(parseRemoteTranscriptMoveOutput('ERR notfound').code, 'notfound')
assert.equal(parseRemoteTranscriptMoveOutput('', 'boom').ok, false)

// ── 실제 파일 이동: 로컬(Node) 구현과 원격(python) 스크립트 ──
const sid = '12c52c8f-30ce-4bbe-af3c-cd9632edb665'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'lt-case-cwd-')))
const previousConfig = process.env.CLAUDE_CONFIG_DIR
try {
  process.env.CLAUDE_CONFIG_DIR = join(root, 'cfg')
  const projects = join(root, 'cfg', 'projects')
  const homeDir = join(projects, '-Users-me')
  mkdirSync(join(homeDir, sid, 'subagents'), { recursive: true })
  writeFileSync(join(homeDir, `${sid}.jsonl`), '{"type":"user","cwd":"/Users/me"}\n')
  writeFileSync(join(homeDir, sid, 'subagents', 'a.jsonl'), '{}\n')
  const caseFolder = join(root, 'work', '작성서류', '사건A')
  mkdirSync(caseFolder, { recursive: true })
  const caseDir = join(projects, claudeProjectDirName(caseFolder))

  const checked = await moveLocalClaudeTranscript(sid, caseFolder, true)
  assert.deepEqual(checked, { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/me' })
  assert.ok(existsSync(join(homeDir, `${sid}.jsonl`)), 'check는 옮기지 않는다')

  assert.deepEqual(await moveLocalClaudeTranscript(sid, caseFolder), { ok: true, moved: true })
  assert.ok(existsSync(join(caseDir, `${sid}.jsonl`)))
  assert.ok(existsSync(join(caseDir, sid, 'subagents', 'a.jsonl')))
  assert.ok(!existsSync(join(homeDir, `${sid}.jsonl`)), '원본 jsonl은 남기지 않는다(중복 방지)')
  assert.ok(existsSync(join(homeDir, `${sid}.jsonl.moved`)), '원본은 .moved로 보관')
  assert.deepEqual(await moveLocalClaudeTranscript(sid, caseFolder), { ok: true, moved: false })
  assert.equal((await moveLocalClaudeTranscript(sid, join(root, 'nope'))).code, 'nocwd')
  assert.equal((await moveLocalClaudeTranscript('ffffffff-0000-0000-0000-000000000000', caseFolder)).code, 'notfound')
  assert.equal((await moveLocalClaudeTranscript('bad id', caseFolder)).code, 'badid')

  // 원격 스크립트를 이 기기에서 그대로 실행(같은 CLAUDE_CONFIG_DIR) — 사건 폴더 → 다른 폴더로.
  const other = join(root, 'work', '다른사건')
  mkdirSync(other, { recursive: true })
  const run = (cmd) => execFileSync('/bin/sh', ['-c', `${cmd} || true`], { env: process.env }).toString()
  const remoteCheck = parseRemoteTranscriptMoveOutput(run(remoteTranscriptMoveCommand(sid, other, true)))
  assert.deepEqual(remoteCheck, { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/me' })
  assert.deepEqual(parseRemoteTranscriptMoveOutput(run(remoteTranscriptMoveCommand(sid, other))), { ok: true, moved: true })
  assert.ok(existsSync(join(projects, claudeProjectDirName(other), `${sid}.jsonl`)))
  assert.ok(existsSync(join(projects, claudeProjectDirName(other), sid, 'subagents', 'a.jsonl')))
  assert.deepEqual(parseRemoteTranscriptMoveOutput(run(remoteTranscriptMoveCommand(sid, other, true))).needsMove, false)
  assert.equal(parseRemoteTranscriptMoveOutput(run(remoteTranscriptMoveCommand(sid, join(root, 'nope')))).code, 'nocwd')
  assert.equal(readFileSync(join(projects, claudeProjectDirName(other), `${sid}.jsonl`), 'utf8'), '{"type":"user","cwd":"/Users/me"}\n')
  // 세션 id당 실제 jsonl은 하나만 남는다.
  const live = readdirSync(projects).filter((d) => existsSync(join(projects, d, `${sid}.jsonl`)))
  assert.equal(live.length, 1)
} finally {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  rmSync(root, { recursive: true, force: true })
}

// ── 홈 폴더에서 시작한 사건 세션 일괄 이동: 대상 선정 ──
{
  const mini = { host: 'mini.local', user: 'me', port: 680 }
  const profiles = [
    { id: 'p-office', label: '사무실', ...mini },
    { id: 'p-home', label: '집', host: 'MINI.local', user: 'me', port: 680 },
    { id: 'p-other', label: '다른 서버', host: 'other', user: 'me' }
  ]
  const entry = (sessionId, extra) => ({ sessionId, updatedAt: '2026-12-05T00:00:00.000Z', mtime: Date.parse('2026-12-05'), ...extra })
  const entries = [
    // 연결된 프로필의 작업폴더가 있는 원격 세션
    entry('12c52c8f-0000', { cwd: '/Users/me', caseNumber: '2025가합1', profileId: 'p-home', ssh: mini, sshLabel: '집' }),
    // 이 프로필에는 연결이 없지만 같은 컴퓨터의 다른 프로필(p-office)에 연결이 있음
    entry('9747128f-0000', { cwd: '/Users/me/', caseNumber: '2025 가합 1', profileId: 'p-office', ssh: mini }),
    // 연결이 홈 폴더뿐인 사건
    entry('aaaa0000-0000', { cwd: '~', caseNumber: '2025가단2', profileId: 'p-home', ssh: mini }),
    // 로컬 세션
    entry('bbbb0000-0000', { cwd: '/Users/local', caseNumber: '2025가단3' }),
    // 작업폴더에서 실행한 세션은 대상이 아니다
    entry('cccc0000-0000', { cwd: '/Users/me/작성서류/사건1', caseNumber: '2025가합1', profileId: 'p-home', ssh: mini }),
    // 사건번호가 없는 홈 세션은 사건에 붙지 않는다
    entry('dddd0000-0000', { cwd: '/Users/me', profileId: 'p-home', ssh: mini }),
    // 프로필이 지워진 원격 세션(ssh 정보도 없음)
    entry('eeee0000-0000', { cwd: '/Users/me', caseNumber: '2025가합1', profileId: 'p-gone' })
  ]
  const cases = [
    { id: 'c1', caseNumber: '2025가합1', caseName: '손해배상' },
    { id: 'c2', caseNumber: '2025가단2' },
    { id: 'c3', caseNumber: '2025가단3' }
  ]
  const pairings = {
    'remote:p-home:c1': { drafts: 'ssh://p-home/Users/me/작성서류/사건1' },
    'remote:p-other:c1': { drafts: 'ssh://p-other/srv/사건1' },
    'remote:p-home:c2': { drafts: 'ssh://p-home/~' },
    c3: { drafts: '/Volumes/M2SSD/작성서류/사건3' }
  }
  const plan = planHomeCaseSessionMoves(entries, cases, pairings, profiles, '/Users/local')
  const byId = new Map(plan.map((item) => [item.sessionId, item]))
  assert.equal(byId.get('12c52c8f-0000').target, '/Users/me/작성서류/사건1')
  assert.deepEqual(byId.get('12c52c8f-0000').ssh, mini)
  assert.equal(byId.get('12c52c8f-0000').location, '집')
  assert.equal(byId.get('9747128f-0000').target, '/Users/me/작성서류/사건1', '같은 컴퓨터의 다른 프로필 연결을 쓴다')
  assert.equal(byId.get('aaaa0000-0000').target, undefined)
  assert.equal(byId.get('aaaa0000-0000').reason, 'noFolder', '홈을 가리키는 연결은 작업폴더가 아니다')
  assert.equal(byId.get('bbbb0000-0000').target, '/Volumes/M2SSD/작성서류/사건3')
  assert.equal(byId.get('bbbb0000-0000').ssh, undefined)
  assert.equal(byId.get('eeee0000-0000').reason, 'noConnection')
  assert.ok(!byId.has('cccc0000-0000'), '작업폴더 세션은 제외')
  assert.ok(!byId.has('dddd0000-0000'), '사건에 붙지 않는 세션은 제외')
  assert.equal(homeSessionMoveKey(byId.get('bbbb0000-0000')), 'local:bbbb0000-0000')
  assert.deepEqual(planHomeCaseSessionMoves(entries, [], pairings, profiles), [])
}

// ── 과거 사건 세션 열기: 기록 cwd가 작업폴더와 다르면 안내 창(App.tsx 실제 openPastSession) ──
{
  const app = readFileSync(new URL('../src/renderer/src/App.tsx', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('App.tsx', app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let handler
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === 'openPastSession') handler = node.initializer.getText(parsed)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.ok(handler, 'find openPastSession')
  const js = ts.transpileModule(`const openPastSession = ${handler}; openPastSession`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React }
  }).outputText
  const remoteCase = {
    drafts: 'ssh://p1/Users/me/작성서류/사건A', name: '사건A', remotePath: '/Users/me/작성서류/사건A',
    ssh: { host: 'mini', user: 'me' }, profileId: 'p1', meta: { jsId: 'case-1' }
  }
  const scenario = async ({ check, choice = 0, move = { ok: true, moved: true }, cwd = '/Users/me', caseSource = remoteCase }) => {
    const calls = { opened: [], moves: [], newSession: 0, alerts: 0, chooses: 0 }
    const context = {
      termTabs: [], isAgentTab: () => true, termSide: () => 'right', isHomeLikeFolder, cwdInsideFolder,
      currentCaseFromTerm: (t) => t,
      openPastSessionNow: (...args) => calls.opened.push(args[1]),
      startNewCaseSession: () => { calls.newSession++ },
      window: { lt: {
        agent: { moveTranscript: async (input) => { calls.moves.push(input); return input.check ? check : move } },
        dialog: { choose: async () => { calls.chooses++; return choice }, alert: async () => { calls.alerts++ } }
      } }
    }
    const open = vm.runInNewContext(js, context)
    open('12c52c8f', cwd, '제목', undefined, 'right', caseSource, false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    return calls
  }
  let r = await scenario({ check: { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/me' }, choice: 0 })
  assert.deepEqual(r.opened, ['/Users/me/작성서류/사건A'], '옮긴 뒤 작업폴더에서 연다')
  assert.deepEqual(r.moves.map((m) => !!m.check), [true, false])
  assert.deepEqual(r.moves[1].ssh, remoteCase.ssh, '원격 세션은 그 호스트에서 옮긴다')
  r = await scenario({ check: { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/me' }, choice: 1 })
  assert.equal(r.newSession, 1, '새 세션으로 시작')
  assert.deepEqual(r.opened, [])
  r = await scenario({ check: { ok: true, moved: false, needsMove: true }, choice: 2 })
  assert.deepEqual(r.opened, [], '취소하면 열지 않는다')
  r = await scenario({ check: { ok: true, moved: false, needsMove: true }, choice: 0, move: { ok: false, error: 'x' } })
  assert.deepEqual(r.opened, [], '옮기지 못하면 홈 폴더로 열지 않는다')
  assert.equal(r.alerts, 1)
  r = await scenario({ check: { ok: true, moved: false, needsMove: false } })
  assert.deepEqual(r.opened, ['/Users/me/작성서류/사건A'], '이미 작업폴더 기록이면 바로 연다')
  assert.equal(r.chooses, 0)
  r = await scenario({ check: { ok: false, error: 'notfound', code: 'notfound' } })
  assert.deepEqual(r.opened, ['/Users/me/작성서류/사건A'], '기록이 없는 대화(Codex 등)도 홈 대신 작업폴더로')
  r = await scenario({ check: { ok: true, moved: false, needsMove: true, recordedCwd: '/Users/me/작성서류/사건A/sub' }, cwd: '/Users/me/작성서류/사건A' })
  assert.deepEqual(r.opened, ['/Users/me/작성서류/사건A/sub'], '작업폴더 하위에서 시작한 대화는 그 폴더로')
  r = await scenario({ check: {}, cwd: '/Users/me/작성서류/사건A/sub' })
  assert.deepEqual(r.moves, [], '하위 폴더 세션은 확인 없이 연다')
  r = await scenario({ check: {}, caseSource: { ...remoteCase, meta: { contextKind: 'global' } } })
  assert.deepEqual(r.moves, [], '사건이 아닌 대화는 확인하지 않는다')
  assert.deepEqual(r.opened, ['/Users/me'])
}

console.log('case work folder ok')
