import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { sessionHost } from './session-host.mjs'

const url=process.env.DSH_TEST_RUNTIME ? pathToFileURL(join(process.env.DSH_TEST_RUNTIME,'package.json')).href : import.meta.url
const host=name=>import(pathToFileURL(createRequire(url).resolve('@deepseek-ai/'+name)))
const {Context}=await host('cordis')
const {createUserMessage,createAssistantMessage}=await host('dsh-llm')
const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export {deliverActivity} from './activity-delivery.ts'",
    "export {withoutNotices,recentTask} from './conversation-input.ts'",
    "export {registerTurnObserver} from './turn-observer.ts'",
    "export {recentConversation} from './recent-conversation.ts'",
  ].join('\n')},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(url)},
})
const load=fragment=>import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64')+'#'+fragment)
const {deliverActivity,withoutNotices,recentTask,registerTurnObserver,recentConversation}=await load('one')
const sid='main-activity'
const sample={id:'one',at:Date.now(),text:'下次散步，一起看看路边的野花吧。'}
const block=text=>({type:'text',text})

// Use the actual host session store, append dispatch, message creation and
// derived history. Model execution and external communication are absent.
async function fixture(t) {
  const ctx=new Context(),store=await sessionHost(ctx,host)
  const events=[],turns=[],calls=[],archivedSessionIds=[]
  ctx.provide('workspaceRegistry',{archivedSessionIds})
  ctx.provide('sessionController',{
    async events({address,throughSeq,maxMessages}){
      assert.equal(address.sessionId,sid)
      assert.equal(maxMessages,8)
      return {records:events.slice(0,throughSeq+1).slice(-96).map(event=>({event}))}
    },
    resolveAgent(){calls.push('resume')},create(){calls.push('create')},prompt(){calls.push('prompt')},
  })
  const log=await store.create(sid)
  const boundary={lastTurn:1,openTurnStartSeq:null}
  const agent={session:log,status:'idle',inbox:{nextTurn:[],nextStep:[]},followup(){calls.push('followup')}}
  const agents={get:()=>agent,turnBoundaryOf:()=>boundary}
  ctx.provide('agents',agents)
  const off=ctx.on('session/event',(record,event)=>{if(record===log)events.push(event)})
  t.after(async()=>{off();await store.dispose()})
  log.append('turn/start',{turn:1})
  log.append('user/message',createUserMessage({source:{kind:'user'},content:[block('早上好')]}),{surfaceOp:'append'})
  const answer=createAssistantMessage({source:{provider:'mock',model:'local'},content:[block('早呀')]})
  log.append('assistant/message',{turn:1,step:1,message:answer,stream:[]},{surfaceOp:'append'})
  log.append('turn/end',{turn:1,reason:{kind:'completed'}})
  const observe=registerTurnObserver(ctx,()=>true,turn=>turns.push(turn))
  t.after(observe)
  const stop=new AbortController()
  const send=(entry=sample,valid=()=>true)=>deliverActivity(ctx,sid,entry,valid,stop.signal)
  return {ctx,log,events,turns,calls,agent,agents,boundary,stop,send,archivedSessionIds}
}

test('one visible DSH notice survives concurrent delivery and reload without inventing a user, model turn or task',async t=>{
  const {ctx,log,events,turns,calls,agent,send,stop}=await fixture(t)
  const before=events.slice()
  assert.deepEqual(await Promise.all([send(),send()]),[true,true])
  const reload=await load('reload')
  assert.equal(await reload.deliverActivity(ctx,sid,sample,()=>true,stop.signal),true)
  assert.equal(await send({...sample,text:'同一编号不同正文'}),false)
  assert.deepEqual(events.slice(0,4),before)
  assert.equal(events.length,5)
  const event=events.at(-1)
  assert.equal(event.type,'user/message')
  assert.equal(event.surfaceOp,'append')
  assert.match(event.data.id,/^companions-activity-[\da-f]{64}$/u)
  assert.deepEqual(event.data.source,{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',
    summary:'同伴留言 · '+sample.text,activityAt:sample.at})
  assert.equal(event.data.content[0].text,'【同伴留言】\n'+sample.text)
  assert.equal(log.deriveMessages().at(-1).id,event.data.id)
  assert.equal(withoutNotices(log.deriveMessages()).length,2)
  const next=createUserMessage({source:{kind:'user'},content:[block('接着聊')]})
  assert.equal(recentTask([...log.deriveMessages(),next]),undefined)
  const recent=recentConversation({get:()=>({
    stat:async()=>({header:{id:sid},eventCount:events.length}),
    open:async()=>({id:sid,inheritedEventCount:0,read:async()=>({events}),close:async()=>{}}),
  })})
  assert.deepEqual((await recent(sid,stop.signal)).map(row=>row.prompt),['早上好'])
  assert.deepEqual(turns,[])
  assert.deepEqual(calls,[])
  assert.deepEqual(agent.inbox,{nextTurn:[],nextStep:[]})
})

