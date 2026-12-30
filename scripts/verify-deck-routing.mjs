// Run the bundled bridge with in-memory Electron windows, without touching
// the user's HTTP listener or sending actions to real workspaces.
import fs from 'node:fs'
import vm from 'node:vm'
import {EventEmitter} from 'node:events'
import assert from 'node:assert/strict'
const src = fs.readFileSync(new URL('../out/main/index.js', import.meta.url),'utf8')
const first = src.indexOf('function startDeckBridge(')
assert.ok(first > 0)
let handler
const log = []
const focused = []
const createWindow = id => Object.assign(new EventEmitter(), {
  id, isDestroyed: () => false, isFocused: () => false,
  webContents: {isDestroyed: () => false, send: (channel, action) => log.push({id, channel, action})}
})
const a = createWindow(1), b = createWindow(2), ipcMain = new EventEmitter()
const start = vm.runInNewContext(src.slice(first,src.indexOf('\n}', first)+2)+'\nstartDeckBridge', {
  http: {createServer(fn){handler = fn;return {on(){},listen(){},close(){}}}},
  electron: {BrowserWindow: {fromWebContents: sender => [a,b].find(w=>w.webContents === sender)}},
  bringWindowToFront: win => focused.push(win.id),
  resolvePort: () => 17420, readJsonBody: async req=>req.body, sendJson: (resolve,status,body)=>resolve(body)
})
const stop = start({ipcMain,appVersion:'0.1.412'})
const request = (url,body,headers={'content-type':'application/json'}) => new Promise(resolve=>handler({url,method:body?'POST':'GET',body,headers},resolve))
const publish = (w, activeSessionId = "tab"+w.id, activeSessionStatus = "done") => ipcMain.emit('deck:state',{sender:w.webContents},{
  activeSessionId, activeSessionStatus,
  board:{items:[{isLive:true,overrideKey:'sid:example',lastTs:4,lane:'review',tabId:'tab'+w.id}]}
})
assert.equal((await request('/health')).hasState,false)
publish(a);publish(b)
assert.equal((await request('/state')).state.windowId,1)
b.emit('focus');publish(a)
assert.equal((await request('/state')).state.windowId,2)
const cmd = {type:'board_toggle_done',windowId:2,overrideKey:'sid:example',done:true,lastTs:4,tabId:'wrong'}
assert.equal((await request('/action',cmd)).ok,true)
assert.equal(log[0].id,2)
assert.equal(log[0].action.tabId,'tab2')
assert.equal((await request('/action',{...cmd,lastTs:3})).ok,false)
a.emit('focus')
assert.equal((await request('/action',cmd)).ok,false)
assert.equal(log.length,1)
a.emit('closed')
assert.equal((await request('/state')).state.windowId,2)
const active = {...cmd, activeOnly:true, tabId:'tab2'}
assert.equal((await request('/action',active)).ok,true)
assert.equal(log[1].action.activeOnly,true)
assert.equal((await request('/action',{...active,tabId:'stale'})).ok,false)
publish(b,'another')
assert.equal((await request('/action',active)).ok,false)
publish(b,'tab2','working')
assert.equal((await request('/action',active)).ok,false)
assert.equal(log.length,2)
assert.equal((await request('/action',{type:'open_cases',requestId:'test',windowId:1})).ok,false)
assert.equal((await request('/action',{type:'open_cases',requestId:'test',windowId:2})).ok,true)
assert.equal(log.at(-1).action.type,'open_cases')
const select = {type:'open_registered_case',requestId:'test',windowId:2,caseId:'registered-60'}
const allCases = {requestId:'test',loading:false,items:Array.from({length:61},(_,i)=>({id:'registered-'+i,status:i?'active':'closed'}))}
assert.equal((await request('/action',select)).ok,false)
for (const list of [{...allCases,loading:true},{...allCases,error:'offline'},allCases]) {
  ipcMain.emit('deck:state',{sender:b.webContents},{mode:'cases',allCases:list,board:{items:[]}})
  assert.equal((await request('/action',select)).ok,list === allCases)
}
ipcMain.emit('deck:state',{sender:b.webContents},{mode:'explorer',allCases,board:{items:[]}})
assert.equal((await request('/action',select)).ok,true,'A second case can be opened from the same deck page')
assert.equal((await request('/action',{...select,windowId:1})).ok,false)
assert.equal((await request('/action',{...select,caseId:'missing'})).ok,false)
assert.equal((await request('/action',{...select,requestId:'stale'})).ok,false)
assert.equal((await request('/action',{...select,caseId:'registered-0'})).ok,false)
assert.deepEqual(focused,[2,2,2])
assert.equal(log.at(-1).action.caseId,select.caseId)
const run = {type:'todo_run_ai',todoId:'t',windowId:2}
assert.equal((await request('/action',run)).ok,false)
ipcMain.emit('deck:state',{sender:b.webContents},{board:{items:[]},todos:{hasToken:true,items:[{id:'t',status:'pending'}]}})
for (const action of [{...run,windowId:1},{...run,windowId:undefined},{...run,todoId:'missing'},
                      {type:'todo_create',windowId:1},{type:'todo_set_status',todoId:'t',windowId:1,status:'completed'}]) {
  assert.equal((await request('/action',action)).ok,false)
}
assert.equal((await request('/action',run,{'content-type':'text/plain'})).ok,false)
assert.equal((await request('/action',run,{'content-type':'application/json',origin:'https://example.com'})).ok,false)
for (const action of [run,{type:'todo_create',windowId:2}]) {
  assert.equal((await request('/action',action)).ok,true)
  assert.equal(log.at(-1).action.type,action.type)
  assert.equal(focused.at(-1),2)
}
const cached = {hasToken:true, error:'timeout', items:[{id:'t',status:'pending'}]}
const pending = {type:'todo_start',todoId:'t',windowId:2}
ipcMain.emit('deck:state',{sender:b.webContents},{board:{items:[]},todos:cached})
assert.equal((await request('/action',pending)).ok,true,'Cached items must remain navigable')
assert.equal(log.at(-1).action.showCard,true)
for (const action of [run,{...pending,windowId:1},{...pending,todoId:'deleted'},
                      {...pending,type:'todo_set_status',status:'completed'}]) {
  assert.equal((await request('/action',action)).ok,false)
}
ipcMain.emit('deck:state',{sender:b.webContents},{board:{items:[]},todos:{...cached,hasToken:false}})
assert.equal((await request('/action',pending)).ok,false)
stop()
assert.equal(b.listenerCount('focus'),0)
assert.equal(ipcMain.listenerCount('deck:state'),0)
console.log('Deck state, action routing, stale-window and stale-result checks passed')
