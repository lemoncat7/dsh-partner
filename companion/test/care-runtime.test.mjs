import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const js=await build({
  stdin:{contents:"export {Roster} from './roster.ts'; export {registerCare} from './care-runtime.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  bundle:true,platform:'node',format:'esm',packages:'external',write:false,
})
const {Roster,registerCare}=await import('data:text/javascript;base64,'+Buffer.from(js.outputFiles[0].contents).toString('base64'))
const id='new-care-local'
const entry={id,group:'female',name:'小满'}
const hour=3600000
const wait=ms=>new Promise(done=>setTimeout(done,ms))
const tick=async check=>{
  for(let i=0;i<120;i++){
    if(check())return
    await wait(10)
  }
  throw Error('Model fixture did not reach the expected state')
}
function fixture(t,file=':memory:') {
  const clock=t.mock.method(Date,'now',()=>Date.UTC(2026,5,1,15,0))
  const setTime=value=>clock.mock.mockImplementation(()=>value)
  let db=new Roster(file)
  const identity={roleText:'星空旅行者',address:'队长',groupPersona:'仅用于公开场合',greeting:'旧问候'}
  db.change('save',{entry,creating:true,identity},'')
  const mind=()=>db.mind(id)
  const edit=body=>db.change('mind',{id,version:db.mindVersion(id),...body},'')
  const add=(text,lifetime='forever')=>edit({op:'add',kind:'fact',text,lifetime}).notes.find(n=>n.text===text).id
  const noteId=add('周末要去露营')
  const other=add('不带入的另一条记忆')
  const care=(days,letter)=>edit({op:'care',days,noteId,letter})
  const state=()=>mind().life.items.find(i=>i.id===noteId)?.letter?.state
  const calls=[]
  const replies=[]
  const model={
    agentDefaultModel:{currentSelection:()=>({provider:'mock',model:'offline'})},
    llm:{async *stream(opts){
      calls.push(opts)
      const reply=replies.shift()
      if (typeof reply==='function') return yield* reply(opts)
      yield {type:'text-delta',index:0,text:reply||'队长，露营计划怎么样啦？'}
      yield {type:'finish',reason:{kind:'stop'}}
    }}
  }
  const ctx={get:k=>model[k]}
  let detach
  const stop=()=>{detach?.();detach=undefined}
  const start=()=>{stop();detach=registerCare(ctx,db)}
  const reopen=()=>{stop();db.close();db=new Roster(file);start()}
  const toggle=enabled=>db.change('save',{entry,identity:{enabled},version:db.snapshot().created[0].version},'')
  t.after(()=>{stop();db.close()})
  return {db,model,other,edit,care,calls,replies,mind,noteId,state,start,stop,reopen,toggle,setTime,add}
}

test('no permission, no timers, model calls or idle SQL. Only one chosen care topic is used after opt-in',async t=>{
  const {db,edit,mind,care,calls,start,state,setTime}=fixture(t)
  care(0)
  const sql=t.mock.method(DatabaseSync.prototype,'prepare')
  const timers=t.mock.method(globalThis,'setTimeout')
  start()
  assert.equal(timers.mock.callCount(),0)
  assert.equal(sql.mock.callCount(),0)
  timers.mock.restore()
  sql.mock.restore()
  assert.equal(calls.length,0)
  care(0,'send')
  await tick(()=>state()==='unread')
  const {summary,life}=mind()
  assert.equal(summary.unreadLetters,1)
  assert.equal(summary.due,0)
  assert.equal(life.items[0].letter.text,'队长，露营计划怎么样啦？')
  assert.equal(calls.length,1)
  const [input]=calls
  assert.deepEqual(input.tools,[])
  assert.equal(input.provider,'mock')
  const prompt=JSON.stringify(input.messages)
  assert.match(prompt,/队长/)
  assert.match(prompt,/星空旅行者/)
  assert.match(prompt,/周末要去露营/)
  assert.doesNotMatch(prompt,/不带入|仅用于公开|旧问候/)
  assert.doesNotMatch(JSON.stringify(db.snapshot()),/露营计划怎么样/)
  const now=Date.now()
  care(undefined,'later')
  assert.equal(state(),'later')
  assert.equal(db.nextLetter().at,now+hour)
  setTime(now+hour)
  start()
  await tick(()=>state()==='unread')
  care(undefined,'read')
  assert.equal(mind().summary.unreadLetters,undefined)
  assert.equal(state(),'read')
  start()
  await wait(10)
  assert.equal(calls.length,1)
  assert.throws(()=>care(undefined,'retry'),{status:400})
  care(-1)
  assert.equal(mind().life.items.length,0)
})

test('sleep defers a scheduled note, pausing prevents generation, waking up permits the single requested turn',async t=>{
  const {db,edit,care,calls,start,state,setTime,toggle}=fixture(t)
  edit({op:'routine',enabled:true,zone:'Asia/Shanghai'})
  care(0,'send')
  const now=Date.now()
  assert.equal(db.nextLetter().at,now+8*hour)
  start()
  edit({op:'policy',policy:'paused'})
  assert.equal(db.nextLetter(),undefined)
  assert.throws(()=>care(1,'send'),{status:409})
  edit({op:'policy',policy:'review'})
  toggle(false)
  assert.throws(()=>care(1,'send'),{status:409})
  edit({op:'wake'})
  await wait(10)
  assert.equal(calls.length,0)
  toggle(true)
  await tick(()=>state()==='unread')
  assert.equal(calls.length,1)
  care(1,'send')
  assert.equal(db.nextLetter().at,now+32*hour)
  care(undefined,'cancel')
  setTime(now+32*hour)
  start()
  await wait(10)
  assert.equal(calls.length,1)
})

test('fail closed on tool, incomplete, sensitive or invented delivery. No automatic retry after a claim',async t=>{
  const {state,care,mind,start,calls,replies}=fixture(t)
  replies.push(function*(){yield {type:'tool-call-delta',index:0,text:'tool'}})
  replies.push(function*(){yield {type:'text-delta',text:'未完成'}})
  replies.push('验证码 123456','我已经帮你预约好了。')
  start()
  care(0,'send')
  for(let count=1;count<=4;count++){
    await tick(()=>state()==='failed')
    assert.equal(mind().summary.letterFailures,1)
    assert.equal(mind().life.items[0].letter.text,undefined)
    start()
    await wait(10)
    assert.equal(calls.length,count)
    care(undefined,'retry')
  }
  await tick(()=>state()==='unread')
  assert.equal(calls.length,5)
})

test('cancel, forget, edit, role pause and memory pause all revoke an in-flight letter',async t=>{
  for(const op of ['cancel','forget','edit','role','memory','delete']){
    await t.test(op,async t=>{
      const {db,state,edit,care,start,toggle,noteId,replies,calls}=fixture(t)
      let done
      replies.push(async function*(){
        await new Promise(resolve=>{done=resolve})
        yield {type:'text-delta',text:'撤销后不得送达'}
        yield {type:'finish',reason:{kind:'stop'}}
      })
      start()
      care(0,'send')
      await tick(()=>!!done)
      assert.equal(state(),'writing')
      if(op==='role')toggle(false)
      if(op==='memory')edit({op:'policy',policy:'paused'})
      if(op==='forget')edit({op:'remove',noteId})
      if(op==='edit')edit({op:'edit',noteId,kind:'fact',text:'改变计划'})
      if(op==='cancel')care(undefined,'cancel')
      if(op==='delete')db.change('remove',{id},'')
      assert.ok(calls[0].signal.aborted)
      done()
      await wait(10)
      if(op!=='delete')assert.notEqual(state(),'unread')
      assert.equal(calls.length,1)
    })
  }
})

test('a durable in-progress claim recovers as failed after restart. Snoozed and read letters never regenerate',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'care-recovery-'))
  const {db,care,reopen,calls,state,setTime}=fixture(t,join(dir,'db.sqlite'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  care(0,'send')
  const job=db.nextLetter()
  assert.equal(db.replaceLetter(id,job.letter,{state:'writing'}),true)
  assert.equal(db.replaceLetter(id,job.letter,{state:'writing'}),false)
  reopen()
  await tick(()=>state()==='failed')
  assert.equal(calls.length,0)
  care(undefined,'retry')
  await tick(()=>state()==='unread')
  assert.equal(calls.length,1)
  care(undefined,'later')
  setTime(Date.now()+hour)
  reopen()
  await tick(()=>state()==='unread')
  care(undefined,'read')
  reopen()
  await wait(10)
  assert.equal(state(),'read')
  assert.equal(calls.length,1)
})

