import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { WebSocketServer } from 'ws'
import { qqSessionHost } from './qq-session-host.mjs'

const hostUrl=process.env.DSH_TEST_RUNTIME
  ? pathToFileURL(join(process.env.DSH_TEST_RUNTIME,'package.json')).href : import.meta.url
const host=name=>import(pathToFileURL(createRequire(hostUrl).resolve('@deepseek-ai/'+name)))
const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export {Roster} from './roster.ts';export {Channels} from './channels.ts';"+
    "export {GroupSessions} from './group-sessions.ts';export {registerRooms} from './room-runtime.ts'"},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(hostUrl)},
})
const {Roster,Channels,GroupSessions,registerRooms}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const {createUserMessage}=await host('dsh-llm')

const owner='223301',group='365001',other='365002'
const bots=['154001','154002'],partners=['new-first','new-second']
test('real 0.3 AgentLoop makes a recovered QQ group visible without a model step',
  {skip:!process.env.DSH_TEST_RUNTIME && 'Set DSH_TEST_RUNTIME to the 0.3 host',timeout:15000},async t=>{
  const {Context}=await host('cordis')
  const {LlmAdapter}=await host('dsh-llm')
  const ctx=new Context(),cleanup=[],lifetime=new AbortController()
  const workspace={id:'companions',sessionIds:[]}
  const registry={get:id=>id===workspace.id?workspace:undefined,archivedSessionIds:[]}
  ctx.provide('workspaceRegistry',registry)
  ctx.provide('workingDirectory',{host:()=>undefined,get:()=>'/tmp',ensure:async()=>'/tmp',set:async()=>{}})
  const roster=new Roster(':memory:')
  const groups=new GroupSessions(ctx,workspace,roster.rooms,lifetime.signal)
  t.after(async()=>{
    lifetime.abort()
    await Promise.allSettled(groups.pending())
    for(const release of cleanup.reverse())await release()
    roster.close()
  })
  let renames=0,modelCalls=0
  ctx.provide('sessionController',{
    async create({sessionId}){
      const live=await ctx.agents.create({sessionId,agentOptions:{provider:'mock',model:'group'},meta:{cwd:'/tmp'}})
      cleanup.push(()=>live.dispose())
      workspace.sessionIds.push(sessionId)
      return {sessionId}
    },
    async rename(){if(++renames===1)throw Error('模拟临时故障')},
    async resolveAgent(id){return {agent:ctx.agents.get(id)}},
  })
  for(const name of ['dsh-llm','dsh-session-data-persisted','dsh-session-store','dsh-session-projection',
    'dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop','dsh-user-approval','dsh-tool-registry-native']){
    const plugin=await host(name)
    const loaded=await ctx.plugin(plugin.default??plugin,{})
    cleanup.push(()=>loaded.dispose())
  }
  class Local extends LlmAdapter {
    async resolveModel(provider,model){return {id:model,name:model,provider}}
    async *stream(){modelCalls++;throw Error('unexpected model')}
  }
  cleanup.push(ctx.llm.registerAdapter(['mock'],new Local()))
  const origin={partner:partners[0],accountId:bots[0],senderId:owner,groupId:group,eventId:'event',name:'晴岚',prompt:'仅在群里出现'}
  roster.change('save',{creating:true,entry:{id:origin.partner,name:origin.name,group:'male'},identity:{}},'')
  const config={channel:'qq',partner:origin.partner,accountId:origin.accountId,senderId:owner,groups:[group],enabled:true}
  roster.channels.save(config)
  const links=roster.rooms.groups
  const previous=links.reserve(origin)
  links.finish(previous)
  workspace.sessionIds.push(previous.session)
  registry.archivedSessionIds.push(previous.session)
  const reopen=()=>groups.reopenGroup(origin,groups.archivedGroup(group),()=>{})
  await assert.rejects(reopen(),/模拟临时故障/)
  const replacement=workspace.sessionIds[1]
  assert.ok(replacement && replacement!==previous.session)
  assert.equal(groups.archivedGroup(group),replacement)
  const results=await Promise.all([reopen(),reopen(),reopen()])
  assert.deepEqual(results,[true,false,false])
  assert.equal(await groups.reopenGroup(origin,previous.session,()=>{}),false)
  assert.deepEqual(workspace.sessionIds,[previous.session,replacement])
  assert.deepEqual(registry.archivedSessionIds,[previous.session])
  assert.equal(groups.archivedGroup(group),undefined)
  const session=ctx.agents.get(replacement).session
  const events=session.snapshotEvents()
  assert.equal(ctx.agents.turnBoundaryOf(session).lastTurn,1)
  assert.equal(events.filter(e=>e.type==='turn/start').length,1)
  assert.equal(events.find(e=>e.type==='turn/end')?.data.reason.kind,'completed')
  assert.ok(!events.some(e=>e.type==='step/start' || e.type==='assistant/message'))
  assert.equal(modelCalls,0)
  assert.equal(events.filter(e=>e.type==='user/message' && e.data.source.form==='notice').length,1)
  assert.doesNotMatch(JSON.stringify(events),/仅在群里出现/)
  registry.archivedSessionIds.push(replacement)
  const revoked=reopen()
  roster.channels.save({...config,enabled:false})
  await assert.rejects(revoked,/授权已变更/)
  assert.equal(workspace.sessionIds.length,2)
})

