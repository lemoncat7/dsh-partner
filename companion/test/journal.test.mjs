import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const project=fileURLToPath(new URL('../',import.meta.url))
const runtime=process.env.DSH_ANIMA_TEST_ROOT
const skip=!runtime && 'Set DSH_ANIMA_TEST_ROOT to an installed runtime'
const id='new-river'
const time=(day,hour='12:00:00')=>Date.parse('2026-12-'+day+'T'+hour+'+08:00')
const entry=(key,day,prompt)=>({source:'direct',key:key.repeat(64),at:time(day),prompt,reply:'好呀'})

async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'companions-journal-'))
  const file=join(base,'plugin/dist/journal.mjs'), root=join(base,'root')
  let store,engine,journal
  t.after(async()=>{
    journal?.close()
    engine?.close()
    store?.close()
    await rm(base,{recursive:true,force:true})
  })
  const pins=JSON.parse(await readFile(join(project,'anima/runtimes.json'),'utf8'))
  await build({stdin:{resolveDir:join(project,'src'),contents:
    "export {AnimaRuntime} from './anima-runtime.ts';export {DailyJournal,localDate,nextDigest} from './journal.ts';export {Roster} from './roster.ts'"},
    bundle:true,platform:'node',target:'node22',format:'esm',outfile:file,define:{ANIMA_RUNTIMES:JSON.stringify(pins)}})
  const api=await import(pathToFileURL(file))
  const requests=[],warnings=[]
  const state={now:time(15),answer:'约好周六去海边。'}
  const ctx={logger:{warn:text=>warnings.push(text)},get:key=>({
    agentDefaultModel:{currentSelection:()=>({provider:'test',model:'local'})},
    llm:{async *stream(request) {
      requests.push(request)
      if (state.hold) await state.hold
      if (state.fail) throw Error('provider-private')
      yield {type:'text-delta',text:state.answer,index:0}
      yield {type:'finish',reason:{kind:'stop'}}
    }},
  })[key]}
  if (runtime) {
    await cp(join(project,'anima'),join(base,'plugin/anima'),{recursive:true})
    await mkdir(root)
    for (const dir of ['python','deps','versions']) await symlink(resolve(runtime,dir),join(root,dir),'dir')
    await copyFile(join(runtime,'active.json'),join(root,'active.json'))
    store=new api.Roster(':memory:')
    store.change('save',{entry:{id,name:'小舟',group:'child'},creating:true,seed:{score:0,policy:'automatic',notes:[]}},'')
    assert.equal(store.automaticMemory(id),true)
  }
  async function restart({schedule=true}={}){
    journal?.close()
    engine?.close()
    engine=await api.AnimaRuntime.load(root,store.database)
    assert.equal(engine.enabled,true)
    journal=new api.DailyJournal(ctx,store,engine,()=>state.now)
    if (schedule) journal.start()
    return journal
  }
  const policy=policy=>store.change('mind',{id,op:'policy',version:store.mindVersion(id),policy},'')
  return {...api,ctx,restart,requests,warnings,state,policy}
}

test('midnight and the single daily digest timer are tied to Beijing time',async t=>{
  const {localDate,nextDigest}=await fixture(t)
  assert.equal(localDate(time(15,'00:00:00')-1),'2026-12-14')
  assert.equal(localDate(time(15,'00:00:00')),'2026-12-15')
  const tick=time(15,'00:10:00')
  assert.equal(nextDigest(tick-1),tick)
  assert.equal(nextDigest(tick),time(16,'00:10:00'))
  assert.equal(nextDigest(tick+1),time(16,'00:10:00'))
})

test('private idle context checks live consent, current mood and a narrow prompt projection',async t=>{
  const {DailyJournal,ctx,requests}=await fixture(t)
  let enabled=true,version=1,expression={manual:false}
  const now=time(15),pending=Promise.withResolvers()
  const store={automaticMemory:()=>enabled,mindVersion:()=>version,groupExpression:()=>expression}
  const recent=[
    {...entry('a',14,'秘密私聊'),source:'direct'},
    {...entry('b',14,'群聊'),source:'group'},
    {...entry('c',14,'约好看海'),source:'main',channel:'qq'},
  ]
  const data={recent,state:'steady',guidance:'SDK mood',lastPrivateAt:time(14)}
  const calls=[]
  const engine={enabled:true,async journal(partner,query){
    calls.push({partner,query})
    return pending.promise
  }}
  const journal=new DailyJournal(ctx,store,engine,()=>now)
  const loading=journal.idleContext(id)
  version++
  pending.resolve(data)
  assert.deepEqual(await loading,{recent:[]})
  assert.deepEqual(calls,[{partner:id,query:{op:'idle-context',now}}])
  const projected={recent:[{at:time(14),source:'main',prompt:'约好看海'}],lastPrivateAt:time(14)}
  assert.deepEqual(await journal.idleContext(id),{...projected,state:'steady',guidance:'SDK mood'})
  expression={manual:true}
  assert.deepEqual(await journal.idleContext(id),projected)
  expression=undefined
  assert.deepEqual(await journal.idleContext(id),projected)
  recent[2].prompt='不要记录这句话'
  data.lastPrivateAt=now+1
  assert.deepEqual(await journal.idleContext(id),{recent:[]})
  enabled=false
  assert.deepEqual(await journal.idleContext(id),{recent:[]})
  assert.equal(calls.length,5)
  assert.deepEqual(requests,[])
})

