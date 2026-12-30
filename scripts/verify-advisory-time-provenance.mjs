import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { mergeWorkLog } from '../src/main/workLogData.ts'

function functions(file, names, env) {
  const source = readFileSync(new URL('../src/main/' + file + '.ts',import.meta.url),'utf8')
  const ast = ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true)
  const selected = ast.statements.filter(n=>ts.isFunctionDeclaration(n) && names.includes(n.name?.text))
  assert.equal(selected.length,names.length)
  const script = selected.map(n=>n.getText(ast).replace(/^export /,'')).join('\n')
  const js=ts.transpileModule(script,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
  return new Function(...Object.keys(env),js+'\nreturn {'+names.join(',')+'}')( ...Object.values(env))
}

const home=mkdtempSync(join(tmpdir(),'lt-provider-'))
try {
  const day=join(home,'.codex','sessions','2026','06','24')
  mkdirSync(day,{recursive:true})
  const sid='019b3210-6785-7000-8f11-1bb0afc09123'
  const filename='rollout-2026-06-24T12-05-00-'+sid+'.jsonl'
  writeFileSync(join(day,filename),'this should never be parsed')
  const base={sessionId:sid,cwd:'/office/client',updatedAt:new Date().toISOString(),title:'Claude UI title'}
  const entries=[
    {...base,sourceKey:'local'},
    {...base,sourceKey:'ssh:user@test:22',provider:'codex',profileId:'stale'},
    {...base,sourceKey:'ssh:user@missing:22'},
    {...base,sourceKey:'local',sessionId:'not-in-index',title:'Codex'},
    {...base,sourceKey:'local',sessionId:'exact-id',provider:'claude'},
    {...base,sourceKey:'local',sessionId:'legacy-exact-id'}
  ]
  writeFileSync(join(day,'legacy-exact-id.jsonl'),'')
  writeFileSync(join(day,'exact-id.jsonl'),'')
  const scans=[{sourceKey:'local',sessions:[]},{sourceKey:'ssh:user@test:22',profileId:'selected',sshLabel:'SSH',sessions:[]}]
  const env={homedir:()=>home, join, readdir:async (folder,opts)=>{
    assert(folder.startsWith(join(home,'.codex','sessions')));return readdir(folder,opts)
  },mergeWorkLog,collectWorkLogScans:async()=>scans, readSessionIndex:async()=>structuredClone(entries)}
  const api=functions('sessions',['listWorkLog','safeSessionId','recoverCodexProvider','visitCodexFiles'],env)
  const list=async()=> (await api.listWorkLog()).flatMap(group=>group.items)
  const rows=await list()
  assert.equal(rows.find(s=>s.sessionId===sid&&!s.sshLabel).provider,'codex')
  assert.equal(rows.find(s=>s.sshLabel==='SSH').profileId,'selected')
  assert.equal(rows.find(s=>s.sshLabel==='원격 세션').provider,undefined)
  assert.equal(rows.find(s=>s.sessionId==='not-in-index').provider,undefined)
  assert.equal(rows.find(s=>s.sessionId==='legacy-exact-id').provider,'codex')
  assert.equal(rows.find(s=>s.sessionId==='exact-id').provider,'claude')
  writeFileSync(join(day,sid+'.jsonl'),'')
  assert.equal((await list()).find(s=>s.sessionId===sid&&!s.sshLabel).provider,undefined)
  const writes=[]
  const agent=functions('agent/agent-service',['flushSessionPromptMeta','ensureCodexThread'],{
    rememberSessionMeta:async meta=>writes.push(meta), startCodexProcess(){},assertManagedAccount(){},
    ensureCodexInitialized:async()=>{}, codexSessionConfig:()=>null, codexMaybeModel:()=>({}),
    codexApprovalPolicy:()=>'',codexSandboxMode:()=>'',codexRequest:async()=>({thread:{id:sid}}),
    asRecord:v=>v,stringValue:t=>t,emit(){}
  })
  const session={provider:'codex',source:'local',id:'tab-id',cwd:base.cwd,lastPromptAt:Date.now()}
  agent.flushSessionPromptMeta(session)
  assert.equal(writes.length,0)
  await agent.ensureCodexThread(session)
  assert.equal(writes.length,1)
  assert.equal(writes[0].sessionId,sid)
  assert.equal(writes[0].provider,'codex')
  console.log('PASS first-turn provider persistence, filename-only legacy recognition, no title inference, duplicates, source separation and SSH fallback')
} finally {rmSync(home,{recursive:true,force:true})}
