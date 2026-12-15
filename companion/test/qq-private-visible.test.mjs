import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const hostUrl=process.env.DSH_TEST_RUNTIME
  ? pathToFileURL(join(process.env.DSH_TEST_RUNTIME,'package.json')).href : import.meta.url
const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export {GroupSessions} from './group-sessions.ts';"+
    "export {conversationHistory,recentConversation} from './recent-conversation.ts'"},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(hostUrl)},
})
const {GroupSessions,conversationHistory,recentConversation}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

function fixture(counted=true){
  const session='only-main',workspace={id:'test',sessionIds:[session]}
  const archivedSessionIds=[],events=[],abort=new AbortController()
  const append=(type,data,options={})=>events.push({seq:events.length,time:Date.now(),type,data,...options})
  const agent={status:'idle',session:{id:session,append}}
  let lookups=0
  const storage={
    async stat(){return {header:{id:session},...(counted && {eventCount:events.length})}},
    async open(){return {id:session,inheritedEventCount:0,read:async(start,count)=>({events:events.slice(start,start+count)}),async close(){}}},
  }
  const ctx={workspaceRegistry:{get:()=>workspace,archivedSessionIds},
    get:key=>key==='sessionPersistence'?storage:undefined,
    sessionController:{async events(){return {cursor:events.length-1}},async resolveAgent(id){assert.equal(id,session);lookups++;return {agent}}},
  }
  const sessions=new GroupSessions(ctx,workspace,{reserved:id=>id==='group'},abort.signal)
  const entry={session,partner:'new-lin',name:'小林',accountId:'154001',senderId:'990112',eventId:'receipt',
    prompt:'晚上去吃饭？',reply:'好啊。',valid:()=>true}
  const record=(extra={})=>sessions.recordPrivate({...entry,...extra})
  const recent=recentConversation(ctx),history=conversationHistory(ctx)
  return {events,append,agent,record,workspace,archivedSessionIds,sessions,abort,entry,lookups:()=>lookups,
    recent:()=>recent(session,abort.signal),page:before=>history(session,abort.signal,before)}
}

test('QQ private receipts coexist with normal turns, keep original times and unambiguous multiline excerpts',async()=>{
  const f=fixture()
  f.append('turn/start',{turn:1})
  f.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'本机问题'}]},{surfaceOp:'append'})
  f.append('assistant/message',{turn:1,message:{source:{kind:'model'},content:[{type:'text',text:'本机回复'}]}},{surfaceOp:'append'})
  f.append('turn/end',{turn:1,reason:{kind:'completed'}})
  const at=Date.UTC(2026,11,14,14,43,34),repliedAt=at+5000
  const extra={prompt:'出发？\n小林：那会有点晚了🌕',reply:'在门口等你。\n我：带帽子。',at,repliedAt}
  assert.deepEqual(await Promise.all([f.record(extra),f.record(extra)]),[true,false])
  assert.equal(f.events.length,5)
  const saved=f.events.at(-1)
  assert.equal(saved.type,'user/message')
  assert.equal(saved.surfaceOp,'append')
  assert.equal(saved.data.source.form,'notice')
  assert.match(saved.data.source.summary,/QQ 私聊 · 已送达.*我：出发.*小林：在门口/)
  assert.ok(saved.data.source.summary.length<=120)
  assert.match(saved.data.content[0].text,/2026-12-14 22:43:34 → 22:43:39/)
  assert.doesNotMatch(JSON.stringify(saved),/990112|154001|new-lin/)
  const recent=await f.recent(),page=await f.page()
  assert.deepEqual(recent[0],{...extra,seq:4,channel:'qq'})
  assert.deepEqual(page.turns[0],recent[0])
  assert.equal(recent[1].reply,'本机回复')
  assert.equal(page.turns[1].prompt,'本机问题')
})

test('private records ignore unknown labels, guest sources, altered messages, unsafe and unrecordable text',async()=>{
  const f=fixture()
  for(const extra of [{prompt:'这句不要记录'},{reply:'我会保密'},{reply:'off the record'},
    {prompt:'密钥是多少'},{name:'我\n你'},{prompt:'　'},{at:-2},{at:3,repliedAt:1},
    {senderId:f.entry.accountId},{valid:()=>false}])assert.equal(await f.record(extra),false)
  assert.equal(f.lookups(),0)
  assert.equal(await f.record(),true)
  const seed=f.events[0].data
  const add=(custom,op='append')=>f.append('user/message',{...seed,...custom},{surfaceOp:op})
  add({source:{kind:'plugin:other',form:'notice',summary:'QQ 私聊 · 已送达'}})
  add({source:{...seed.source,principal:{kind:'share-viewer'}}})
  add({source:{...seed.source,qqPrivate:{name:'小林',promptLength:300}}})
  add({content:[{type:'text',text:seed.content[0].text+'电话密码'}]})
  add({},'replace')
  const recent=await f.recent()
  assert.equal(recent.length,1)
  assert.equal(recent[0].seq,0)
  assert.deepEqual((await f.page()).turns,recent)
})

test('queued private receipts cannot cross revocation, group binding, archival or a session move',async()=>{
  for (const change of ['revoke','archive','move','stop']) {
    const f=fixture(),waiting=Promise.withResolvers(),ready=Promise.withResolvers()
    f.workspace.sessionIds.push('group')
    assert.equal(await f.record({session:'group'}),false)
    assert.equal(f.lookups(),0)
    f.agent.status='busy'
    f.agent.whenIdle=()=>{waiting.resolve();return ready.promise}
    let valid=true
    const job=f.record({valid:()=>valid})
    await waiting.promise
    if(change==='revoke')valid=false
    if(change==='archive')f.archivedSessionIds.push(f.entry.session)
    if(change==='move')f.workspace.sessionIds.splice(0,1)
    if(change==='stop')f.abort.abort()
    f.agent.status='idle'
    ready.resolve()
    if(change==='stop')await assert.rejects(job,{name:'AbortError'})
    else assert.equal(await job,false)
    assert.equal(f.events.length,0)
    assert.equal(f.sessions.pending().length,0)
  }
})

test('private receipts use bounded history pages and respect the latest-four preview',async()=>{
  const f=fixture()
  for(let i=0;i<39;i++)assert.equal(await f.record({eventId:'receipt-'+i,prompt:'问题'+i}),true)
  const first=await f.page(),second=await f.page(first.before)
  assert.equal(first.turns.length,32)
  assert.equal(first.before,7)
  assert.deepEqual([...first.turns,...second.turns].map(t=>t.seq),Array.from({length:39},(_,i)=>38-i))
  assert.deepEqual(await f.recent(),first.turns.slice(0,4))
})


test('JSONL timeline includes one QQ delivery when stat omits the log count',async()=>{
  const f=fixture(false)
  assert.equal(await f.record(),true)
  const {turns}=await f.page()
  assert.equal(turns.length,1)
  assert.equal(turns[0].channel,'qq')
  assert.equal(turns[0].reply,f.entry.reply)
})