test('ignore superseded text deltas, accept only the completed block',async t=>{
  const {care,start,state,mind,replies}=fixture(t)
  replies.push(function*(){
    yield {type:'text-delta',index:0,text:'临时草稿'}
    yield {type:'block-end',index:0,block:{type:'text',text:'周末天气不错，想好去哪儿了吗？'}}
    yield {type:'finish',reason:{kind:'stop'}}
  })
  start()
  care(0,'send')
  await tick(()=>state()==='unread')
  assert.equal(mind().life.items[0].letter.text,'周末天气不错，想好去哪儿了吗？')
})
test('a canceled model that stalls cannot block the next authorized item',async t=>{
  const {care,start,edit,calls,other,replies,mind}=fixture(t)
  let release
  replies.push(async function*(){
    await new Promise(resolve=>{release=resolve})
    yield {type:'text-delta',index:0,text:'过期答案'}
    yield {type:'finish',reason:{kind:'stop'}}
  })
  start()
  care(0,'send')
  await tick(()=>!!release)
  edit({op:'care',days:0,noteId:other,letter:'send'})
  care(undefined,'cancel')
  await tick(()=>mind().summary.unreadLetters===1)
  release()
  await wait(15)
  assert.equal(calls.length,2)
  assert.doesNotMatch(JSON.stringify(mind()),/过期答案/)
})
