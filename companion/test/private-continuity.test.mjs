import {sessionHost} from './session-host.mjs'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { build } from 'esbuild'
const emit=await build({stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),
  contents:"export {Roster} from './roster.ts';export {registerIdentity} from './identity.ts'"},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false})
const {Roster,registerIdentity}=await import('data:text/javascript;base64,'+Buffer.from(emit.outputFiles[0].contents).toString('base64'))
const resolve=createRequire(process.env.DSH_TEST_RUNTIME ? join(process.env.DSH_TEST_RUNTIME,'package.json'):import.meta.url).resolve
const host=name=>import(pathToFileURL(resolve('@deepseek-ai/'+name)))
const {Context}=await host('cordis')
const {agentEvents,assembleContextFor}=await host('dsh-agent')
const {SystemPrompt,renderPrompt}=await host('dsh-system-prompt')
const {createUserMessage,createAssistantMessage}=await host('dsh-llm')
const id='new-river'
const entry={id,name:'小雨',group:'female'}
const session='local'
const qq={partner:id,channel:'qq',baseUrl:'ws://example.invalid',key:'key',enabled:true,allowDirect:true,groups:['840002'],
  targetId:'',version:1,senderId:'230001',accountId:'230002',shareDirect:true}
function client(store,c=qq){
  const who={channel:c.channel,senderId:c.senderId,connectionId:c.accountId}
  const owner={...who,partner:id,database:store.database,groups:c.groups,allowDirect:true,enabled:true}
  const event={...who,kind:'direct',authorVerified:true,admitted:true}
  const view=()=>store.privateHistory(c,owner,event)
  function complete(prompt,reply='好的',window=view()){
    store.rememberDelivery(id,owner,event,prompt,window && {reply,valid:window.valid})
  }
  return {owner,event,view,complete}
}
function fixture(t,path=':memory:'){
  const store=new Roster(path)
  if(!store.snapshot().created.length){
    store.change('save',{entry,creating:true},'')
    store.finishChat(id,session,'')
  }
  if (path===':memory:')t.after(()=>store.close())
  return store
}
const list=store=>store.privateWindows({id,op:'list'}).channels
test('two-way private continuation is opt-in, channel scoped and never present in group prompts or ordinary roster reads',t=>{
  const store=fixture(t)
  const {view,event,owner,complete}=client(store)
  assert.equal(store.nativeWindow(session),undefined)
  store.channels.save({...qq,shareDirect:false})
  assert.equal(view(),undefined)
  assert.deepEqual(list(store),[])
  store.channels.save(qq)
  for(const invalid of [{senderId:'other'},{kind:'group',groupId:qq.groups[0]},{authorVerified:false},{admitted:false}]){
    assert.equal(store.privateHistory(qq,owner,{...event,...invalid}),undefined)
  }
  assert.equal(store.privateHistory(qq,{...owner,database:'foreign'},event),undefined)
  assert.equal(store.privateHistory({...qq,version:0},owner,event),undefined)
  assert.equal(store.nativeWindow('other'),undefined)
  const hasCache=()=>Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='companion_private'").get())
  assert.equal(hasCache(),false)
  complete('明早去海边')
  assert.equal(hasCache(),true)
  const read=t.mock.method(DatabaseSync.prototype,'prepare')
  for(let n=0;n<40;n++)assert.match(store.nativeWindow(session).context(),/明早去海边/)
  assert.equal(read.mock.callCount(),0)
  read.mock.restore()
  store.nativeWindow(session).complete('等我一下','码头见')
  assert.deepEqual(view().history,[{prompt:'明早去海边',reply:'好的'},{prompt:'等我一下',reply:'码头见'}])
  assert.deepEqual(list(store)[0].turns.map(t=>t.source),['qq','dsh'])
  const other={...qq,channel:'wechat',accountId:'wxaccount'}
  store.channels.save(other)
  store.nativeWindow(session).complete('继续出发','去看鲸鱼')
  assert.deepEqual(client(store,other).view().history,[])
  assert.doesNotMatch(JSON.stringify([store.snapshot(),store.mind(id),store.accountContext(id,owner,{...event,kind:'group',groupId:qq.groups[0]},'海边')]),/明早去海边|码头见/)
})
test('replacing an archived session invalidates the old link and all queued private excerpts',t=>{
  const store=fixture(t)
  store.channels.save(qq)
  const {view,complete}=client(store)
  complete('公园见')
  const delivery=view(),previous=store.nativeWindow(session)
  assert.match(previous.context(),/公园见/)
  const replacement=store.reserveChat(id,'',[session])
  assert.notEqual(replacement.session,session)
  assert.equal(store.linkedSession(id),undefined)
  assert.equal(store.binding(session),undefined)
  assert.equal(delivery.valid(),false)
  assert.equal(previous.context(),'')
  assert.throws(()=>store.finishChat(id,session,''),/关联已更改/)
  store.finishChat(id,replacement.session,'')
  previous.complete('迟到的交流','不会跨过会话')
  assert.deepEqual(view().history,[])
  assert.equal(store.nativeWindow(session),undefined)
  assert.equal(store.nativeWindow(replacement.session).context(),'')
})
test('the private window survives restart, holds only safe excerpts, expires and rejects stale clear',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-private-window-'))
  const path=join(dir,'window.sqlite')
  t.after(()=>rm(dir,{recursive:true,force:true}))
  let store=fixture(t,path)
  store.channels.save(qq)
  const {complete}=client(store)
  for(let n=1;n<=6;n++)complete('第'+n+'个问题','小雨'.repeat(350))
  complete('不想记录这个')
  complete('今天是晴天','验证码很重要')
  const [old]=list(store)
  assert.deepEqual(old.turns.map(t=>t.prompt),[3,4,5,6].map(n=>'第'+n+'个问题'))
  assert.equal(old.turns[0].reply.length,600)
  store.close()
  store=fixture(t,path)
  t.after(()=>store.close())
  assert.deepEqual(old.turns,list(store)[0].turns)
  assert.throws(()=>store.privateWindows({op:'clear',channel:'qq',id,version:old.version}),/重新打开/)
  const inFlight=client(store).view()
  const last=Date.now()
  t.mock.method(Date,'now',()=>last+86_400_001)
  assert.deepEqual(client(store).view().history,[])
  assert.equal(store.nativeWindow(session).context(),'')
  assert.equal(inFlight.valid(),false)
  const fresh=client(store).view()
  assert.equal(fresh.valid(),true)
  store.nativeWindow(session).complete('并行消息','继续')
  assert.equal(fresh.valid(),true)
  client(store).complete('新的问候','你好',fresh)
  assert.deepEqual(client(store).view().history.map(t=>t.prompt),['并行消息','新的问候'])
})
test('clear, pause, grant revocation, rebind, role disablement and deletion invalidate staged calls',t=>{
  const store=fixture(t)
  const {view,complete}=client(store)
  store.channels.save(qq)
  complete('图书馆')
  const pending=view()
  const native=store.nativeWindow(session)
  const clear={op:'clear',id,channel:'qq',version:list(store)[0].version}
  assert.deepEqual(store.privateWindows(clear).channels[0].turns,[])
  assert.equal(pending.valid(),false)
  assert.equal(native.context(),'')
  native.complete('书包','钥匙')
  complete('旧请求','旧回复',pending)
  assert.deepEqual(view().history,[])
  assert.throws(()=>store.privateWindows(clear),/已变化/)
  complete('音乐会')
  for(const policy of ['paused','review'])store.change('mind',{id,op:'policy',policy,version:store.mindVersion(id)},'')
  assert.deepEqual(view().history,[])
  complete('散步')
  store.channels.save({...qq,shareDirect:false})
  assert.deepEqual(list(store),[])
  store.channels.save(qq)
  assert.deepEqual(view().history,[])
  complete('拍照')
  store.channels.save({...qq,senderId:'other'})
  assert.equal(view(),undefined)
  store.channels.save(qq)
  assert.deepEqual(view().history,[])
  complete('露营')
  store.change('save',{entry,version:1,identity:{enabled:false}},'')
  assert.equal(view(),undefined)
  assert.deepEqual(list(store)[0].turns,[])
  store.change('save',{entry,version:2,identity:{enabled:true}},'')
  complete('听雨')
  store.change('remove',{id},'')
  assert.throws(()=>list(store),/删除/)
  assert.equal(store.db.prepare('SELECT count(*) n FROM companion_private').get().n,0)
})
test('DSH claims accept only current owner turns and keep guests, tools, archived sessions and interrupted drafts local',async t=>{
  const store=fixture(t)
  store.channels.save(qq)
  const {complete,view}=client(store)
  complete('小桥流水')
  const ctx=new Context()
  const sessions=await sessionHost(ctx,host)
  const system=await ctx.plugin(SystemPrompt,{includeHarnessIdentity:false,personaPrefix:'host'})
  const workspace={id:'companions',sessionIds:[session]}
  const archivedSessionIds=[]
  ctx.provide('workspaceRegistry',{archivedSessionIds,get:()=>workspace})
  const dispose=registerIdentity(ctx,workspace,store)
  t.after(async()=>{dispose();await system.dispose();await sessions.dispose()})
  const log=await sessions.create(session)
  const agent={id:session,session:log}
  let turn=0
  const text=text=>({type:'text',text})
  async function ask(input,mode){
    const source=mode==='guest'?{kind:'user',principal:{kind:'share-viewer'}}:{kind:'user'}
    const message=createUserMessage({source,content:[text(input)]})
    log.append('turn/start',{turn:++turn})
    agentEvents(ctx,agent).emit('agent/inbox/claimed',{turn,message})
    const {session: omitted,...preview}=assembleContextFor(agent)
    const prompt=renderPrompt(await ctx.systemPrompt.assemble(preview))
    log.append('user/message',message,{surfaceOp:'append'})
    const answer=content=>log.append('assistant/message',{turn,step:1,
      message:createAssistantMessage({source:{provider:'test',model:'mock'},content}),stream:[]},{surfaceOp:'append'})
    if(mode==='tool')answer([{type:'tool-call',id:'a',name:'other',arguments:'{}'}])
    answer([text('带好伞')])
    log.append('turn/end',{turn,reason:mode==='cancel'?{kind:'aborted',reason:{kind:'user'}}:{kind:'completed'}})
    await setImmediate()
    return prompt
  }
  assert.doesNotMatch(await ask('访客','guest'),/小桥流水/)
  archivedSessionIds.push(session)
  assert.doesNotMatch(await ask('归档'),/小桥流水/)
  archivedSessionIds.length=0
  await ask('工具','tool')
  await ask('取消','cancel')
  await ask('这句不要记住')
  assert.equal(view().history.length,1)
  assert.match(await ask('要下雨了'),/小桥流水/)
  assert.deepEqual(view().history.at(-1),{prompt:'要下雨了',reply:'带好伞'})
})
