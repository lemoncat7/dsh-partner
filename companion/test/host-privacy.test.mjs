import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import test from 'node:test'
import {setImmediate} from 'node:timers/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {build} from 'esbuild'

const hostUrl=process.env.DSH_TEST_RUNTIME
  ? pathToFileURL(join(process.env.DSH_TEST_RUNTIME,'package.json')).href : import.meta.url
const resolve=createRequire(hostUrl).resolve
const host=name=>import(pathToFileURL(resolve('@deepseek-ai/'+name)))
const emit=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export {registerIdentity} from './identity.ts'; export {Roster} from './roster.ts';"+
    "export {recentConversation,conversationHistory} from './recent-conversation.ts'"},
  format:'esm',platform:'node',packages:'external',bundle:true,write:false,
  define:{'import.meta.url':JSON.stringify(hostUrl)},
})
const {registerIdentity,Roster,recentConversation,conversationHistory}=await import(
  'data:text/javascript;base64,'+Buffer.from(emit.outputFiles[0].contents).toString('base64'))
const block=text=>({type:'text',text})
const id='new-stream',sid='main-session'
const guest={kind:'share-viewer',shareId:'shared',actor:{providerId:'mock',tenantId:'offline',subjectId:'reader'}}
const clock={kind:'time-context',form:'snapshot'}
const runtime={kind:'runtime-context',form:'snapshot'}
const skills={kind:'skill-catalog',form:'catalog'}

test('history in either direction ignores only known host snapshots and never includes their text',async()=>{
  const events=[]
  const append=(type,data)=>events.push({type,data,seq:events.length,time:events.length,surfaceOp:'append'})
  let turn=0
  for (const source of [clock,runtime,skills,{...clock,principal:guest},{kind:'time-context',form:'other'},
    {kind:'skill-invocation',form:'instructions'},{kind:'tmux-context',form:'snapshot'}]) {
    append('turn/start',{turn:++turn})
    append('user/message',{source:{kind:'user'},content:[block('问候'+turn)]})
    append('user/message',{source,content:[block('不能展示的元数据')]})
    append('assistant/message',{turn,message:{source:{kind:'model'},content:[block('你好')]}})
    append('turn/end',{turn,reason:{kind:'completed'}})
  }
  const ctx={get:()=>({
    stat:async()=>({header:{id:sid},eventCount:events.length}),
    open:async()=>({id:sid,inheritedEventCount:0,read:async()=>({events}),close:async()=>{}}),
  })}
  const signal=new AbortController().signal
  for(const rows of [await recentConversation(ctx)(sid,signal),(await conversationHistory(ctx)(sid,signal)).turns]) {
    assert.deepEqual(rows.map(r=>r.prompt),['问候3','问候2','问候1'])
    assert.doesNotMatch(JSON.stringify(rows),/元数据/)
  }
})

