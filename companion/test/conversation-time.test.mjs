import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export {taskContext,spokenHistory} from './conversation-input.ts'",
    "export * from './conversation-time.ts'",
    "export {registerIdentity} from './identity.ts'",
    "export {turnPersonas,deliveryPersonas,backgroundActive,backgroundContext,observeBackground,workRoutes} from './work-route.ts'",
    "export {channelPrompt,publicPersona} from './channel-reply.ts'",
    "export {taskReply} from './task-reply.ts'",
  ].join('\n')},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(import.meta.url)},
})
const {taskContext,spokenHistory,conversationTime,lastMainExchange,registerIdentity,turnPersonas,deliveryPersonas,channelPrompt,publicPersona,taskReply,messageTimes,backgroundActive,backgroundContext,observeBackground,workRoutes}=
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
  assert.doesNotMatch(JSON.stringify(shared),/跨日|距今|23:58/)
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
  assert.doesNotMatch(frozen,/角色当地时间|current_date|tool=reflect/)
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

test('result voice refreshes confirmed state, ignores revoked state, and never starts a user turn',async t=>{
  const sid='primary',partner='new-current'
  const binding={id:partner,text:'人物设定',chat:'我的人设',lore:[],replyInstructions:'直接说'}
  const workspace={id:'home',sessionIds:[sid]}
  const ctx={workspaceRegistry:{get:()=>workspace,archivedSessionIds:[]},
    systemPrompt:{section:()=>()=>{}},inject(){},on(){return ()=>{}}}
  let version=7,calls=0,paused=false,revoked=false
  const store={binding:()=>binding,mindVersion:()=>version,
    brainProfile:()=>paused?undefined:{version,emotion:true,mood:'轻松'},
    context:(_id,text,tone)=>[text,tone,paused?'':revoked?'修订后的记忆':'刚确认的记忆'].filter(Boolean).join(' ')}
  const brain={enabled:true,prepare:()=>assert.fail(),finish:()=>assert.fail(),
    async deliveryContext(id,instructions) {
      calls++
      assert.deepEqual([id,instructions],[partner,'直接说'])
      if (revoked) version++
      return {context:{relationship_note:'刚刚的关系',axes:{warmth:0.72}},guidance:'原版表达'}
    }}
  const dispose=registerIdentity(ctx,workspace,store,brain)
  t.after(dispose)
  const resolve=deliveryPersonas.get(ctx)
  const read=()=>resolve(sid,partner,'做海报',new AbortController().signal)
  const live=await read()
  for(const value of ['原版表达','轻松','刚刚的关系','刚确认的记忆','0.72']) assert.ok(live.includes(value))
  revoked=true
  const changed=await read()
  assert.match(changed,/修订后的记忆/)
  assert.doesNotMatch(changed,/刚刚的关系|刚确认的记忆|原版表达/)
  paused=true
  assert.doesNotMatch(await read(),/记忆|刚刚的关系|原版表达/)
  ctx.workspaceRegistry.archivedSessionIds.push(sid)
  assert.equal(await read(),'')
  await assert.rejects(resolve(sid,partner,'已取消',AbortSignal.abort()))
  assert.equal(calls,2)
})