test('a long watch name retains its update in the visible title and the complete text in the body',async t=>{
  const {events,send}=await fixture(t)
  const text='项目资料/'.repeat(34)+'笔记.md 有更新\n大小 860 字节，修改于 2026-12-16 10:10 UTC。'
  assert.equal(await send({...sample,kind:'update',text}),true)
  const {content,source}=events.at(-1).data
  assert.match(source.summary,/^持续关注 · .*大小 860 字节/u)
  assert.ok(source.summary.length<=120)
  assert.equal(content[0].text,'【持续关注】\n'+text)
})

test('unavailable, blank, busy, archived, cancelled or unsafe inputs stay outside the live session',async t=>{
  const {ctx,events,agent,send,stop,archivedSessionIds,calls,boundary}=await fixture(t)
  assert.equal(await deliverActivity(ctx,'cold',sample,()=>true,stop.signal),false)
  for(const extra of [{id:''},{text:''},{at:-1},{text:'ATTACHMENT: xxx'},{text:'密码不要告诉别人'},{text:'[CQ:at,qq=all]'}])
    assert.equal(await send({...sample,...extra}),false)
  assert.equal(await send(sample,()=>false),false)
  agent.status='running'
  assert.equal(await send(),false)
  agent.status='idle'
  agent.inbox.nextStep.push({})
  assert.equal(await send(),false)
  agent.inbox.nextStep.length=0
  boundary.openTurnStartSeq=0
  assert.equal(await send(),false)
  boundary.openTurnStartSeq=null
  boundary.lastTurn=0
  assert.equal(await send(),false)
  boundary.lastTurn=1
  archivedSessionIds.push(sid)
  assert.equal(await send(),false)
  archivedSessionIds.length=0
  stop.abort()
  assert.equal(await send(),false)
  assert.equal(events.length,4)
  assert.deepEqual(calls,[])
})

test('a change during the bounded log read prevents append and never opens a cold session',async t=>{
  for(const change of ['archive','revoke','turn','abort','replacement']){
    const {send,events,stop,agents,archivedSessionIds,agent}=await fixture(t)
    let current=true
    const pending=send(sample,()=>current)
    if (change==='archive') archivedSessionIds.push(sid)
    if (change==='revoke') current=false
    if (change==='turn') agent.status='running'
    if (change==='abort') stop.abort()
    if (change==='replacement') agents.get=()=>({...agent,session:{id:sid}})
    assert.equal(await pending,false)
    assert.equal(events.length,4)
  }
})

test('a live session without an attached Agent requires a current, empty DSH inbox projection',async t=>{
  const {ctx,events,agents,log,calls,stop}=await fixture(t)
  agents.get=()=>undefined
  const inbox={'next-step':[],'next-turn':[{}]}
  const state={asOfSeq:log.seq-1,values:{inbox}}
  const projected={workspaceRegistry:ctx.workspaceRegistry,sessionController:ctx.sessionController,
    get:key=>key==='sessionProjections'?{getProjections:()=>state}:ctx.get(key)}
  const send=()=>deliverActivity(projected,sid,sample,()=>true,stop.signal)
  assert.equal(await send(),false)
  inbox['next-turn'].length=0
  state.asOfSeq--
  assert.equal(await send(),false)
  state.asOfSeq++
  assert.equal(await send(),true)
  assert.equal(events.length,5)
  assert.deepEqual(calls,[])
})

test('a long session permits one small tail read and retries a failed checkpoint without appending twice',async()=>{
  const reads=[],writes=[]
  let checkpoints=0
  const log={id:sid,header:{},seq:2_000_000,inheritedEventCount:0,
    async readEvents(start,end) {
      reads.push([start,end])
      assert.ok(end-start<=96)
      return Array.from({length:end-start},(_,i)=>({type:'step/end',seq:start+i}))
    },
    append(type,data,meta){
      const event={type,data,...meta,seq:this.seq++}
      writes.push(event)
      return event
    }}
  const agent={session:log,status:'idle',inbox:{nextTurn:[],nextStep:[]}}
  const services={
    agents:{get:()=>agent,turnBoundaryOf:()=>({lastTurn:50_000,openTurnStartSeq:null})},
    sessions:{get:()=>log,async flush(){if(++checkpoints===1)throw Error('simulated')}}
  }
  const ctx={get:key=>services[key],workspaceRegistry:{archivedSessionIds:[]}}
  const send=()=>deliverActivity(ctx,sid,sample,()=>true,AbortSignal.timeout(2000))
  assert.equal(await send(),false)
  assert.deepEqual(await Promise.all([send(),send(),send()]),[true,true,true])
  assert.equal(await send(),true)
  assert.deepEqual(reads,[[1_999_904,2_000_000]])
  assert.equal(writes.length,1)
  assert.equal(checkpoints,2)
})
