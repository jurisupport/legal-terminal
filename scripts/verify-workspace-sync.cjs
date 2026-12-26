const ts=require('typescript'), vm=require('node:vm'), fs=require('node:fs'), assert=require('node:assert/strict')
const {EventEmitter}=require('node:events'), {PassThrough}=require('node:stream')
const handlers={}, settings={}, sender={mainFrame:{}}, evt={sender,senderFrame:sender.mainFrame}
let changed, worker, answer=0, quit
const testModules={
 'electron':{app:{isPackaged:true,on:(_,fn)=>quit=fn},BrowserWindow:{fromWebContents:()=>({})},dialog:{showMessageBox:async()=>({response:answer})},ipcMain:{handle:(k,f)=>handlers[k]=f}},
 './settings':{getSettings:async()=>settings,setSettings:async p=>Object.assign(settings,p)},
 './jurisupport':{onAgentMcpAccountChange:f=>changed=f,workspaceToken:async()=>'fixture-only'},
 'node:child_process':{spawn:(file,args,opts)=>{
   assert.ok(!args.includes('fixture-only'))
   assert.ok(args.includes('--token-stdin'))
   worker=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}})
   return worker
 }}
}
const js=ts.transpileModule(fs.readFileSync('src/main/workspaceSync.ts','utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText
const api={}
vm.runInNewContext(js,{exports:api,process:{resourcesPath:'/app',platform:'darwin'},require:m=>testModules[m]||require(m)})
;(async()=>{
 api.registerWorkspaceSync()
 const set=enabled=>handlers['workspace:set'](evt,enabled)
 const status=handlers['workspace:status']
 await set(true); assert.equal(status().running,false)
 answer=1
 await set(true); assert.equal(status().running,true)
 assert.equal(worker.stdin.read().toString(),'fixture-only\n')
 worker.stdout.write('{"state":"synced"}\n')
 assert.equal(status().state,'동기화됨')
 changed()
 assert.ok(worker.killed);assert.equal(status().running,false)
 worker.stdout.write('{"state":"synced"}\n'); assert.equal(status().state,'꺼짐')
 await set(true);await set(false);assert.equal(settings.workspaceSync,false)
 await assert.rejects(()=>handlers['workspace:set']({sender,senderFrame:{}},true))
 await set(true); quit();assert.ok(worker.killed)
 console.log('desktop: consent, protected pipe, IPC, stale response, account change, stop, quit OK')
})().catch(e=>{console.error(e); process.exitCode=1})
