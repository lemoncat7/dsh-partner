import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export * from './conversation-time.ts'",
    "export {registerIdentity} from './identity.ts'",
    "export {turnPersonas,backgroundActive,observeBackground,workRoutes} from './work-route.ts'",
    "export {channelPrompt,publicPersona} from './channel-reply.ts'",
    "export {taskReply} from './task-reply.ts'",
  ].join('\n')},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(import.meta.url)},
})
const {conversationTime,lastMainExchange,registerIdentity,turnPersonas,channelPrompt,publicPersona,taskReply,replyTimes,backgroundActive,observeBackground,workRoutes}=
  await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const midnight=Date.parse('2026-12-14T16:02:00Z'),before=midnight-4*60_000
const recent={prompt:'明天去看展',reply:'好呀。',at:before,source:'main'}

test('local midnight and elapsed time use different clocks, including DST transitions',()=>{
  const {date,text}=conversationTime(undefined,'main',before,midnight)
  assert.equal(date,'2026-12-15')
  assert.match(text,/Asia\/Shanghai.*2026-12-15 星期二 00:02.*2026-12-14 23:58.*4 分钟，已跨日/)
  assert.equal(conversationTime('invalid/zone','main',before,midnight).text,text)
  const la=conversationTime('America/Los_Angeles','main',before,midnight)
  assert.equal(la.date,'2026-12-14')
  assert.match(la.text,/星期一 08:02/)
  assert.doesNotMatch(la.text,/跨日/)
  for (const [at,expected] of [['2026-03-08T07:01:00Z',/03:01.*01:59.*2 分钟/],['2026-11-01T06:01:00Z',/01:01.*01:59.*2 分钟/]]) {
    const now=Date.parse(at)
    assert.match(conversationTime('America/New_York','room',now-120_000,now).text,expected)
  }
})

test('only complete visible main exchanges count, regardless of order or later posts in a group',()=>{
  const mixed=[{...recent,source:'group'},{...recent,source:'direct'},null,{...recent,reply:''},
    ...[NaN,-1,0,'12',midnight+1].map(at=>({...recent,at}))]
  for (const context of [undefined,{}, {recent:mixed}]) assert.equal(lastMainExchange(context,midnight),undefined)
  assert.equal(lastMainExchange({recent:[recent,...mixed,{...recent,at:before-1}]},midnight),before)
  for (const at of [undefined,0,NaN,midnight+1]) {
    const {text}=conversationTime(undefined,'direct',at,midnight)
    assert.doesNotMatch(text,/距今|跨日/)
    assert.match(text,/不要例行报时、催促或猜测/)
  }
})

test('direct chat uses its verified window, a public group gets no location or private interval',t=>{
  t.mock.method(Date,'now',()=>midnight)
  const summaries=[{date:'2026-12-13',text:'讨论了展览的计划。'}]
  const input={entry:{id:'new-clock',name:'白露',group:'female'},identity:{},notes:[],prompt:'今天几号？',
    history:[],journal:{summaries,recent:[{...recent,source:'direct'}]},zone:'Asia/Shanghai'}
  const direct=channelPrompt({...input,audience:'direct'},'local','mock')
  assert.match(direct.system,/00:02.*私聊.*23:58.*4 分钟，已跨日/)
  assert.match(direct.system,/每日摘要按 UTC\+8 归档/)
  const shared=channelPrompt({...input,audience:'direct',history:[recent],journal:{summaries}},'local','mock')
  assert.doesNotMatch(shared.system,/跨日|距今|23:58/)
  const group={...input,audience:'group',zone:'America/Los_Angeles'}
  for (const tools of [true,false]) {
    const request=channelPrompt(group,'local','mock',tools)
    assert.match(request.system,/星期一 08:02/)
    assert.doesNotMatch(JSON.stringify(request),/Los_Angeles|UTC\+8|跨日|距今|23:58|看展|展览/)
  }
  assert.doesNotMatch(publicPersona(group),/角色当地时间|跨日|23:58|看展/)
})