test('idle memory survives group traffic without replaying raw channel messages or deleted days',{skip},async t=>{
  const {restart,requests,policy,state}=await fixture(t)
  // An unrelated startup digest of yesterday's entry can fire on a slow worker.
  const j=await restart({schedule:false})
  assert.deepEqual(await j.idleContext(id),{recent:[]})
  await j.record(id,{...entry('a',14,'周六一起去海边吧'),source:'main',channel:'qq'},()=>true)
  await j.record(id,entry('b',15,'其他私聊'),()=>true)
  for (let i=1;i<=8;i++)
    await j.record(id,{...entry(String(i),15,'群友聊天'),at:state.now+i,source:'group',reply:''},()=>true)
  state.now+=10
  assert.ok((await j.recall(id)).recent.every(e=>e.source==='group'))
  assert.deepEqual(await j.idleContext(id),{
    recent:[{at:time(14),source:'main',prompt:'周六一起去海边吧'}],lastPrivateAt:time(15),
  })
  const [,day]=(await j.view(id)).days
  await j.manage(id,{...day,op:'delete'},'')
  assert.deepEqual(await j.idleContext(id),{recent:[],lastPrivateAt:time(15)})
  policy('paused')
  assert.deepEqual(await j.idleContext(id),{recent:[]})
  assert.deepEqual(requests,[])
})

test('an explicit catch-up joins the startup scan through its final save',async t=>{
  const {DailyJournal,ctx,requests}=await fixture(t)
  const saved=Promise.withResolvers()
  const operations=[],finished=[]
  const store={automaticMemory:()=>true,journalIds:()=>[id]}
  const engine={enabled:true,async journal(_,query){
    operations.push(query.op)
    if (query.op==='days') return {days:[{date:'2026-12-14',status:'pending',version:1,text:'',count:1}]}
    if (query.op==='sources') return {version:2,items:[entry('a',14,'周六去看海吧')]}
    return saved.promise
  }}
  const journal=new DailyJournal(ctx,store,engine,()=>time(15))
  const startup=journal.catchUp().then(()=>finished.push('startup'))
  const explicit=journal.catchUp(id).then(()=>finished.push('explicit'))
  // All work except the pending save uses synchronous fixtures and microtasks.
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(operations,['days','sources','save'])
  assert.deepEqual(finished,[])
  saved.resolve()
  await Promise.all([startup,explicit])
  assert.deepEqual(finished.sort(),['explicit','startup'])
  assert.deepEqual(operations,['days','sources','save'])
  assert.equal(requests.length,1)
})

test('owner can page through Brain without a main session, including late and same-time deliveries',{skip},async t=>{
  const {restart,requests,policy,state}=await fixture(t)
  state.now=time(15)
  const j=await restart()
  const item=(i,changes={})=>({...entry('a',15,'海边散步 '+i),key:i.toString(16).padStart(64,'0'),channel:'qq',...changes})
  for(let i=1;i<=38;i++) await j.record(id,item(i),()=>true)
  await j.record(id,item(39,{source:'group',reply:'',at:time(15,'10:00:00')}),()=>true)
  for (const [index,prompt] of ['这次不记录','不 保存今天的交流','this is off the record'].entries())
    await j.record(id,item(40+index,{prompt}),()=>true)
  const latest=await j.history(id,4)
  assert.equal(latest.available,true)
  const head=await j.history(id,32)
  assert.equal(head.turns.length,32)
  assert.deepEqual(latest.turns,head.turns.slice(0,4))
  assert.equal(head.before,head.turns.at(-1).seq)
  const tail=await j.history(id,32,head.before)
  const rows=[...head.turns,...tail.turns]
  assert.equal(tail.before,undefined)
  assert.equal(rows.length,39)
  assert.equal(new Set(rows.map(turn=>turn.seq)).size,39)
  assert.equal(rows.at(-1).source,'group')
  assert.equal(rows.at(-1).reply,'')
  assert.ok(rows.every(row=>row.channel==='qq' && !('key' in row)))
  policy('paused')
  const reopened=await restart()
  assert.deepEqual(await reopened.history(id,4),latest)
  assert.deepEqual(await reopened.recall(id),{recent:[],summaries:[]})
  const [day]=(await reopened.view(id)).days
  await reopened.manage(id,{...day,op:'delete'},'')
  assert.deepEqual(await reopened.history(id,32),{available:true,turns:[]})
  await assert.rejects(reopened.history(id,32,head.before),{status:409})
  assert.deepEqual(requests,[])
})

