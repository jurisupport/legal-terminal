import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'case-management-ui-'))
const screenshot = path.join(root, '.omx/screenshots/case-management-ui.png')
await fs.mkdir(path.dirname(screenshot), { recursive: true })
const source = `
import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import CasesDashboard from './src/renderer/src/dashboard/CasesDashboard'
import TodayTodos from './src/renderer/src/dashboard/TodayTodos'
import {useCaseManagementUi} from './src/renderer/src/dashboard/useCaseManagementUi'
import {emptyCaseManagementUi} from './src/shared/caseManagement'
import {clearCaseListCache,listCasesCached,readCachedCaseList} from './src/renderer/src/dashboard/caseListCache'
import {kstDateKey} from './src/shared/todoSummary'
import './src/renderer/src/styles.css'
const today=kstDateKey(new Date());
const cs=['a','b','c','empty'].map(id=>({id,status:'active',caseName:'합성 사건 '+id,caseNumber:null,court:null,division:null,caseType:null,parties:[],hearings:[]}));
let rows=[{id:'a1',title:'계좌내역 검토',status:'pending',caseId:'a',dueDate:today,version:1,assigneeId:'one',assigneeName:'김담당'},{id:'a2',title:'계좌내역 검토',status:'pending',caseId:'a',dueDate:'2027-01-01',version:1},{id:'b1',title:'동일 제목 다른 사건',status:'pending',caseId:'b',dueDate:'2020-01-01',version:1},{id:'c1',title:'계획 없는 자문',status:'pending',caseId:'c',version:1},...Array.from({length:28},(_,i)=>({id:'risk'+i,title:'미선택 위험 '+i,status:'pending',dueDate:'2020-01-01',version:1}))];
let persisted={generation:'account-one',revision:0,ui:emptyCaseManagementUi()};
window.calls=[];window.failUpdate=false;window.failUi=false;window.deferCaseStatus=null;
const caps={queryFields:[],createFields:['reviewAt'],updateFields:['waitingFor','reviewAt','assigneeId'],statusFields:[],taskAssignees:true,evidenceSuggestions:false,caseClosure:true};
window.lt={caseManagement:{get:async()=>({ok:true,state:structuredClone(persisted)}),update:async input=>{window.calls.push(['ui',input]);if(window.failUi)return {ok:false,error:'선택 충돌'};persisted={...persisted,revision:persisted.revision+1,ui:{...persisted.ui,...input.patch}};return {ok:true,state:structuredClone(persisted)}}},js:{tokenStatus:async()=> 'ok',listCases:async(params={})=>({ok:true,cases:params.status?cs.filter(c=>c.status===params.status):cs}),hasToken:async()=>true,caseClosurePreview:async id=>({ok:true,preview:{id,version:1,status:cs.find(c=>c.id===id)?.status??'active',engagementStatus:'retained',tasks:rows.filter(t=>t.caseId===id&&['pending','in_progress','open'].includes(t.status)),blocked:false}}),updateCaseStatus:async(id,status,dispositions,version)=>{window.calls.push(['caseStatus',id,status,dispositions,version]);if(window.deferCaseStatus){const waitP=window.deferCaseStatus;window.deferCaseStatus=null;const override=await waitP;if(override)return override;}const target=cs.find(c=>c.id===id);if(target)target.status=status;return {ok:true,case:target}}},sessions:{byCase:async()=>({}),byFolder:async()=>[]},todo:{capabilities:async()=>({ok:true,capabilities:caps}),get:async id=>({ok:true,todo:rows.find(t=>t.id===id)}),assignees:async()=>({ok:true,assignees:[{id:'one',name:'김담당'},{id:'two',name:'이담당'}]}),update:async(id,patch)=>{window.calls.push(['update',id,patch]);if(window.failUpdate)return {ok:false,error:'합성 변경 실패'};rows=rows.map(t=>t.id===id?{...t,...patch,assigneeName:patch.assigneeId==='two'?'이담당':t.assigneeName}:t);return {ok:true,todo:rows.find(t=>t.id===id)}},create:async input=>{window.calls.push(['create',input]);const todo={...input,id:'created-'+rows.length,status:'pending',version:1};rows.push(todo);return {ok:true,todo}},complete:async(id)=>{window.calls.push(['complete',id]);rows=rows.map(t=>t.id===id?{...t,status:'completed'}:t);return {ok:true,todo:rows.find(t=>t.id===id)}}},app:{openExternal:async()=>{}}};
function Harness(){const [tick,setTick]=useState(0);const [view,setView]=useState('cases');window.persisted=()=>persisted;window.setView=setView;const snapshot={todos:[...rows],loading:false,error:'',hasToken:true,fetchedAt:new Date().toISOString(),refresh:()=>setTick(t=>t+1)};const ui=useCaseManagementUi(snapshot);window.ui=ui;window.refreshTasks=snapshot.refresh;const actions={onStartTask:t=>window.calls.push(['start',t.id]),onAskNextAction:t=>window.calls.push(['ai',t.id])};return <div style={{height:'100vh',overflow:'auto'}}><nav><button onClick={()=>setView('cases')}>사건 화면</button><button onClick={()=>setView('today')}>오늘 화면</button></nav>{view==='cases'?<CasesDashboard snapshot={snapshot} caseUi={ui} onOpenWorkspace={()=>{}} onBrief={()=>{}} {...actions}/>:<TodayTodos snapshot={snapshot} caseUi={ui} {...actions}/>}</div>}
createRoot(document.getElementById('root')).render(<Harness/>);
window.uiCheck=async()=>{
 const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,20))}throw Error('Timed out '+fn)};
 const buttons=(text,inEl=document)=>[...inEl.querySelectorAll('button')].filter(b=>b.textContent.trim()===text);
 const click=async(text,inEl=document)=>{const b=buttons(text,inEl)[0];if(!b)throw Error('Missing '+text);if(b.disabled)throw Error('Disabled '+text);b.click();await new Promise(r=>setTimeout(r,30))};
 const input=async(el,value)=>{const proto=el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));await new Promise(r=>setTimeout(r,30))};
 let checks=0;const check=(truth,message)=>{checks++;if(!truth)throw Error(message)};
 await wait(()=>document.querySelectorAll('.case-card').length===4&&window.ui.state);
 check(!window.calls.length,'No task mutation or AI call on dashboard entry');
 const noTodoBtn=buttons('할 일 없음 (1)')[0];check(!!noTodoBtn&&noTodoBtn.getAttribute('aria-pressed')==='false','No-todo filter button displays exact count');
 await click('할 일 없음 (1)');check(document.querySelectorAll('.case-card').length===1&&document.querySelector('.case-card .case-name').textContent==='합성 사건 empty'&&buttons('할 일 없음 (1)')[0].getAttribute('aria-pressed')==='true','No-todo filter shows only cases without open todos');
 await click('할 일 없음 (1)');check(document.querySelectorAll('.case-card').length===4&&buttons('할 일 없음 (1)')[0].getAttribute('aria-pressed')==='false','Toggling no-todo filter off restores all cases');
 // Optimistic case closure: immediately animate out, leave list before API resolves, restore on failure, then succeed
 const emptyCard=()=>[...document.querySelectorAll('.case-card')].find(el=>el.textContent.includes('합성 사건 empty'));
 const clickContextClose=async(card)=>{card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:120}));await wait(()=>document.querySelector('.ctx-menu'));const closeItem=[...document.querySelectorAll('.ctx-item')].find(li=>li.textContent.trim().endsWith('종결'));if(!closeItem)throw Error('Missing 종결 menu item');closeItem.click();await new Promise(r=>setTimeout(r,30))};
 let resolveCaseClose;
 window.deferCaseStatus=new Promise(r=>{resolveCaseClose=r});
 await clickContextClose(emptyCard());
 check(emptyCard()?.classList.contains('is-exiting'),'Closing case immediately plays disappearing animation');
 await wait(()=>!emptyCard());
 check(!emptyCard(),'Case leaves active list right after exit animation while request is still pending');
 resolveCaseClose({ok:false,error:'합성 종결 실패'});
 await wait(()=>!!emptyCard() && document.querySelector('[role="alert"]')?.textContent.includes('합성 종결 실패'));
 check(!!emptyCard(),'Failed case closure restores case card back into list');
 window.deferCaseStatus=new Promise(r=>{resolveCaseClose=r});
 await clickContextClose(emptyCard());
 check(emptyCard()?.classList.contains('is-exiting'),'Retry closure plays exit animation immediately');
 await wait(()=>!emptyCard());
 resolveCaseClose(null);
 await wait(()=>document.querySelector('[role="status"]')?.textContent.includes('종결'));
 check(!emptyCard(),'Succeeded case closure keeps card removed cleanly');
 const first=document.querySelector('.case-card');await click('다음 할일 선택·새 할일',first);let dialog=document.querySelector('dialog');
 const items=[...dialog.querySelectorAll('.case-task-item')];check(items.length===2,'Same-case task rows use ID');
 await click('다음 할일로 선택',items[1]);check(window.persisted().ui.selectedTaskByCase.a==='a2','Selection persists exact ID');
 const item=items[0];await click('기다리는 중',item);await input(item.querySelector('input[placeholder="의뢰인 계좌내역 회신"]'),'의뢰인 자료 회신');await input(item.querySelector('input[type=date]'),'2027-01-10');window.failUpdate=true;await click('대기 저장',item);check(item.textContent.includes('합성 변경 실패')&&item.querySelector('input[placeholder="의뢰인 계좌내역 회신"]').value==='의뢰인 자료 회신','Failed waiting edit keeps input');check(!rows[0].waitingFor,'Failed wait does not alter state');window.failUpdate=false;await click('대기 저장',item);const waiting=window.calls.findLast(c=>c[0]==='update')[2];check(waiting.waitingFor==='의뢰인 자료 회신'&&waiting.version===1&&!('dueDate' in waiting),'Atomic waiting patch excludes deadline');check(rows[0].dueDate===today,'Wait preserves deadline');await click('다시 시작',item);const resumed=window.calls.findLast(c=>c[0]==='update')[2];check(resumed.waitingFor===null&&resumed.reviewAt===null&&!('dueDate' in resumed),'Resume explicitly clears waiting/review only');
 await click('담당 조정',item);await input(item.querySelector('select'),'two');window.failUpdate=true;await click('담당 저장',item);check(rows[0].assigneeId==='one'&&item.querySelector('select').value==='two','Failed assignment preserves existing owner and draft');window.failUpdate=false;await click('담당 저장',item);check(rows[0].assigneeId==='two','Permitted assignment persisted');
 const title=dialog.querySelector('input[placeholder="다음에 할 구체적인 일"]');const quickDue=dialog.querySelector('.todo-create input[type=date]');check(quickDue.value===today,'Case task creation defaults due date to today');await input(title,'새 자문 검토');const count=window.calls.filter(c=>c[0]==='create').length;title.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}));await new Promise(r=>setTimeout(r,30));check(window.calls.filter(c=>c[0]==='create').length===count,'IME Enter never submits');await click('이 사건에 추가',dialog);check(window.calls.findLast(c=>c[0]==='create')[1].caseId==='a'&&kstDateKey(window.calls.findLast(c=>c[0]==='create')[1].dueDate)===today,'Quick creation uses exact case ID and defaults due date to today');await click('닫기',dialog);
 await click('한 사건씩 정리');dialog=document.querySelector('dialog');await wait(()=>dialog.querySelector('h3'));const startTitle=dialog.querySelector('h3').textContent;const mutations=window.calls.filter(c=>c[0]==='update'||c[0]==='complete').length;window.failUi=true;await click('이번에는 건너뛰기',dialog);check(dialog.querySelector('h3').textContent===startTitle&&dialog.textContent.includes('선택 충돌'),'Cursor save conflict cannot advance recovery');window.failUi=false;await click('이번에는 건너뛰기',dialog);const nextTitle=dialog.querySelector('h3').textContent;check(nextTitle!==startTitle,'Skip advances one case');check(window.calls.filter(c=>c[0]==='update'||c[0]==='complete').length===mutations,'Skip never changes task/deadline');await click('여기서 마치기',dialog);await click('한 사건씩 정리 이어가기');dialog=document.querySelector('dialog');check(dialog.querySelector('h3').textContent===nextTitle,'Recovery cursor resumes');await click('닫기',dialog);
 await click('오늘 화면');await wait(()=>document.querySelector('.today-management'));check(document.querySelector('[aria-label="먼저 확인"]').querySelectorAll('li').length===31,'All risks beyond 24 remain visible');check(!document.querySelector('[aria-label="먼저 확인"]').textContent.includes('계획 없는 자문'),'Undated not automatically today risk');const add=document.querySelector('select[aria-label="오늘 할 일 추가"]');for(const id of ['a1','a2','b1','c1'])await input(add,id);check(window.persisted().ui.focus.taskIds.length===4,'Soft limit permits four focus tasks');check(document.querySelector('[aria-label="먼저 확인"]').querySelectorAll('li').length===31,'Choosing focus never hides other risks');window.failUi=true;await click('오늘 선택 해제',document.querySelector('[aria-label="오늘 선택"]'));check(window.persisted().ui.focus.taskIds.length===4&&window.ui.state.ui.focus.taskIds.length===4,'Failed focus write keeps previous state');window.failUi=false;
 check(!window.calls.some(c=>c[0]==='ai'),'No implicit AI calls');await click('지금 시작',document.querySelector('[aria-label="오늘 선택"]'));check(window.calls.at(-1)[0]==='start'&&window.calls.at(-1)[1]==='a1','Explicit task starts source ID');
 await window.ui.refresh();
 rows=rows.map(t=>t.id==='a2'?{...t,status:'completed'}:t);window.refreshTasks();await wait(()=>!window.persisted().ui.selectedTaskByCase.a);check(!window.persisted().ui.focus.taskIds.includes('a2'),'Completed tasks prune persisted representative and focus IDs');
 await click('사건 화면');await wait(()=>document.querySelectorAll('.case-card').length>=3);
 const activeCount=document.querySelectorAll('.case-card').length;
 if(buttons('할 일 없음 (1)').length){rows=[...rows,{id:'empty-1',title:'새 할일',status:'pending',caseId:'empty',version:1}];window.refreshTasks();}
 await wait(()=>buttons('할 일 없음 (0)').length===1);await click('할 일 없음 (0)');
 check(document.querySelectorAll('.case-card').length===0&&document.body.textContent.includes('할 일이 없는 사건이 없습니다.'),'Empty state appears when all active cases have open todos');
 await click('전체 사건 보기');await wait(()=>document.querySelectorAll('.case-card').length===activeCount);
 const originalList=window.lt.js.listCases;let resolveOld;clearCaseListCache();window.lt.js.listCases=()=>new Promise(resolve=>{resolveOld=resolve});const oldRequest=listCasesCached({status:'active'});clearCaseListCache();window.lt.js.listCases=originalList;await listCasesCached({status:'active'});resolveOld({ok:true,cases:[{id:'old-account'}]});check(!(await oldRequest).ok&&readCachedCaseList({status:'active'}).every(c=>c.id!=='old-account'),'Late old-account case response cannot repopulate cache');
 return {checks};
};
`
await build({ stdin: { contents: source, resolveDir: root, loader: 'tsx' }, bundle: true, outfile: path.join(temp, 'ui.js'), platform: 'browser', loader: { '.ttf': 'file' }, jsx: 'automatic' })
await fs.writeFile(path.join(temp, 'index.html'), '<html><head><meta charset="utf-8"><link rel="stylesheet" href="ui.css"></head><body><div id="root"></div><script src="ui.js"></script></body></html>')
await fs.writeFile(path.join(temp, 'main.cjs'), `const {app,BrowserWindow}=require('electron');const fs=require('fs');app.whenReady().then(async()=>{const w=new BrowserWindow({width:1280,height:1000,show:false,webPreferences:{contextIsolation:true,nodeIntegration:false}});try{await w.loadFile(${JSON.stringify(path.join(temp,'index.html'))});let result;for(let i=0;i<100;i++){if(await w.webContents.executeJavaScript('typeof window.uiCheck === "function"'))break;await new Promise(r=>setTimeout(r,20))}result=await w.webContents.executeJavaScript('window.uiCheck()');fs.writeFileSync(${JSON.stringify(screenshot)},(await w.webContents.capturePage()).toPNG());w.setSize(500,900);await new Promise(r=>setTimeout(r,150));if(await w.webContents.executeJavaScript('document.documentElement.scrollWidth > window.innerWidth'))throw Error('Narrow viewport horizontal overflow');fs.writeFileSync(${JSON.stringify(screenshot.replace('.png','-narrow.png'))},(await w.webContents.capturePage()).toPNG());await w.webContents.executeJavaScript("window.setView('cases')");await new Promise(r=>setTimeout(r,100));await w.webContents.executeJavaScript("[...document.querySelectorAll('button')].find(b=>b.textContent==='다음 할일 선택·새 할일').click()");await new Promise(r=>setTimeout(r,100));if(await w.webContents.executeJavaScript("[...document.querySelectorAll('dialog button')].some(b=>{const d=b.closest('dialog').getBoundingClientRect(),r=b.getBoundingClientRect();return r.left<d.left||r.right>d.right})"))throw Error('Dialog action buttons clipped at narrow width');fs.writeFileSync(${JSON.stringify(screenshot.replace('.png','-panel-narrow.png'))},(await w.webContents.capturePage()).toPNG());console.log('CASE_MANAGEMENT_UI_RESULT '+JSON.stringify(result));app.exit(0)}catch(e){console.error(e);fs.writeFileSync(${JSON.stringify(screenshot)},(await w.webContents.capturePage()).toPNG());app.exit(1)}})`)
const electron = createRequire(import.meta.url)('electron')
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
try {
 const result = await new Promise((resolve, reject) => {const child=spawn(electron,[path.join(temp,'main.cjs'),`--user-data-dir=${path.join(temp,'profile')}`],{env});let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);child.on('error',reject);child.on('exit',code=>resolve({code,output}));setTimeout(()=>{child.kill();reject(new Error('UI test timeout'))},30000).unref()})
 assert.equal(result.code,0,result.output)
 console.log(result.output.split('\n').filter(line=>line.includes('CASE_MANAGEMENT_UI_RESULT')).join('\n'))
 console.log(`Screenshot: ${screenshot}`)
} finally { await fs.rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