test('an admitted owner turn sees the correct local date, a delayed result refreshes it after midnight',async t=>{
  let now=before
  t.mock.method(Date,'now',()=>now)
  const sid='main',session={id:sid,firstLiveSeq:0},agent={session}
  const workspace={id:'companions',sessionIds:[sid]}
  const handlers=new Map(),prepared=[],requests=[],interactions=[]
  const ctx={workspaceRegistry:{get:()=>workspace,archivedSessionIds:[]},
    systemPrompt:{section:()=>()=>{}},inject(){},on(name,fn){handlers.set(name,fn);return ()=>handlers.delete(name)}}
  const binding={id:'new-clock',name:'白露',text:'角色资料',chat:'说话习惯',lore:[],zone:'Asia/Shanghai'}
  const store={binding:()=>binding,nativeWindow(){},interacting:(id,state)=>interactions.push([id,state]),
    mindVersion:()=>2,brainProfile:()=>({version:2,zone:binding.zone,policy:'automatic',emotion:true,fixed:[],notes:[]})}
  const context={current_date:'2026-12-12',recent:[{...recent,at:before-60_000},
    {...recent,source:'direct',prompt:'独立私聊未授权'},{...recent,source:'group',reply:''}],
    summaries:[{date:'2026-12-13',text:'讨论了展览的计划。'}]}
  const engine={enabled:true,async prepare(id,request){prepared.push(request);return {id,context}},async finish(){}}
  const dispose=registerIdentity(ctx,workspace,store,engine)
  t.after(dispose)
  const signal=new AbortController().signal, turn=1
  const user={role:'user',source:{kind:'user'},content:[{type:'text',text:'你好'}]}
  const section={name:'companions-identity',text:''}
  const event=handlers.get('session/event')
  event(session,{seq:1,type:'turn/start',data:{turn}})
  handlers.get('agent/inbox/claimed')({agent,turn,message:user})
  await handlers.get('system-prompt/assemble')(null,{agent,session,signal},async()=>({sections:[section]}))
  assert.equal(section.text,'')
  assert.equal(prepared[0].persona,binding.chat)
  event(session,{seq:2,type:'user/message',surfaceOp:'append',data:user})
  const selection={provider:'local',model:'mock'}
  const llm={async *stream(request) {
    requests.push(request)
    yield {type:'block-end',index:0,block:{type:'text',text:'嗨。'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}
  const options=markAgentLoopRequest({...selection,signal,sessionId:sid,messages:[user]})
  for await (const _ of handlers.get('llm/stream').call(llm,options,()=>assert.fail())) {}
  assert.match(requests[0].system,/"current_date":"2026-12-14".*\n[\s\S]*星期一 23:58.*23:57.*1 分钟/)
  assert.match(requests[0].system,/每日摘要按 UTC\+8 归档/)
  assert.doesNotMatch(requests[0].system,/独立私聊未授权/)
  const frozen=turnPersonas.get(ctx)(sid,signal)
  assert.doesNotMatch(frozen,/角色当地时间|current_date/)
  assert.equal(context.current_date,'2026-12-12')
  event(session,{seq:3,type:'turn/end',data:{turn,reason:{kind:'aborted'}}})
  assert.deepEqual(interactions,[[sid,true],[sid,false]])
  now=midnight
  const voice={llm,selection,persona:()=>frozen,prompt:'画一张海报',image:true,allowed:()=>true,
    requestedAt:before,zone:binding.zone,target:'wechat'}
  await taskReply(voice,signal,{ok:true,text:'',files:['generated/test.webp']})
  assert.match(requests[1].system,/星期二 00:02.*本轮请求.*23:58.*4 分钟，已跨日/)
  assert.doesNotMatch(requests[1].system,/current_date|test\.webp/)
})

test('live timestamps are aligned to model replies within this session, without reopening storage',async()=>{
  const reply=(seq,id,more={})=>({type:'assistant/message',seq,surfaceOp:'append',time:before+seq,
    data:{message:{id,source:{kind:'model'}}},...more})
  const readEvents=async (start,end)=>{
    assert.deepEqual([start,end],[104,200])
    return [reply(103,'outside'),reply(104,'one'),reply(115,'two'),reply(127,'two'),
      reply(135,'notice',{surfaceOp:'replace'}),reply(144,'bad',{data:{interrupted:true}}),
      reply(155,'ok'),reply(200,'current')]
  }
  const stamps=await replyTimes({seq:200,readEvents})
  assert.equal(stamps.get('one'),before+104)
  assert.equal(stamps.get('ok'),before+155)
  assert.ok(!Number.isFinite(stamps.get('two')))
  for(const id of ['outside','notice','bad','current']) assert.equal(stamps.has(id),false)
  assert.equal((await replyTimes({seq:20})).size,0)
  await replyTimes({seq:600,inheritedEventCount:590,async readEvents(start,end){
    assert.deepEqual([start,end],[590,600])
    return []
  }})
})

test('Anima retains dated exchanges when the same words return next morning, without topic or gap rules',async t=>{
  const evening=Date.parse('2026-12-15T22:28:15+08:00')
  const morning=Date.parse('2026-12-16T09:03:02+08:00')
  t.mock.method(Date,'now',()=>morning)
  const previous={source:'main',at:evening,prompt:'现在几点了',reply:'十点半了。'}
  const earlier={...previous,at:evening-30000,prompt:'在做什么呢',reply:'想画一张漫画。'}
  const source={kind:'user'},msg=text=>({role:'user',source,content:[{type:'text',text}]})
  const ans=(item,id)=>({id,role:'assistant',source:{kind:'model',provider:'local',model:'mock'},content:[{type:'text',text:item.reply}]})
  const sid='test',session={id:sid,firstLiveSeq:0,seq:20,async readEvents() {
    return [{seq:13,type:'assistant/message',surfaceOp:'append',time:evening,data:{message:ans(previous,'two')}}]
  }}
  const agent={session},signal=new AbortController().signal,workspace={id:'space',sessionIds:[sid]}
  const handlers=new Map(),requests=[]
  const ctx={workspaceRegistry:{get:()=>workspace,archivedSessionIds:[]},
    systemPrompt:{section:()=>()=>{}},inject(){},on(name,fn){handlers.set(name,fn);return ()=>handlers.delete(name)}}
  const binding={id:'new-clock',name:'阿星',text:'角色资料',chat:'喜欢漫画',lore:[],zone:'Asia/Shanghai'}
  const store={binding:()=>binding,nativeWindow(){},mindVersion:()=>2,
    brainProfile:()=>({version:2,zone:binding.zone,policy:'automatic',emotion:true,fixed:[],notes:[],activities:[]})}
  const context={recent:[earlier,previous,{...earlier,source:'direct',prompt:'独立私聊'}]}
  const engine={enabled:true,async prepare(id){return {id,context,guidance:'Original Brain guidance'}},async finish(){}}
  t.after(registerIdentity(ctx,workspace,store,engine))
  const client={async *stream(request) {
    requests.push(request)
    yield {type:'block-end',index:0,block:{type:'text',text:'想和你玩。'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}
  let seq=20
  for(const [turn,prompt] of [[1,'在做什么呢'],[2,'昨晚你说的十点半呢'],[3,'早安']]){
    const user=msg(prompt),event=handlers.get('session/event')
    event(session,{seq:seq++,type:'turn/start',data:{turn}})
    handlers.get('agent/inbox/claimed')({agent,turn,message:user})
    await handlers.get('system-prompt/assemble')(null,{agent,session,signal},async()=>({sections:[{name:'companions-identity',text:''}]}))
    event(session,{seq:seq++,type:'user/message',surfaceOp:'append',data:user})
    const messages=[msg(earlier.prompt),ans(earlier,'one'),msg(previous.prompt),ans(previous,'two'),user]
    const options=markAgentLoopRequest({provider:'local',model:'mock',signal,sessionId:sid,messages})
    for await(const _ of handlers.get('llm/stream').call(client,options,()=>assert.fail())) {}
    const req=requests.at(-1)
    assert.match(req.system,/Original Brain guidance/)
    assert.match(req.system,/09:03.*22:28.*10 小时 34 分钟，已跨日/)
    assert.match(req.system,/"spoken_at":\["2026-12-15 22:27","2026-12-15 22:28"\]/)
    assert.match(req.system,/"observed":\{"activities":\[\],"background_running":false\}/)
    assert.doesNotMatch(req.system,/独立私聊|想画一张漫画/)
    assert.deepEqual(req.messages.map(m=>m.content[0].text),messages.map(m=>m.content[0].text))
    event(session,{seq:seq++,type:'turn/end',data:{turn,reason:{kind:'aborted'}}})
  }
  assert.equal(context.recent.at(0).at,evening-30000)
})

test('observed background state tracks the actual job and authorization within one channel',async()=>{
  const agent={},peer={}
  let allowed=true
  workRoutes.set(agent,{group:false,requestId:'companions-qq-first'})
  const first=observeBackground(agent,()=>allowed),second=observeBackground(agent,()=>true)
  assert.equal(backgroundActive(agent),true)
  second()
  assert.equal(backgroundActive(peer),false)
  workRoutes.set(agent,{group:false,requestId:'companions-wechat-second'})
  assert.equal(backgroundActive(agent),false)
  workRoutes.set(agent,{group:false,requestId:'companions-qq-third'})
  assert.equal(backgroundActive(agent),true)
  allowed=false
  assert.equal(backgroundActive(agent),false)
  first()
  allowed=true
  assert.equal(backgroundActive(agent),false)
})

test('QQ background observation is scoped to the verified speaker, bot, group, agent and companion',()=>{
  const agent={}
  const route={group:true,verifiedGroupOwner:true,groupOwner:'["g","bot","a"]',partner:'cat',requestId:'companions-qq-1'}
  workRoutes.set(agent,route)
  const end=observeBackground(agent,()=>true)
  assert.ok(backgroundActive(agent))
  for(const scope of [{group:false},{verifiedGroupOwner:false},{partner:'dog'},{groupOwner:'["g","bot","b"]'},
      {groupOwner:'["g","other","a"]'},{groupOwner:'["h","bot","a"]'}]) {
    workRoutes.set(agent,{...route,...scope})
    assert.equal(backgroundActive(agent),false)
  }
  workRoutes.set(agent,{...route,requestId:'companions-qq-2'})
  assert.ok(backgroundActive(agent))
  assert.equal(backgroundActive({}),false)
  end()
  assert.equal(backgroundActive(agent),false)
})

test('QQ group uses local seconds, the last public reply and the real message time even after a queue delay',t=>{
  t.mock.method(Date,'now',()=>midnight+65_000)
  const at=midnight-115_000
  const group={entry:{id:'new-test',name:'星弦'},identity:{},audience:'group',zone:'Asia/Shanghai',notes:[],
    history:[],prompt:'我也要参加',group:{at,trigger:'ambient'},
    attention:{addressed:false,reason:'测试',peer:'群友2',context:['当前发言者：群友2','伙伴回复群友1：好的','群友2：怎么报名'],
      timeline:[{kind:'self',at:at-21_000},{kind:'member',at:at-3000}]}}
  const prepared=channelPrompt(group,'local','mock')
  assert.match(prepared.system,/发言时距你上次在本群回复约 21 秒/)
  assert.doesNotMatch(prepared.system,/没有可核实|Asia\/Shanghai/)
  assert.deepEqual(prepared.messages[0].content[0].text.split('\n'),[
    '【群聊历史】','#1 2026-12-14 23:59:44 伙伴回复群友1：好的','#2 2026-12-15 00:00:02 群友2：怎么报名',
    '','【当前群内发言】','2026-12-15 00:00:05 群友2：我也要参加'])
  group.attention.timeline[0].at=at+2000
  assert.doesNotMatch(channelPrompt(group,'local','mock').system,/距你上次/)
  group.attention.timeline.pop()
  assert.doesNotMatch(JSON.stringify(channelPrompt(group,'local','mock').messages),/23:59/)
})
