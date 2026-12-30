// Offline with synthetic worklogs. No Electron, user directory, MCP login or transcript required.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as next } from 'node:timers/promises'
import { WorkTimeLinks } from '../src/main/workTimeLink.ts'

const dir = mkdtempSync(join(tmpdir(), 'lt-time-link-'))
try {
  const storage = join(dir, 'links.json')
  const ref = { sessionId: 'demo-private-id', provider: 'codex', sourceKey: 'profile:test-machine' }
  const contractId = 'd915d81e-be30-49d2-9134-bef934501009'
  const scope = { accountId: '43787aab-506b-4102-b3e4-c93af5973ef1', contractId }
  const contract = { id: contractId, caseId: 'f4938459-3fd5-410f-b83f-498b0bc13efd', caseName: 'private-case',
    clientName: 'private-client', title: 'private-title', startDate: '2026-01-01', endDate: '2026-12-31' }
  let list = { accountId: scope.accountId, contracts: [{ ...contract, secret: 'server-only' }] }
  const origin = new Date('2026-02-20T03:00:00Z').getTime()
  const item = { ...ref, count: 0, profileId: 'test-machine', sshLabel: 'private-ssh', lastTs: origin, title: 'private-title' }
  const days = [{ date: '2026-02-20', epoch: origin, items: [
    item, { ...item, sessionId:'board', board: {} }, { ...item, sessionId: 'missing', profileId: undefined },
    { ...item, sessionId:'unlinked' },
  ] }]
  const start = { at: origin, kind: 'user' }
  let events = [start, { at: origin + 60000, kind:'assistant' }, { at: origin + 120000, kind:'user' }]
  let resolved = 'codex'
  const linkedPayloads=[]
  const old = new WorkTimeLinks(()=>join(dir,'legacy.json'),async()=>({ list,
    sync:async arg=>{linkedPayloads.push(arg);return {created:1,minutes:1,locked:0,duplicates:0}}}),
    async source=>{
      assert.equal(source.discover,true)
      return {provider:resolved,sessionKey:'0'.repeat(64),events}
    })
  old.observe([{items:[{...item,provider:undefined}]}],true)
  const legacyInput={...scope,...ref,provider:'claude',action:'link'}
  assert((await old.request(legacyInput)).linked)
  assert.equal(linkedPayloads[0].provider,'codex')
  resolved='claude'
  assert((await old.request(legacyInput)).error)
  assert.equal(linkedPayloads.length,1)
  const payloads=[], reads=[]
  let lookups=0, blocker=null
  const create = () => new WorkTimeLinks(() => storage, async () => {
    lookups++
    return { list, sync: async (payload, allowed) => {
      assert.equal(allowed(),true)
      payloads.push(payload)
      return { created: 1, minutes: 2, duplicates: 0, locked: 0, secret: 'hide' }
    } }
  }, async request => {
    reads.push(request)
    if (blocker) await blocker
    return {provider:request.provider, sessionKey:'f'.repeat(64), title:'private-title',
      events:events.map(e=>({...e, content:'private-body',path:'/private-path'}))}
  })
  const ask = (runner,action,patch={})=>runner.request({...ref,action,...scope,...patch})
  let runner=create()
  runner.observe(days,false)
  assert.equal(lookups,0)
  for (const id of ['missing','board','unknown']) assert.ok((await ask(runner,'link',{sessionId:id})).error)
  assert.ok((await ask(runner,'link',{sourceKey:'local'})).error)
  assert.equal(lookups,0)
  const found=await ask(runner,'contracts')
  assert.deepEqual(found.contracts,[contract])
  assert.equal(found.accountId,scope.accountId)
  assert.ok((await ask(runner,'link',{accountId:contractId})).error)
  assert.ok((await ask(runner,'link',{contractId:scope.accountId})).error)
  assert.equal(reads.length,0)
  const once=await ask(runner,'once')
  assert.equal(once.linked,false)
  assert.deepEqual(await ask(runner,'once'),{linked:false,unchanged:true})
  assert.equal(payloads.length,1)
  assert.deepEqual(once.result,{created:1,minutes:2,duplicates:0,locked:0})
  assert.deepEqual(payloads[0],{...scope,sessionKey:'f'.repeat(64),provider:ref.provider,events})
  assert.equal(existsSync(storage),false)
  events=Array(5001).fill(start)
  assert.match((await ask(runner,'link')).error,/5,000/)
  events=payloads[0].events
  assert.equal((await ask(runner,'link')).linked,true)
  assert.equal((await ask(runner,'link')).unchanged,true)
  assert.equal(payloads.length,2)
  assert(!/private|test-machine|secret|event|content/.test(readFileSync(storage,'utf8')))
  events=[...events,{at:origin+180000,kind:'assistant'}]
  runner=create()
  runner.observe(days,true)
  await next()
  assert.equal(payloads.length,2)
  runner.observe(days,false)
  runner.observe(days,false)
  await next()
  assert.equal(payloads.length,3)
  assert.deepEqual(payloads[2].events,events.slice(-2))
  for(const r of reads)assert.deepEqual(r,ref)
  runner=create()
  runner.observe(days,false)
  await next()
  assert.equal(payloads.length,3)
  events=events.slice(1)
  assert.match((await ask(runner,'link')).error,/순서/)
  assert.equal(payloads.length,3)
  events=[start,...events,{at:origin+240000,kind:'user'}]
  let release
  blocker=new Promise(resolve=>{release=resolve})
  const sending=ask(runner,'link')
  await next()
  assert.match((await ask(runner,'link')).error,/진행 중/)
  assert.equal((await ask(runner,'unlink')).linked,false)
  release()
  await sending
  assert.equal(payloads.length,3)
  blocker=null
  assert.equal((await ask(runner,'link')).linked,true)
  list={...list,accountId:contractId}
  const count=reads.length
  runner=create()
  runner.observe(days,false)
  await next()
  assert.equal(reads.length,count)
  assert.equal((await ask(runner,'status')).linked,false)
  assert.equal(existsSync(storage),false)
  const bad=new WorkTimeLinks(()=>storage,async()=>{throw Error('private-secret')},async()=>{throw Error('private')})
  bad.observe(days,false)
  const refused=await ask(bad,'link')
  assert.ok(refused.error)
  assert(!JSON.stringify(refused).includes('private'))
  console.log('PASS explicit/one-shot, metadata-only, persisted grants, refresh, throttle, dedup, source checks, change detection, detach, account rotation, errors')
} finally { rmSync(dir,{recursive:true,force:true}) }