async function wait(check) {
  for(let i=0;i<400;i++){
    if(check())return
    await delay(15)
  }
  assert.fail('Local QQ / DSH simulation timed out')
}

// Real WebSocket protocol and in-memory DSH session logs, isolated credentials,
// workspace and models. Neither the host APIs nor the accounts are live.
test('QQ uses one native DSH conversation per group, with local-only web turns and confirmed public context',
  {timeout:30000},async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const clients=new Map(),sends=[],requests=[],local=[],vault=new Map()
  let refuse=true,denied='',lookups=0
  server.on('connection',(socket,request)=>{
    const bot=request.url.slice(1)
    clients.set(bot,socket)
    socket.on('message',frame=>{
      const {action,params,echo}=JSON.parse(frame.toString())
      if(action==='get_group_member_info')lookups++
      const responses={
        get_login_info:{user_id:+bot},get_status:{online:true,good:true},
        get_group_list:[group,other].map(id=>({group_id:+id,group_name:'远足小队'})),
        get_group_member_info:{user_id:String(params.user_id)===denied?0:params.user_id,group_id:params.group_id},
        send_group_msg:{message_id:refuse?0:sends.length+1},
      }
      assert.ok(Object.hasOwn(responses,action),action)
      if(action==='send_group_msg')sends.push(params)
      socket.send(JSON.stringify({status:'ok',retcode:0,echo,data:responses[action]}))
    })
  })
  const roster=new Roster(':memory:'),lifetime=new AbortController()
  const workspace={id:'companions',sessionIds:[]}
  const {ctx,registry,agents,titles,submitted,runTurn,close}=await qqSessionHost(host,workspace,[{name:'group-tool'}])
  const detach=registerRooms(ctx,workspace,id=>roster.rooms.resolve(id))
  const fallback={provider:'mock',model:'qq'}
  const block=text=>({type:'text',text})
  const localModel=ctx.on('llm/stream',function*(options){
    const web=JSON.stringify(options.messages).includes('本地讨论')
    if(web)local.push(options)
    else requests.push(options)
    const text=web?'本地草稿。':options.system?.includes('只输出 JSON')?'{"speak":false}':'在东门集合。'
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',text,index:0}
    yield {type:'block-end',index:0,block:block(text)}
    yield {type:'finish',reason:{kind:'stop'}}
  })
  ctx.provide('agentDefaultModel',{currentSelection:()=>fallback})
  const groups=new GroupSessions(ctx,workspace,roster.rooms,lifetime.signal)
  const services={
    credentials:{readRecord:async k=>vault.get(k),async modifyRecord(k,f){vault.set(k,await f(vault.get(k)))}},
    agentDefaultModel:ctx.agentDefaultModel,llm:ctx.llm,
  }
  const delivered=[],failures=[]
  const channels=new Channels({get:key=>services[key]},roster,{feed:e=>{delivered.push(e)},
    nativeGroup:async input=>{
      try{return await groups.nativeGroup(input)}
      catch(error){
        if(!input.signal.aborted)failures.push(error)
        throw error
      }
    },recovery:groups})
  roster.rooms.groups.recent=(sender,room)=>channels.recentGroup(sender,room)
  t.after(async()=>{
    lifetime.abort()
    channels.close()
    for(const client of server.clients)client.terminate()
    server.close()
    await Promise.allSettled(groups.pending())
    localModel();detach()
    await close()
    roster.close()
  })

  const call=(i,op,data={})=>channels.manage({op,id:partners[i],channel:'qq',
    version:roster.channels.list(partners[i])[0]?.version??0,...data},lifetime.signal)
  for(const [i,bot] of bots.entries()){
    roster.change('save',{creating:true,entry:{id:partners[i],name:['晴岚','默雨'][i],group:'male'},
      identity:{roleText:'私下设定',address:'专属昵称'}},'')
    await call(i,'save',{baseUrl:'ws://127.0.0.1:'+server.address().port+'/'+bot,token:'',senderId:owner,
      groups:i?[group]:[group,other],relayGroups:[group],allowDirect:false,
      ...(!i && {attentionGroups:[other],communityGroups:[other]})})
    await call(i,'enable')
  }
  const runtimes=()=>[...channels.live.values()]
  await wait(()=>runtimes().every(c=>c.state.status==='running'))
  const emit=(i,seq,text,room=group,mentions=[bots[i]],sender=owner)=>{
    clients.get(bots[i]).send(JSON.stringify({
      post_type:'message',message_type:'group',sub_type:'normal',group_id:+room,
      self_id:+bots[i],user_id:+sender,time:Math.floor(Date.now()/1000),
      message_id:seq+100*i,message_seq:seq,
      message:[...mentions.map(qq=>({type:'at',data:{qq}})),{type:'text',data:{text}}],
    }))
  }
  const flush=async n=>{
    await wait(()=>failures.length || (sends.length>=n&&runtimes().every(c=>!c.serving)))
    if(failures.length)throw failures[0]
    await Promise.allSettled(groups.pending())
    assert.equal(sends.length,n)
  }
  const events=id=>agents.get(id).session.snapshotEvents()
  function transcript(id){
    return events(id).flatMap(event=>{
      if(event.type!=='user/message' && event.type!=='assistant/message')return []
      const user=event.type==='user/message'
      const message=user?event.data:event.data.message
      assert.equal(event.surfaceOp,'append')
      assert.equal(message.source.kind,user?'user':'model')
      assert.ok(message.id)
      assert.equal(message.content.length,1)
      assert.equal(message.content[0].type,'text')
      return [{role:message.role,text:message.content[0].text}]
    })
  }
  emit(0,1,'未绑定的发言人',group,[bots[0]],'256789')
  emit(0,2,'群友闲聊',group,[])
  emit(0,3,'未送达')
  await flush(1)
  assert.equal(workspace.sessionIds.length,1)
  const [first]=workspace.sessionIds
  assert.equal(titles.get(first),'[QQ] 远足小队')
  const initial=transcript(first)
  assert.deepEqual(initial.map(row=>row.role),['user','assistant'])
  assert.match(initial[0].text,/未送达/)
  assert.match(initial[1].text,/在东门集合/)
  assert.deepEqual(requests[0].tools,[{name:'group-tool'}])
  assert.match(requests[0].system,/宿主指引/)
  assert.equal(delivered.length,0)
  assert.deepEqual(channels.recentGroup(owner,group),[])
  refuse=false
  emit(0,4,'不要记录这条消息')
  emit(0,5,'我的手机号是什么？')
  await wait(()=>runtimes()[0].state.message==='群消息不适合写入会话，已跳过')
  await flush(1)
  assert.deepEqual(workspace.sessionIds,[first])
  assert.deepEqual(transcript(first),initial)
  assert.deepEqual(requests.map(req=>req.model),['group'])
  assert.deepEqual(channels.recentGroup(owner,group),[])

  for(const i of [0,1])emit(i,6,'周日去哪里？',group,bots)
  await flush(3)
  assert.equal(workspace.sessionIds.length,1)
  assert.equal(delivered.length,2)
  assert.equal(submitted.length,3)
  const pair=transcript(first).slice(2)
  assert.deepEqual(pair.map(row=>row.role),['user','assistant','user','assistant'])
  const text=pair.map(row=>row.text).join('\n')
  assert.equal(text.split('周日去哪里？').length-1,2)
  assert.match(text,/晴岚/)
  assert.match(text,/默雨/)
  for(const [index,req] of requests.slice(1).entries()){
    const dialogue=req.messages.find(m=>m.role==='user').content[0].text
    assert.equal(dialogue,pair[index*2].text)
    assert.match(dialogue,/【当前群内发言】\n.*本人：周日去哪里/)
  }
  assert.match(pair[1].text,/在东门集合/)
  assert.match(pair[3].text,/在东门集合/)
  assert.doesNotMatch(JSON.stringify(events(first)),/不要记录|手机号|群友闲聊|未绑定|专属昵称|私下设定|QQ 群 · 已送达/)
  assert.doesNotMatch(JSON.stringify(requests.slice(1)),/未送达|不要记录|手机号/)
  assert.equal(requests.length,3)
  assert.deepEqual(requests.slice(1).map(q=>q.tools),[[{name:'group-tool'}],[]])
  assert.equal(local.length,0)
  assert.equal(groups.mentions(first).kind,'qq')
  assert.deepEqual(groups.mentions(first).members.map(m=>m.id).sort(),partners)

  // Send an actual host-marked DSH request in the visible QQ session. The
  // plugin must use public excerpts only and must not relay to the WebSocket.
  const agent=agents.get(first)
  const message=createUserMessage({source:{kind:'user',rpcId:submitted.at(-1)},content:[block('@默雨 本地讨论')]})
  const answer=await runTurn(agent,message,lifetime.signal)
  assert.match(answer,/〔仅本地〕[\s\S]*默雨：本地草稿/)
  assert.equal(local.length,1)
  assert.match(JSON.stringify(local[0].messages),/周日去哪里/)
  assert.doesNotMatch(JSON.stringify(local),/私下设定|专属昵称/)
  assert.equal(sends.length,3)

  for(const i of [0,1])emit(i,6,'重复投递',group,bots)
  emit(0,7,'下次再见')
  await flush(4)
  assert.equal(workspace.sessionIds.length,1)
  assert.equal(transcript(first).length,10)
  assert.match(transcript(first).at(-2).text,/下次再见/)
  assert.doesNotMatch(JSON.stringify(requests),/本地草稿|本地讨论|重复投递/)
  emit(0,8,'另外一队',other)
  await flush(5)
  const [,second]=workspace.sessionIds
  assert.ok(second&&second!==first)
  assert.match(titles.get(second),/^\[QQ\] 远足小队/)
  assert.ok(titles.get(second).includes(other))
  assert.match(transcript(second)[0].text,/另外一队/)
  assert.deepEqual(groups.mentions(second).members.map(m=>m.id),[partners[0]])
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/周日去哪里|下次再见/)
  emit(0,11,'群友的提问',other,[bots[0]],'256789')
  await flush(6)
  assert.match(transcript(second).at(-2).text,/【当前群内发言】\n.*群友\d*：群友的提问/)
  assert.match(transcript(second).at(-1).text,/在东门集合/)
  assert.equal(delivered.at(-1).member,true)
  assert.deepEqual(requests.at(-1).tools,[])
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/宿主指引|group-tool|本地草稿/)
  assert.doesNotMatch(JSON.stringify(channels.recentGroup(owner,other)),/群友的提问/)

  // Colliding partner names receive distinct local mentions in the shared
  // group. Another group with only one of them keeps the simple name.
  const {entry,version}=roster.channelProfile(partners[1])
  roster.change('save',{entry:{...entry,name:'晴岚'},version},'')
  assert.deepEqual(groups.mentions(first).members.map(m=>m.name).sort(),['晴岚_1','晴岚_2'])
  assert.equal(groups.mentions(second).members[0].name,'晴岚')

  // Scope is checked again after waiting for the local user to finish.
  const before=events(first)
  const idle=Promise.withResolvers(),waiting=Promise.withResolvers()
  lifetime.signal.addEventListener('abort',()=>idle.resolve(),{once:true})
  agent.status='busy'
  agent.whenIdle=()=>{waiting.resolve();return idle.promise}
  emit(1,9,'撤权时仍在排队')
  await waiting.promise
  await call(1,'disable')
  agent.status='idle'
  idle.resolve()
  await flush(6)
  assert.deepEqual(groups.mentions(first).members.map(m=>m.id),[partners[0]])
  assert.deepEqual(events(first),before)
  registry.archivedSessionIds.push(first)
  emit(0,10,'归档后重新开始')
  await flush(7)
  const replacement=workspace.sessionIds[2]
  assert.ok(replacement && replacement!==first && replacement!==second)
  assert.deepEqual(workspace.sessionIds,[first,second,replacement])
  assert.deepEqual(registry.archivedSessionIds,[first])
  assert.deepEqual(events(first),before)
  assert.match(transcript(replacement)[0].text,/归档后重新开始/)
  assert.deepEqual(groups.mentions(replacement).members.map(m=>m.id),[partners[0]])
  assert.deepEqual(groups.mentions(first).members,[])
  assert.equal(requests.length,7)
  assert.equal(submitted.length,7)
  assert.ok(requests.slice(1).every(req=>req.model==='group'))
  assert.doesNotMatch(JSON.stringify(requests),/私下设定|专属昵称|撤权时仍在排队|历史中的本地草稿/)
  assert.doesNotMatch(JSON.stringify(sends),/本地草稿|本地讨论|重复投递|撤权时仍在排队|宿主指引|group-tool/)
  assert.equal(local.length,1)

  // The sidebar only shows a non-current session after turn/start.
  // Reproduce idle admission here; a separate test runs the real 0.3 loop.
  ctx.provide('agents',{turnBoundaryOf:session=>({lastTurn:agents.get(session.id).turn})})
  const create=ctx.sessionController.create
  ctx.sessionController.create=async request=>{
    const result=await create(request)
    const agent=agents.get(request.sessionId)
    agent.ctx=ctx
    agent.followup=message=>{
      agent.whenIdle=async()=>{
        agent.whenIdle=async()=>{}
        const turn=++agent.turn
        agent.session.append('turn/start',{turn})
        const decision=await ctx.waterfall('agent/pre-step',{agent,messages:[message]},async()=>assert.fail('unexpected model'))
        assert.deepEqual(decision,{kind:'enter',messages:[]})
        agent.session.append('turn/end',{turn,reason:{kind:'completed'}})
      }
    }
    return result
  }
  const quiet=id=>{
    const log=events(id)
    assert.equal(log.filter(e=>e.type==='turn/start').length,1)
    const notices=log.filter(e=>e.type==='user/message')
    assert.equal(notices.length,1)
    assert.equal(notices[0].data.source.form,'notice')
    assert.match(notices[0].data.source.summary,/QQ 群有新消息/)
    assert.equal(log.filter(e=>e.type==='assistant/message').length,0)
    assert.doesNotMatch(JSON.stringify(log),/被拒绝|不应唤醒|不要记录|静默唤醒|有人知道|另一条|专属昵称|私下设定/)
    assert.deepEqual(groups.mentions(id).members.map(m=>m.id),[partners[0]])
  }
  const old=events(replacement)
  registry.archivedSessionIds.push(replacement)
  const beforeQuiet=lookups
  emit(0,12,'未授权群友不应唤醒',group,[],'256789')
  emit(0,13,'不要记录这条消息',group,[])
  denied=owner
  emit(0,14,'成员核实被拒绝',group,[])
  await wait(()=>lookups>beforeQuiet)
  await delay(200)
  assert.equal(workspace.sessionIds.length,3)
  denied=''
  emit(0,10,'归档前重复消息不应唤醒',group,[])
  emit(0,15,'静默唤醒',group,[])
  emit(0,16,'另一条',group,[])
  await wait(()=>workspace.sessionIds.length===4 && !runtimes()[0].serving)
  const silent=workspace.sessionIds[3]
  quiet(silent)
  assert.deepEqual(events(replacement),old)
  assert.equal(groups.mentions(replacement).kind,null)
  assert.equal(requests.length,7)
  assert.equal(submitted.length,7)
  assert.equal(sends.length,7)
  const previous=lookups
  for(let i=20;i<32;i++)emit(0,i,'活跃会话的闲聊',group,[])
  await delay(330)
  assert.equal(lookups,previous,'no group lookup for active conversations')
  assert.equal(workspace.sessionIds.length,4)
  quiet(silent)
  emit(0,33,'显式提问继续正常接入')
  await flush(8)
  assert.equal(workspace.sessionIds.length,4)
  assert.match(JSON.stringify(events(silent)),/显式提问继续正常接入/)
  assert.equal(requests.length,8)
  assert.equal(submitted.length,8)

  // An authorized community member can wake the archived route even when
  // the one existing, ordinary attention decision opts to stay silent.
  registry.archivedSessionIds.push(second)
  // A different speaker has no earlier bot reply to continue.
  emit(0,34,'有人知道明天会下雨吗？',other,[],'256790')
  await wait(()=>requests.length===9 && !runtimes()[0].serving)
  assert.equal(workspace.sessionIds.length,5)
  const guest=workspace.sessionIds[4]
  const optedOut=events(guest).filter(row=>row.type==='user/message' && row.data.source.kind==='user')
  assert.equal(optedOut.length,1)
  assert.match(optedOut[0].data.content[0].text,/有人知道明天会下雨吗/)
  assert.equal(requests.at(-1).model,'group')
  assert.deepEqual(requests.at(-1).tools,[])
  assert.equal(sends.length,8)
  assert.equal(submitted.length,9)
  assert.match(runtimes()[0].state.message,/旁听/)
  registry.archivedSessionIds.push(guest)
  workspace.sessionIds.pop()
  assert.equal(groups.archivedGroup(other),undefined,'moved sessions stay detached')
  emit(0,35,'嗯',other,[],'256789')
  await delay(250)
  assert.equal(workspace.sessionIds.length,4)
  assert.equal(sends.length,8)
})