test('live timestamps are aligned to model replies within this session, without reopening storage',async()=>{
  const reply=(seq,id,more={})=>({type:'assistant/message',seq,surfaceOp:'append',time:before+seq,
    data:{message:{id,source:{kind:'model'}}},...more})
  const user=(seq,id,principal)=>({type:'user/message',seq,surfaceOp:'append',time:before+seq,
    data:{id,source:{kind:'user',principal}}})
  const readEvents=async (start,end)=>{
    assert.deepEqual([start,end],[104,200])
    return [reply(103,'outside'),reply(104,'one'),reply(115,'two'),reply(127,'two'),
      reply(135,'notice',{surfaceOp:'replace'}),reply(144,'bad',{data:{interrupted:true}}),
      user(146,'owner',{kind:'owner'}),user(147,'guest',{kind:'guest'}),reply(155,'ok'),reply(200,'current')]
  }
  const stamps=await messageTimes({seq:200,readEvents})
  assert.equal(stamps.get('one'),before+104)
  assert.equal(stamps.get('owner'),before+146)
  assert.equal(stamps.has('guest'),false)
  assert.equal(stamps.get('ok'),before+155)
  assert.ok(!Number.isFinite(stamps.get('two')))
  for(const id of ['outside','notice','bad','current']) assert.equal(stamps.has(id),false)
  assert.equal((await messageTimes({seq:20})).size,0)
  await messageTimes({seq:600,inheritedEventCount:590,async readEvents(start,end){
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
  for(const [turn,prompt] of [[1,'在做什么呢'],[2,'昨晚你说的十点半呢'],[3,'早安'],[4,'helo'],[5,'不是刚刚才聊过吗'],[6,'现在几点了'],[7,'想画啥 画给我看呗'],[8,'就照你说的来'],[9,'那算了先不画了'],[10,'好看']]){
    const user=msg(prompt),event=handlers.get('session/event')
    event(session,{seq:seq++,type:'turn/start',data:{turn}})
    handlers.get('agent/inbox/claimed')({agent,turn,message:user})
    await handlers.get('system-prompt/assemble')(null,{agent,session,signal},async()=>({sections:[{name:'companions-identity',text:''}]}))
    event(session,{seq:seq++,type:'user/message',surfaceOp:'append',data:user})
    const messages=[msg(earlier.prompt),ans(earlier,'one'),msg(previous.prompt),ans(previous,'two'),user]
    const tools=[{name:'generate_image'},{name:'companions'},{name:'other_service'}]
    const options=markAgentLoopRequest({provider:'local',model:'mock',signal,sessionId:sid,messages,tools})
    for await(const _ of handlers.get('llm/stream').call(client,options,()=>assert.fail())) {}
    const req=requests.at(-1)
    assert.match(req.system,/Original Brain guidance/)
    assert.equal(requests.length,turn)
    assert.equal(req.tools,tools)
    assert.equal(req.messages.at(-1),user)
    assert.equal(req.system.split('tool=reflect').length-1,1)
    assert.doesNotMatch(JSON.stringify(req),/companions_reply|companions_use_dsh|companions_reflect/)
    assert.match(req.system,/09:03.*22:28.*10 小时 34 分钟，已跨日/)
    assert.doesNotMatch(req.system,/spoken_at/)
    assert.match(req.system,/"observed":\{"activities":\[\],"background_running":false\}/)
    assert.doesNotMatch(req.system,/独立私聊|想画一张漫画/)
    assert.equal(req.messages.at(-1).role,'user')
    assert.deepEqual(req.messages.filter(m=>m.role!=='system').map(m=>m.content[0].text),[
      '〔回复于 2026-12-15 22:27〕\n'+earlier.prompt,earlier.reply,
      '〔回复于 2026-12-15 22:28〕\n'+previous.prompt,previous.reply,prompt])
    assert.equal(messages[0].content[0].text,earlier.prompt)
    event(session,{seq:seq++,type:'turn/end',data:{turn,reason:{kind:'aborted'}}})
  }
  assert.equal(context.recent.at(0).at,evening-30000)
})

test('observed background state tracks the actual job and authorization within one channel',async()=>{
  const agent={},peer={}
  let allowed=true
  workRoutes.set(agent,{group:false,requestId:'companions-qq-'+'a'.repeat(64)})
  const first=observeBackground(agent,()=>allowed),second=observeBackground(agent,()=>true)
  assert.equal(backgroundActive(agent),true)
  second()
  assert.equal(backgroundActive(peer),false)
  workRoutes.set(agent,{group:false,requestId:'companions-wechat-'+'b'.repeat(64)})
  assert.equal(backgroundActive(agent),false)
  workRoutes.set(agent,{group:false,requestId:'companions-qq-'+'c'.repeat(64)})
  assert.equal(backgroundActive(agent),true)
  allowed=false
  assert.equal(backgroundActive(agent),false)
  first()
  allowed=true
  assert.equal(backgroundActive(agent),false)
})

const ownerMessage=(id,rpcId,principal)=>({id,role:'user',content:[{type:'text',text:'私人原话'}],
  source:{kind:'user',...(rpcId && {rpcId}),...(principal && {principal})}})

test('only a reflection bridges completed exchanges and previous task receipts across companion calls',()=>{
  const origin=ownerMessage('task'),prior=ownerMessage('prior'),current=ownerMessage('now')
  const summary='已备好 1 份图片'
  const notice={role:'user',source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',taskOrigin:origin.id,summary},
    content:[{type:'text',text:summary}]}
  const assistant=(...content)=>({role:'assistant',source:{kind:'model'},content})
  const answer=assistant({type:'text',text:'知道了'})
  const result={role:'tool',toolCallId:'one',content:[{type:'text',text:'已暂存。'}]}
  const data={quote:prior.content[0].text,intent:'listen'}
  const reflect={action:'call',tool:'reflect',arguments:data}
  for(const [name,args,allowed] of [
    ['companions_reflect',JSON.stringify(data),true],
    ['companions',JSON.stringify(reflect),true],
    ['companions',JSON.stringify({action:'call',tool:'background',arguments:{task:'reflect'}}),false],
    ['companions',JSON.stringify({action:'describe',tool:'reflect'}),false],
    ['companions','{"action":"call","tool":"reflect",',false],
    ['other',JSON.stringify(reflect),false],
  ]) {
    const call=assistant({type:'tool-call',name,id:'one',arguments:args})
    const messages=[origin,notice,answer,prior,call,result,answer,current]
    const history=spokenHistory(messages,current.content[0].text)
    assert.deepEqual(history.pairs,allowed?[{prompt:data.quote,reply:'知道了'}]:[],name+' '+args)
    assert.equal(history.full().includes(call),true)
    assert.equal(history.full().includes(result),true)
    assert.equal(!!taskContext(undefined,messages).text,allowed,name+' '+args)
  }
})

test('live tasks identify distinct previous owner inputs without copying their content or ids',()=>{
  const agent={},prior=ownerMessage('original','browser-id'),later=ownerMessage('second')
  const messages=[prior,{role:'assistant',content:[{type:'tool-call',name:'generate_image',arguments:'私人参数'}]},
    {role:'tool',content:[{type:'text',text:'私人结果'}]},later,
    {role:'user',source:{kind:'time-context',form:'snapshot'}},ownerMessage('current'),
    {role:'assistant',content:[]},{role:'tool',content:[]}]
  let valid=true
  const end=observeBackground(agent,()=>valid,{origin:prior.id,image:true})
  const done=observeBackground(agent,()=>true,{origin:later.id,image:false})
  assert.deepEqual(backgroundContext(agent,messages),[
      {来源:'当前消息往前第 2 条本人消息',事项:'画图'},{来源:'当前消息往前第 1 条本人消息'},
  ])
  assert.equal(backgroundContext({},messages),undefined)
  done()
  assert.deepEqual(backgroundContext(agent,messages),[{来源:'当前消息往前第 2 条本人消息',事项:'画图'}])
  valid=false
  assert.equal(backgroundContext(agent,messages),undefined)
  end()
  const fresh=observeBackground(agent,()=>true)
  end()
  assert.ok(backgroundActive(agent))
  assert.doesNotMatch(taskContext(agent,messages).text,/画图|往前|私人|original|generate_image/)
  fresh()
  assert.equal(backgroundContext(agent,messages),undefined)
})

for (const channel of ['qq','wechat']) test('active receipts stay on the original native '+channel+' owner route',()=>{
  const agent={},request=key=>'companions-'+channel+'-'+key.repeat(64)
  const original=ownerMessage('origin',request('a')),now=ownerMessage('now',request('b'),{kind:'owner'})
  const route={group:false,partner:'cat',requestId:request('b')}
  workRoutes.set(agent,{...route,requestId:request('a')})
  const end=observeBackground(agent,()=>true,{origin:original.id,image:true})
  workRoutes.set(agent,route)
  const fact=taskContext(agent,[original,now]).text
  assert.match(fact,/后台已接手.*画图/)
  assert.doesNotMatch(fact,/cat|origin|companions-|私人|qq|wechat/)
  for (const history of [[],[original,original],[ownerMessage('origin',request('c'))],[original,ownerMessage('other')],
      [original,...Array(96).fill({role:'assistant',content:[]})]]) {
    assert.doesNotMatch(taskContext(agent,[...history,now]).text,/画图|往前|私人/)
  }
  for (const latest of [ownerMessage('local'),ownerMessage('other',request('c')),ownerMessage('guest',request('b'),{kind:'guest'})])
    assert.equal(backgroundContext(agent,[original,latest]),undefined)
  for (const change of [{partner:'other'},{group:true},{signal:AbortSignal.abort()},
      {requestId:'companions-'+(channel==='qq'?'wechat':'qq')+'-'+'c'.repeat(64)}]) {
    workRoutes.set(agent,{...route,...change})
    assert.equal(backgroundActive(agent),false)
    assert.equal(backgroundContext(agent,[original,ownerMessage('now',change.requestId??request('b'))]),undefined)
  }
  workRoutes.delete(agent)
  assert.equal(backgroundContext(agent,[original,ownerMessage('local')]),undefined)
  end()
})

test('QQ background observation is scoped to the verified speaker, bot, group, agent and companion',()=>{
  const agent={}
  const route={group:true,verifiedGroupOwner:true,groupOwner:'["g","bot","a"]',partner:'cat',requestId:'companions-qq-1'}
  workRoutes.set(agent,route)
  const end=observeBackground(agent,()=>true,{origin:'group-owner',image:true})
  assert.ok(backgroundActive(agent))
  assert.equal(backgroundContext(agent,[ownerMessage('group-owner'),ownerMessage('now')]),undefined)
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

test('a returned receipt and an outstanding request are attributed separately in one context',()=>{
  const agent={},older=ownerMessage('first'),newer=ownerMessage('second'),current=ownerMessage('now')
  const summary='已备好 1 份文档'
  const notice={role:'user',source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',taskOrigin:older.id,summary},
    content:[{type:'text',text:summary}]}
  const answer={role:'assistant',source:{kind:'model'},content:[{type:'text',text:'答复正文'}]}
  const messages=[older,answer,newer,answer,notice,answer,current]
  const close=observeBackground(agent,()=>true,{origin:newer.id,image:true})
  const view=taskContext(agent,messages)
  assert.equal(view.pending,true)
  assert.match(view.text,/待回报.*第 1 条本人消息.*画图.*已回报.*第 2 条本人消息.*文档已完成/)
  assert.doesNotMatch(view.text,/私人原话|答复正文|first|second|图片已完成/)
  close()
  const after=taskContext(agent,messages)
  assert.equal(after.pending,false)
  assert.doesNotMatch(after.text,/待回报|画图/)
  assert.match(after.text,/文档已完成/)
})

test('unrecognized transport markers cannot borrow a local job or another channel history',()=>{
  const agent={}
  const end=observeBackground(agent,()=>true,{origin:'first',image:true})
  for (const rpcId of ['companions-qq-short','companions-qq-group-'+'a'.repeat(64),'companions-other-'+'a'.repeat(64)]) {
    const other=ownerMessage('other',rpcId)
    const messages=[ownerMessage('first'),other,ownerMessage('latest')]
    assert.doesNotMatch(taskContext(agent,messages).text,/画图|往前/)
    workRoutes.set(agent,{group:false,requestId:rpcId})
    assert.equal(backgroundActive(agent),false)
    workRoutes.delete(agent)
  }
  end()
})
