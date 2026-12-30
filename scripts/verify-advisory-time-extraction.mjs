import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import ts from 'typescript'

// Load the real main-process modules, but replace both the home directory and SSH transport.
// No Electron profile or developer transcripts are opened.
const home = mkdtempSync(join(tmpdir(), 'lt-time-fixture-'))
const require = createRequire(import.meta.url)
const mockProfile = { id: 'host1', host: 'example.invalid', user: 'fixture' }
const privateText = 'private-name-body-or-path'
const sessionId = 'test-0123456789'
const start = Date.parse('2026-06-01T01:00:00Z')
const iso = n => new Date(start + n * 60000).toISOString()
let remoteCalls = 0
let forged
const loaded = new Map()
const special = {
  os: {homedir: () => home}, 'node:os': {homedir: () => home},
  './settings': { getSettings: async () => ({ sshProfiles: [mockProfile] }) },
  './sshOptions': {
    async execPooledSsh(ssh, script, opts) {
      assert.equal(ssh, mockProfile)
      remoteCalls++
      if (forged) return {code:0, stdout:forged}
      const child = spawnSync('/bin/sh', ['-c', script], {
        env:{HOME:home,PATH:process.env.PATH},encoding:'utf8',timeout:opts.timeoutMs,maxBuffer:opts.maxOutputBytes
      })
      if (child.error) throw child.error
      assert(!child.stdout.includes(privateText) && !child.stdout.includes(sessionId) && !child.stdout.includes(home))
      return {code:child.status,stdout:child.stdout,stderr:child.stderr}
    }
  }
}
function load(name) {
  if (loaded.has(name)) return loaded.get(name)
  const {outputText}=ts.transpileModule(readFileSync(new URL('../src/main/'+name+'.ts',import.meta.url),'utf8'), {
    compilerOptions: {target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  })
  const module={exports:{}}
  const dep = key => {
    if (Object.hasOwn(special,key)) return special[key]
    if (key==='./advisoryTimeRemote' || key==='./sessions') return load(key.slice(2))
    if (/^(?:node:)?(?:fs(?:\/promises)?|path|crypto)$/.test(key)) return require(key)
    return {}
  }
  new Function('require','module','exports',outputText)(dep,module,module.exports)
  loaded.set(name,module.exports)
  return module.exports
}
const file = {
  claude:join(home,'.claude','projects','-example',sessionId+'.jsonl'),
  codex:join(home,'.codex','sessions','2026','06','01','rollout-2026-06-01T01-00-00-'+sessionId+'.jsonl'),
  antigravity:join(home,'.gemini','antigravity-cli','brain',sessionId,'.system_generated','logs','transcript_full.jsonl')
}
const put = (f,rows) => {
  mkdirSync(dirname(f),{recursive:true})
  writeFileSync(f,Array.isArray(rows)?rows.map(r=>JSON.stringify(r)).join('\n'):rows)
}
const claude = (n,type,override={})=>({type,timestamp:iso(n),sessionId,
  message:{role:type,stop_reason:'end_turn',content:privateText},...override})
const codex = (n,type,params={})=>({type:'event_msg',timestamp:iso(n),payload:{type,...params,message:privateText}})
const ag = (n,type,extra={})=>({type,created_at:start+n*60000,content:privateText,...extra})
const fixtures={
  claude:[claude(0,'user'),claude(1,'assistant',{message:{role:'assistant',content:[{type:'tool_use'}]}}),
    claude(1,'user',{isSidechain:true}),claude(1,'user',{isMeta:true}),
    claude(2,'user',{toolUseResult:privateText}),claude(3,'assistant'),claude(10,'user')],
  codex:[{type:'session_meta',payload:{id:sessionId,cwd:privateText}},
    codex(0,'task_started'),codex(0,'user_message'),codex(1,'agent_message',{phase:'commentary'}),
    codex(2,'exec_command_end'),codex(3,'task_complete'),codex(10,'task_started'),codex(10,'user_message')],
  antigravity:[ag(0,'USER_INPUT'),ag(1,'PLANNER_RESPONSE',{tool_calls:[{name:'read_file'}]}),
    ag(2,'TOOL_RESULT'),ag(3,'PLANNER_RESPONSE'),ag(10,'USER_INPUT')]
}
try {
  const {readAdvisoryTime}=load('advisoryTime')
  const ref=(provider,sourceKey='local')=>({provider,sessionId,sourceKey})
  const noLeak=err=>{assert.doesNotMatch(err.message,/private-name|test-012345|[.]jsonl|[.]claude|[.]codex/);return true}
  const reject=async input=>assert.rejects(readAdvisoryTime(input),noLeak)
  const rejectBoth=async provider=>{for (const scope of ['local','profile:host1'])await reject(ref(provider,scope))}
  for(const [provider,rows] of Object.entries(fixtures)){
    put(file[provider],rows)
    const local=await readAdvisoryTime(ref(provider))
    assert.deepEqual(local,{provider,sessionKey:createHash('sha256').update(provider+':'+sessionId).digest('hex'),
      events:['user','tool','tool','assistant','user'].map((kind,i)=>({kind,at:start+[0,1,2,3,10][i]*60000}))})
    assert.deepEqual(await readAdvisoryTime(ref(provider,'profile:host1')),local)
    assert(!JSON.stringify(local).includes(sessionId)&&!JSON.stringify(local).includes(privateText))
  }
  // Queued inputs can be written after a later tool step. Never sort these
  // into a billable pair; keep intact work on either side of the disputed window.
  async function checkAg(rows, minutes, kinds) {
    put(file.antigravity, rows)
    const local = await readAdvisoryTime(ref('antigravity'))
    assert.deepEqual(local.events.map(e=>e.kind), kinds)
    assert.deepEqual(local.events.map(e=>(e.at-start)/60000), minutes)
    assert.deepEqual(await readAdvisoryTime(ref('antigravity','profile:host1')), local)
  }
  const user = n=>ag(n,'USER_INPUT')
  const completed = n=>ag(n,'PLANNER_RESPONSE',{status:'DONE'})
  await checkAg([user(0),completed(1),user(4),completed(5),ag(8,'GENERIC'),user(6),completed(9),user(11)],
    [0,1,4,5,8,9,11],['user','assistant','user','assistant','break','assistant','user'])
  await checkAg([user(0),completed(2),user(5),completed(7),user(3),user(1),user(6),user(9),completed(10),user(12)],
    [0,7,9,10,12],['user','break','user','assistant','user'])
  await checkAg([user(0),completed(1),user(4),ag(6,'PLANNER_RESPONSE',{status:'ERROR'}),user(9)],
    [0,1,4,6,9],['user','assistant','user','break','user'])
  for (const broken of [
    [...fixtures.antigravity,ag(7,'USER_INPUT',{created_at:'2026-02-31T05:00:11Z'})],
    [...fixtures.antigravity,ag(12,'USER_INPUT',{created_at:Date.now()+60000})],
    [...fixtures.antigravity,ag(7,'USER_INPUT',{created_at:'bad'})],
    [...fixtures.antigravity,ag(6,'USER_INPUT',{sessionId:'different'})],
  ]) {
    put(file.antigravity,broken)
    await rejectBoth('antigravity')
  }
  put(file.codex,[...fixtures.codex,codex(9,'user_message')])
  await rejectBoth('codex')
  put(file.codex, fixtures.codex)
  put(file.antigravity, fixtures.antigravity)
  console.log('PASS Antigravity time reversals and error boundaries, strict invalid/future/mixed session rejection')

  // Legacy remote rows have no provider. Resolve one exact identity or decline.
  const unknown = {...ref('claude', 'profile:host1'),discover:true}
  await reject(unknown) // fixture has the same ID in all three providers
  rmSync(file.claude); rmSync(file.antigravity)
  const modern = [
    fixtures.codex[0],codex(0,'task_started'),codex(0,'thread_settings_applied'),
    {type:'world_state',payload:{note:privateText}},
    codex(0,'item_completed',{item:{type:'UserMessage',content:privateText}}),
    codex(1,'item_completed',{item:{type:'CommandExecution',command:privateText}}),
    codex(2,'item_completed',{item:{type:'AgentMessage'}}),
    {type:'token_usage_record',payload:{text:privateText}},codex(3,'task_complete'),
    codex(10,'task_started'),codex(10,'item_completed',{item:{type:'UserMessage'}})
  ]
  put(file.codex,modern)
  const resolved = await readAdvisoryTime(unknown)
  assert.equal(resolved.provider,'codex')
  assert.deepEqual(resolved,await readAdvisoryTime(ref('codex')))
  assert.deepEqual(resolved.events.map(e=>e.kind),['user','tool','tool','assistant','user'])
  put(file.codex,modern.slice(0,-2))
  assert.equal((await readAdvisoryTime(unknown)).events.filter(e=>e.kind==='user').length,1)
  rmSync(file.codex)
  const metadata=['session-owner','api-request-route','data-flow-records','atis-latch','api-request-shape',
    'api-request-blob','api-request','call-started','tools-used','cost-state','derived-from']
  put(file.claude,[...metadata.map(type=>({type,content:privateText})),...fixtures.claude])
  const resolvedClaude=await readAdvisoryTime(unknown)
  assert.equal(resolvedClaude.provider,'claude')
  assert.deepEqual(resolvedClaude,await readAdvisoryTime(ref('claude')))
  assert.equal(resolvedClaude.events.length,5)
  put(file.claude,[...fixtures.claude,{type:'unrecognized-activity'}])
  await reject(unknown)
  put(file.claude,fixtures.claude)
  put(file.codex,fixtures.codex)
  put(file.antigravity,fixtures.antigravity)
  console.log('PASS legacy SSH identity, current Claude metadata and Codex UserMessage events, ambiguous source rejection')
  // A partial Codex turn between scans must not change the previously approved event prefix.
  const previous = await readAdvisoryTime(ref('codex'))
  put(file.codex,[...fixtures.codex,codex(11,'task_started')])
  assert.deepEqual(await readAdvisoryTime(ref('codex')),previous)
  assert.deepEqual(await readAdvisoryTime(ref('codex','profile:host1')),previous)
  put(file.codex,[...fixtures.codex,codex(11,'task_started'),codex(11,'user_message')])
  const appended=await readAdvisoryTime(ref('codex'))
  assert.deepEqual(appended.events.slice(0,-1),previous.events)
  assert.deepEqual(appended.events.at(-1),{kind:'user',at:start+11*60000})
  const calls=remoteCalls
  for (const sourceKey of ['', 'profile:missing', 'ssh:user@host', 'profile:bad;echo'])await reject(ref('codex',sourceKey))
  for (const id of ['../foobar', 'bad;whoami', 'bad"session', 'x\nidowned', 'a', '$HOME/codex']) {
    await reject({...ref('codex','profile:host1'),sessionId:id})
    await reject({...ref('claude'),sessionId:id})
  }
  await reject(ref('other'))
  assert.equal(remoteCalls,calls)
  for (const rows of [
    [claude(1,'user'),claude(2,'assistant',{sessionId:'other'})],
    [claude(1,'user'),claude(2,'assistant',{timestamp:new Date(Date.now()+86400000).toISOString()})],
    [claude(1,'user'),claude(0,'assistant')],
    [claude(0,'user',{userId:'a'}),claude(2,'assistant',{userId:'b'})],
    [claude(0,'user',{isMeta:true}),claude(2,'assistant')],
    [claude(0,'user',{timestamp:'2026-02-31T02:00:00Z'}),claude(2,'assistant')],
    Array.from({length:5001},(_,i)=>claude(i,'user')),
    '{"invalid":"'+privateText,
    ' '.repeat(16*1024*1024+1)
  ]) {
    put(file.claude,rows)
    await rejectBoth('claude')
  }
  const outside=join(home,'outside.jsonl')
  put(outside,fixtures.claude)
  rmSync(file.claude)
  symlinkSync(outside,file.claude,'file')
  await rejectBoth('claude')
  put(join(home,'.codex','sessions',sessionId+'.jsonl'),fixtures.codex)
  await rejectBoth('codex')
  forged=JSON.stringify([[iso(0),'user'],[iso(1),'assistant',privateText]])
  await reject(ref('claude','profile:host1'))
  console.log('PASS local + simulated SSH Claude, Codex, Antigravity timing parity, hashed identity, no content, profile/session scope, invalid/oversize/mixed/future/duplicate/symlink rejection')
}finally{rmSync(home,{force:true,recursive:true})}