const durable=!(await host('dsh-session')).SessionStore
test('DSH durable loop supplies the first owner turn privately and does not replay it to a guest',
  {skip:!durable && 'Requires a DSH runtime with durable system sections',timeout:10000},async t=>{
  const {Context}=await host('cordis')
  const {LlmAdapter,createUserMessage,isAgentLoopRequest}=await host('dsh-llm')
  const ctx=new Context(),disposers=[]
  t.after(async()=>{for(const off of disposers.reverse()) await off()})
  for(const name of ['dsh-llm','dsh-session-data-persisted','dsh-session-store','dsh-session-projection',
    'dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop','dsh-tool-registry-native','dsh-time-context']){
    const pkg=await host(name)
    const plugin=await ctx.plugin(pkg.default??pkg)
    disposers.push(()=>plugin.dispose())
  }
  const store=new Roster(':memory:')
  disposers.push(()=>store.close())
  const workspace={id:'companions',sessionIds:[sid]}
  ctx.provide('workspaceRegistry',{archivedSessionIds:[],get:()=>workspace})
  store.change('save',{entry:{id,group:'child',name:'小雨'},creating:true,
    identity:{roleText:'私密的人物设定',lore:[{enabled:true,keywords:['纸船'],title:'河流',content:'私密的角色背景'}]}},'')
  store.finishChat(id,sid,'')
  const c={partner:id,channel:'qq',accountId:'235002',senderId:'235001',enabled:true,allowDirect:true,
    baseUrl:'ws://example.invalid',key:'key',targetId:'',groups:[],version:1,shareDirect:true}
  store.channels.save(c)
  const who={channel:c.channel,senderId:c.senderId,connectionId:c.accountId}
  const owner={...who,partner:id,database:store.database,groups:[],allowDirect:true,enabled:true}
  const event={...who,kind:'direct',authorVerified:true,admitted:true}
  const window=()=>store.privateHistory(c,owner,event)
  store.rememberDelivery(id,owner,event,'仅在本人渠道出现的内容',{reply:'收到',valid:window().valid})
  const observed=[],requests=[],prepared=[],finished=[]
  const engine={
    enabled:true,
    async prepare(id,{input}){
      prepared.push(input)
      return {id,turn:'local',context:{current_facts:[{text:'仅供本轮的记忆'}]}}
    },
    async finish(turn,receipt){finished.push(receipt)},
  }
  class Local extends LlmAdapter {
    async resolveModel(provider,model){return {id:model,provider,name:model}}
    async *stream(options){
      requests.push(options)
      if(requests.length===1) {
        const call={type:'tool-call',name:'companions',id:'reflect',
          arguments:JSON.stringify({action:'call',tool:'reflect',
            arguments:{quote:'纸船在哪里',intent:'answer',mood:'curious',intensity:1,disclosure:0}})}
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id:call.id,name:call.name,argumentsDelta:call.arguments}
        yield {type:'block-end',index:0,block:call}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:'你也好'}
      yield {type:'block-end',index:0,block:block('你也好')}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  disposers.push(ctx.llm.registerAdapter(['mock'],new Local()))
  disposers.push(ctx.systemPrompt.context({name:'test',order:1,text:'系统快照'}))
  disposers.push(registerIdentity(ctx,workspace,store,engine))
  disposers.push(ctx.on('llm/stream',(options,next)=>{
    if (isAgentLoopRequest(options)) observed.push(options)
    return next()
  },{prepend:true}))
  const agent=await ctx.agentLoop.create(sid,{provider:'mock',model:'mock'})
  const ask=async(text,principal)=>{
    agent.followup(createUserMessage({source:{kind:'user',...(principal && {principal})},content:[block(text)]}))
    await agent.whenIdle()
    await setImmediate()
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind,'completed')
    return requests.at(-1)
  }
  const second=await ask('纸船在哪里')
  const [first]=requests
  assert.equal(requests.length,2)
  assert.equal(first.messages.find(m=>m.source?.kind==='user').content[0].text,'纸船在哪里')
  assert.doesNotMatch(JSON.stringify(first),/companions_use_dsh|companions_reflect/)
  const offered=req=>(req.tools??[]).map(t=>t.name).filter(n=>n==='companions'||n.startsWith('companions_'))
  assert.match(first.system,/私密的人物设定/)
  assert.match(first.system,/私密的角色背景/)
  assert.match(first.system,/仅在本人渠道出现的内容/)
  assert.match(first.system,/仅供本轮的记忆/)
  assert.equal(first.system.split('tool=reflect').length-1,1)
  assert.doesNotMatch(second.system,/tool=reflect/)
  const projection=req=>JSON.parse(req.system.split('Anima Brain · ')[1].split('\n')[1])
  assert.equal(projection(first).response,undefined)
  assert.deepEqual(projection(second).response,{mood:'curious',intent:'answer'})
  assert.match(second.system,/私密的人物设定/)
  assert.match(second.system,/仅供本轮的记忆/)
  assert.deepEqual(prepared,['纸船在哪里'])
  assert.equal(finished.length,1)
  assert.equal(finished[0]?.reply,'你也好')
  assert.equal(finished[0].attunement.intent,'answer')
  assert.equal(finished[0].appraisal.emotion,'curious')
  const results=agent.session.snapshotEvents().filter(e=>e.type==='tool/result')
  assert.equal(results.length,1)
  const result=results[0].data.message
  assert.ok(!result.isError)
  assert.equal(result.toolCallId,'reflect')
  assert.deepEqual(result.content,[block('已暂存，将在本轮回复完成后提交。')])
  assert.deepEqual(offered(first),['companions'])
  assert.equal(window().history.at(-1).prompt,'纸船在哪里')
  const foreign=await ask('纸船在哪里',guest)
  assert.deepEqual(offered(foreign),[])
  assert.doesNotMatch(JSON.stringify(foreign),/私密的|仅在本人渠道|仅供本轮/)
  assert.deepEqual(prepared,['纸船在哪里'])
  assert.equal(window().history.length,2)
  const clear=store.privateWindows({op:'list',id}).channels[0]
  store.privateWindows({op:'clear',id,channel:'qq',version:clear.version})
  const again=await ask('再来一轮')
  assert.match(again.system,/私密的人物设定/)
  assert.equal(projection(again).response,undefined)
  assert.doesNotMatch(again.system,/私密的角色背景|仅在本人渠道/)
  const complete=ctx.systemPrompt.section({name:'exclusive',text:'host only',order:0,complete:true})
  const exclusive=await ask('主机专用')
  complete()
  assert.equal(exclusive.system,undefined)
  assert.deepEqual(window().history.map(row=>row.prompt),['再来一轮'])
  assert.deepEqual(prepared,['纸船在哪里','再来一轮'])
  assert.equal(requests.length,5)
  assert.equal(observed.length,5)
  assert.doesNotMatch(JSON.stringify([agent.session.snapshotEvents(),observed]),/私密的|仅在本人渠道|仅供本轮|companions_use_dsh|companions_reply/)
  assert.equal(ctx.tools.get('companions',agent),undefined)
})