test('daily digests use confirmed events once across restart, with edit and removal fencing stale changes',{skip},async t=>{
  const {restart,state,requests}=await fixture(t)
  state.now=time(15,'00:09:59')
  const j=await restart()
  const same=entry('a',14,'周六一起去海边吧')
  await j.record(id,same,()=>true)
  await j.record(id,same,()=>true)
  await j.record(id,entry('b',13,'授权已撤回'),()=>false)
  await j.record(id,entry('c',13,'不要记录这句话'),()=>true)
  await j.record(id,{...entry('d',14,'我喜欢看海'),source:'group',reply:''},()=>true)
  await j.record(id,{...entry('e',14,'请帮我'),source:'group',reply:'群友引用'},()=>true)
  await j.record(id,{...entry('f',15,'刚过午夜'),at:time(15,'00:00:01')},()=>true)
  await j.catchUp()
  assert.deepEqual(requests,[])
  assert.deepEqual((await j.view(id)).days.map(d=>[d.date,d.count,d.status]),
    [['2026-12-15',1,'pending'],['2026-12-14',2,'pending']])
  state.now=time(15,'00:10:00')
  await Promise.all([j.catchUp(),j.catchUp(id)])
  assert.equal(requests.length,1)
  assert.deepEqual(requests[0].tools,[])
  const input=requests[0].messages[0].content[0].text
  assert.match(input,/周六一起去海边吧/)
  assert.match(input,/我喜欢看海/)
  assert.doesNotMatch(input,/刚过午夜|授权已撤回|不要记录|群友引用|aaaaaa|好呀/)
  const j2=await restart()
  await j2.catchUp()
  assert.equal(requests.length,1)
  const [,day]=(await j2.view(id)).days
  assert.equal(day.status,'ready')
  assert.equal(day.text,state.answer)
  assert.equal((await j2.recall(id)).recent.length,3)
  const edit={...day,op:'edit',text:'改成周日去海边。'}
  await j2.manage(id,edit,'')
  await assert.rejects(j2.manage(id,edit,''),{status:409})
  const recall=await j2.recall(id)
  assert.deepEqual(recall.summaries,[{date:day.date,text:edit.text}])
  assert.deepEqual(recall.recent.map(r=>r.prompt),['刚过午夜'])
  const [,updated]=(await j2.view(id)).days
  await j2.manage(id,{...updated,op:'delete'},'')
  await j2.record(id,same,()=>true)
  assert.deepEqual((await j2.recall(id)).summaries,[])
  assert.equal((await j2.view(id)).days.length,1)
})

test('failed days require explicit retry and a pause cancels an in-flight summary',{skip},async t=>{
  const {restart,state,requests,warnings,policy}=await fixture(t)
  const j=await restart()
  state.fail=true
  await j.record(id,entry('a',12,'去海边散步'),()=>true)
  await j.catchUp()
  assert.equal(requests.length,1)
  assert.equal(warnings.length,1)
  assert.doesNotMatch(warnings[0],/provider-private/)
  const j2=await restart()
  await j2.catchUp()
  assert.equal(requests.length,1)
  const [failed]=(await j2.view(id)).days
  assert.equal(failed.status,'failed')
  state.fail=false
  const held=Promise.withResolvers()
  state.hold=held.promise
  await j2.manage(id,{...failed,op:'retry'},'')
  const wait=fn=>t.waitFor(fn,{interval:25,timeout:6000})
  await wait(()=>assert.equal(requests.length,2))
  assert.equal((await j2.view(id)).days[0].status,'running')
  await assert.rejects(j2.manage(id,{...failed,op:'retry'},''),{status:409})
  policy('paused')
  assert.equal(requests[1].signal.aborted,true)
  held.resolve()
  await wait(async()=>assert.equal((await j2.view(id)).days[0].status,'failed'))
  assert.deepEqual(await j2.recall(id),{recent:[],summaries:[]})
  await j2.record(id,entry('b',13,'暂停时不记'),()=>true)
  const [retry]=(await j2.view(id)).days
  await assert.rejects(j2.manage(id,{...retry,op:'retry'},''),{status:409})
  policy('automatic')
  await j2.manage(id,{...retry,op:'retry'},'')
  await wait(async()=>assert.equal((await j2.view(id)).days[0].status,'ready'))
  assert.equal((await j2.view(id)).days.length,1)
  assert.equal(requests.length,3)
})
