// Synthetic profile and IPC stub only; no provider or worklog access.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { createRequire } from 'node:module'

const temp=await mkdtemp(join(tmpdir(),'lt-time-ui-'))
const shots=join(process.cwd(),'.omx','screenshots')
await mkdir(shots,{recursive:true})
const fixture = `
import { createRoot } from 'react-dom/client'
import WorkLogView from './src/renderer/src/dashboard/WorkLogView'
const now = Date.now()
const entry = { sessionId:'demo', provider:'codex', lastTs:now, firstTs:now-3600000, count:5,
  caseName:'가상 공급계약 검토', title:'발주 변경 통지와 대응 방법', firstText:'공급 일정을 바꾸려면 무엇이 필요합니까?', status:'done', who:'일반 대화' }
const contract = { id:'33333333-3333-4333-8333-333333333333', caseId:'11111111-1111-4111-8111-111111111111',
  title:'연간 자문',clientName:'가상 기업',caseName:entry.caseName,startDate:'2026-01-01',endDate:'2026-12-31'}
const calls=[]
let linked=false
window.lt={ js:{onTokenChanged:()=>()=>{}}, sessions:{
  workLog:async()=>[{date:new Date(now).toISOString().slice(0,10),epoch:now,items:[entry]}],
  transcript:async()=>null,
  advisoryTime:async(input)=>{
    calls.push(input)
    if(input.action==='contracts')return {linked,contracts:[contract],accountId:'22222222-2222-4222-8222-222222222222'}
    if(input.action==='link'||input.action==='once'){
      linked=input.action==='link'
      return {linked,result:{created:1,minutes:22,duplicates:0,locked:0}}
    }
    if(input.action==='unlink')linked=false
    return {linked}
  }
}}
const wait=async predicate=>{for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20))}throw Error('UI did not settle')}
const button=text=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===text)
const click=async t=>{await wait(()=>button(t)&&!button(t).disabled);button(t).click()}
const check=cond=>{if(!cond)throw Error('Unexpected UI state')}
createRoot(document.getElementById('root')).render(<WorkLogView full onResume={()=>{}}/>)
window.pick=async()=>{
 await wait(()=>document.querySelector('.wlog-row'))
 document.querySelector('.wlog-row').click()
 await wait(()=>calls.length===1)
 await click('자문계약 선택')
 await wait(()=>document.querySelector('.wlog-time select'))
 const s=document.querySelector('.wlog-time select')
 check(s.value===''&&button('자동 연동 시작').disabled)
 s.value=contract.id;s.dispatchEvent(new Event('change',{bubbles:true}))
 await wait(()=>document.querySelector('.wlog-time input'))
 check(button('자동 연동 시작').disabled)
 document.querySelector('.wlog-time input').click()
 await wait(()=>!button('자동 연동 시작').disabled)
}
window.sync=async()=>{
 await click('자동 연동 시작')
 await wait(()=>button('자동 연동 해제'))
 check(calls.map(c=>c.action).join(',')==='status,contracts,link')
 check(document.querySelector('.wlog-time').innerText.includes('22분'))
 check(calls[2].contractId===contract.id&&calls[2].provider==='codex'&&calls[2].sourceKey==='local')
 check(!JSON.stringify(calls).includes(entry.caseName))
}
window.finish=async()=>{
 await click('자동 연동 해제')
 await click('자문계약 선택')
 await wait(()=>document.querySelector('.wlog-time select'))
 const s=document.querySelector('.wlog-time select')
 s.value=contract.id;s.dispatchEvent(new Event('change',{bubbles:true}))
 await wait(()=>document.querySelector('.wlog-time input'))
 document.querySelector('.wlog-time input').click()
 await click('한 번만 전송')
 await wait(()=>calls.length===6)
 check(calls[3].action==='unlink'&&calls[5].action==='once'&&!linked)
}
`
try {
  await build({stdin:{contents:fixture,resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'browser',jsx:'automatic',outfile:join(temp,'ui.js')})
  await writeFile(join(temp,'style.css'),await readFile('src/renderer/src/styles.css','utf8'))
  await writeFile(join(temp,'index.html'),'<meta charset="utf-8"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="ui.css"><div id="root" style="height:100vh;display:flex;flex-direction:column"></div><script src="ui.js"></script>')
  await writeFile(join(temp,'main.cjs'), `
  const {app,BrowserWindow}=require('electron')
  const fs=require('node:fs')
  app.whenReady().then(async()=>{
    const w=new BrowserWindow({width:1220,height:850,show:false})
    await w.loadFile('${join(temp,'index.html').replaceAll("\\","/")}')
    for(const name of ['pick','sync','finish']){
      await w.webContents.executeJavaScript('window.'+name+'()')
      await new Promise(r=>setTimeout(r,100))
      if(name!=='finish')fs.writeFileSync(${JSON.stringify(shots)}+'/time-'+name+'.png',(await w.webContents.capturePage()).toPNG())
    }
    console.log('PASS synthetic work time UI')
    app.exit(0)
  }).catch(e=>{console.error(e);app.exit(1)})
  `)
  const env={...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  const electron=createRequire(import.meta.url)('electron')
  const result=spawnSync(electron,[join(temp,'main.cjs'),'--user-data-dir='+join(temp,'profile')],{env,encoding:'utf8',timeout:22000})
  assert.equal(result.status,0,result.stderr+result.stdout)
  console.log(result.stdout.trim())
} finally {await rm(temp,{recursive:true,force:true})}