// Exercise the actual authenticated MCP adapter with only in-memory credentials and fetch.
const { default: ts } = await import('typescript')
const compile = name => ts.transpileModule(readFileSync(new URL('../src/main/' + name + '.ts', import.meta.url),'utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText
const rpc = {}
new Function('exports',compile('mcpResponse'))(rpc)
let now = Date.UTC(2026,1,20)
class Clock extends Date { static now(){ return now+=1000 } }
let auth='synthetic-A'
const mock = id => {
  if(id==='electron')return {app:{getPath:()=>'/not-used'}}
  if(id==='path')return {join}
  if(id==='fs/promises')return {rm:async()=>{}}
  if(id==='node:crypto')return crypto
  if(id==='./mcpResponse')return rpc
  if(id==='./settings')return {getSettings:async()=>({jurisupportTokenEnc:'plain:'+auth})}
  if(['./imageSize','./agentToken','../shared/todoSummary','./jurisupportNormalize','os'].includes(id))return {}
  throw Error('unexpected module '+id)
}
const crypto=await import('node:crypto')
const target={}, posts=[]
const fetch = async (_url,options) => {
  const body=JSON.parse(options.body)
  let result={}
  if(body.method==='tools/call'){
    posts.push({...body.params,header:options.headers.Authorization})
    const data=body.params.name==='list_advisory_time_contracts'?{contracts:[],accountId:'test'}:{created:1,minutes:22,duplicates:0,locked:0}
    result={content:[{type:'text',text:JSON.stringify(data)}]}
  }
  return {status:200,headers:{get:key=>key==='mcp-session-id'?'synthetic':null},text:async()=>JSON.stringify({jsonrpc:'2.0',id:body.id,result})}
}
new Function('require','exports','fetch','Date',compile('jurisupport'))(mock,target,fetch,Clock)
const conn=await target.advisoryTimeConnection()
assert.equal(conn.list.accountId,'test')
assert.equal((await conn.sync({sample:true},()=>true)).minutes,22)
assert.deepEqual(posts.map(p=>p.name),['list_advisory_time_contracts','sync_advisory_time_session'])
assert(posts.every(p=>p.header==='Bearer synthetic-A'))
await assert.rejects(conn.sync({},()=>false))
auth='synthetic-B'
await assert.rejects(conn.sync({},()=>true))
assert.equal(posts.length,2)
const replacement=await target.advisoryTimeConnection()
await replacement.sync({},()=>true)
assert.equal(posts.at(-1).header,'Bearer synthetic-B')
console.log('PASS consent revocation and credential pinning at MCP queue dispatch')
