// Real AgentLoop, both root registries, PTC subprocess and spawn provider.
// All messages, user identities, tools and model streams are local fixtures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const runtime=process.env.DSH_TEST_RUNTIME
const engineRoot=process.env.DSH_ANIMA_TEST_ROOT
const fixture={skip:!runtime && 'Set DSH_TEST_RUNTIME to the 0.3 host',timeout:25000}
const bundle=runtime && await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src',import.meta.url)),contents:[
    "export {registerWork} from './turn-work.ts'",
    "export {registerCompanionSessions} from './tools/sessions.ts'",
    "export {runNativeTurn} from './native-direct.ts'",
    "export {VoiceTurn} from './voice/turn.ts'",
    "export {AnimaRuntime} from './anima-runtime.ts'",
  ].join('\n')},
  bundle:true,packages:'external',platform:'node',format:'esm',write:false,
})
const day=n=>({name:'forecast',args:{day:n}})
const image={name:'generate_image',args:{prompt:'画一朵云，内部构图参数甲'}}
const selfie={name:'generate_image',args:{prompt:'画一张纪念照，内部构图参数乙'}}
const compile={name:'bash',args:{command:'npm run build'}}
const notePath='generated/周末计划.md'
const writeNote={name:'write',args:{file_path:notePath,content:'文档内容只随文件交付。'}}
const entry=args=>({name:'companions',args})
const list=entry({action:'list'})
const describe=tool=>entry({action:'describe',tool})
const call=(tool,args)=>entry({action:'call',tool,arguments:args})
const operation=step=>step.name==='companions' && step.args.action==='call' && step.args.tool
const delegate=call('background',{task:'整理天气预报并交付要求的文件'})
const delegateWith=ack=>call('background',{...delegate.args.arguments,ack})
const noteAnswer='周六先去公园，周日留给你安排。'
const noteDraft=noteAnswer+'[查看计划](<'+notePath+'>)'
const done='周三有雨，周日最高温二十四度。'
const nextMessage='可以继续聊。'
const queuedQuestion='另外，我想换个话题，聊点别的行吗？'
const queuedReply='行，你想聊什么？'
const privateName='专属小星星'
const publicPersona='群里的天气播报员'
const received='好呀，我先忙这个，咱们接着聊。'
const picture='画好啦，给你看看这张。'
const forecast='周三记得带伞，周日能暖到二十四度。'
const blocked={
  protected:'转交时发现可能有凭据，后台没启动。',
  'missing-owner':'还没看到你的照片呢，先在「我的参考照」里放一张吧。',
  approval:'这次还缺审批，我没能帮你画出来。',
  unverified:'这次没能核实图片，先别重复画，免得多扣一次。',
}

function *modelStep(step,seq,ptc) {
  if (typeof step==='string') {
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text:step}
    yield {type:'block-end',index:0,block:{type:'text',text:step}}
    yield {type:'finish',reason:{kind:'stop'}}
    return
  }
  if (ptc) {
    const calls=step.map(({name,args})=>'tools.'+name+'('+JSON.stringify(args)+')')
    step=[{name:'run_code',args:{code:'inspect(await Promise.all(['+calls.join(',')+']))',description:'查询模拟天气信息'}}]
  }
  for (const [index,{name,args}] of step.entries()) {
    const block={type:'tool-call',name,id:'tool-'+seq+'-'+index,arguments:JSON.stringify(args)}
    yield {type:'block-start',index,blockType:'tool-call'}
    yield {type:'tool-call-delta',index,id:block.id,name,argumentsDelta:block.arguments}
    yield {type:'block-end',index,block}
  }
  yield {type:'finish',reason:{kind:'tool-calls'}}
}

async function run(t,{steps,work=[],force=true,ptc=false,identity=false,channel,source={kind:'user'},
    prompt='查查下周天气',repeat=false,archive=false,references=[],steer,generationFailure,
    history=[],checkCatalog,rotate=false,probeChild=false,voiceFailure,fastChild=false,document=false,
    queueDuringDelivery=false,qq,concern,privateBinding,resend,
    digest='a'.repeat(64),bili,audio,withBrain=false,verifiedGroupOwner=false}) {
  const load=createRequire(join(resolve(runtime),'package.json'))
  const host=key=>import(pathToFileURL(load.resolve('@deepseek-ai/'+key)))
  const {Context}=await host('cordis')
  const {LlmAdapter,createUserMessage}=await host('dsh-llm')
  const fetch=t.mock.method(globalThis,'fetch',()=>assert.fail('Unexpected network request'))
  const ctx=new Context(),cleanup=[]
  const root=await mkdtemp(join(tmpdir(),'companion-work-'))
  const release=Promise.withResolvers()
  t.after(async()=>{
    release.resolve()
    try { for (const dispose of cleanup.reverse()) await dispose() }
    finally { await rm(root,{recursive:true,force:true}) }
    assert.equal(fetch.mock.callCount(),0)
  })
  // Bundle against the host SDK: its request marker is identity-based.
  const outfile=join(root,'plugin','turn-work.mjs')
  await mkdir(join(root,'plugin'))
  await symlink(resolve(runtime,'node_modules'),join(root,'node_modules'),'dir')
  await writeFile(outfile,bundle.outputFiles[0].contents)
  const {registerWork,registerCompanionSessions,runNativeTurn,VoiceTurn,AnimaRuntime}=await import(pathToFileURL(outfile))
  const generated=join(root,'generated','cloud.png')
  const note=join(root,notePath)
  const directDocument=document && !work.length
  const workspace={id:'companions',path:root,sessionIds:['main']}
  ctx.provide('workspaceRegistry',{archivedSessionIds:[],get:id=>id===workspace.id?workspace:undefined})
  ctx.provide('workingDirectory',{host:()=>undefined,get:()=>root,ensure:async()=>root,set:async()=>{}})
  ctx.provide('sessionController',{
    async resolveAgent(id){return {agent:ctx.agents.get(id)}},
    async prompt({sessionId,requestId,content}) {
      ctx.agents.get(sessionId).followup(createUserMessage({source:{kind:'user',rpcId:requestId},content}))
      return {accepted:true}
    },
  })
  for (const name of ['dsh-llm','dsh-session-data-persisted','dsh-session-store','dsh-session-projection',
    'dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop','dsh-user-approval','dsh-subagent',
    'dsh-subagent-spawn-in-process',...(ptc?['dsh-fs-local','dsh-subprocess-local','dsh-sandbox-local',
      'dsh-sandbox-policy','dsh-ptc-runtime-node','dsh-tool-registry-ptc']:['dsh-tool-registry-native'])]) {
    const plugin=await host(name)
    const service=await ctx.plugin(plugin.default??plugin,{})
    cleanup.push(()=>service.dispose())
  }
  const binding={id:'new-0000000000000001',name:'小雨',text:'天气助手，私下叫对方'+privateName,chat:'聊天形象，私下叫对方'+privateName,lore:[]}
  const portrait='upload-'+'b'.repeat(32)
  const photos={},observed=[]
  if (references.length || history.length) {
    for (const [subject,index] of [['card',1],['owner',2]])
      photos[subject]={bytes:await readFile(new URL('../portraits/male/0'+index+'.webp',import.meta.url)),mime:'image/webp'}
  }
  const subscriptions=[],watchResponses=[],watchPrompts=[]
  const connection=privateBinding && {channel,partner:binding.id,enabled:true,allowDirect:true,
    nativeDirect:true,senderId:'owner',accountId:'bot',...privateBinding}
  // The QQ request uses natural wording without a slash or an obvious
  // command. With Brain active it must still use the original DSH tool set.
  const commits=[],registries=[],assessments=[],modelInputs=[],receipts=[]
  let brain
  if (withBrain && engineRoot) {
    // Isolate the real Python worker and SQLite files from every other run.
    const brainData=join(root,'engine')
    await mkdir(brainData)
    await symlink(fileURLToPath(new URL('../anima/',import.meta.url)),join(root,'anima'),'dir')
    for (const dir of ['python','deps','versions']) await symlink(resolve(engineRoot,dir),join(brainData,dir),'dir')
    await writeFile(join(brainData,'active.json'),await readFile(join(engineRoot,'active.json')))
    brain=await AnimaRuntime.load(brainData,randomUUID())
    cleanup.push(()=>brain.close())
    assert.ok(brain.enabled)
  } else if (withBrain || concern==='allowed' && channel==='qq') brain={
    enabled:true,async prepare(id){return {id,turn:'fixture',context:{}}},async finish(_,reply){if(reply)return {facts:[]}},
  }
  let checks=0
  const store={
    mind(id){assert.equal(id,binding.id);return {activity:{version:subscriptions.length,watches:subscriptions,
      notifications:{mode:'session'}}}},
    change(route,{id,subject,op,action,kind,activityVersion,auto}){
      assert.equal(id,binding.id)
      assert.deepEqual([route,op,action,activityVersion],['mind','activity','add',0])
      subscriptions.push({id:'watch',subject,kind,auto})
    },
    channels:{
      get:(_,platform)=>platform===(connection?.channel??'wechat')?connection??{channel:'wechat'}:undefined,
      claimedBatch:(_,digests)=>new Set(digests),
      lastFiles(c,id,origin){
        assert.equal(resend,'allowed')
        assert.equal(c,connection)
        assert.equal(id,'main')
        assert.equal(origin,undefined)
        return [{path:'generated/old.png',hash:'a'.repeat(64)}]
      },
      claimed(c,id) {
        checks++
        return c===connection && id===digest && !c.unclaimed && (!c.expire || !watchPrompts.length)
      },
    },
    image(id){assert.equal(id,portrait);return photos.card},
    hasOwnerPhoto:id=>id===binding.id && !!photos.owner,
    ownerPhoto(id){assert.equal(id,binding.id);return photos.owner},
    binding:id=>id==='main'?binding:undefined,context:(_id,_input,tone)=>tone??'',capabilities:()=>({memory:!!brain}),nativeWindow(){},
    complete(turn,hint,result){if(result)commits.push(turn.reply)},
    brainProfile:()=>({version:1,zone:'Asia/Shanghai',policy:'automatic',emotion:true,notes:[]}),mindVersion:()=>1,
    channelProfile(id){
      assert.equal(id,binding.id)
      return {entry:{id,name:binding.name,portrait,group:'male'},
        identity:{forceBackground:force,roleText:'私密天气助手',address:privateName,groupPersona:publicPersona},
        enabled:true,version:1}
    },
  }
  const protectedInput=generationFailure==='protected'
  const noStart=protectedInput || generationFailure==='missing-owner'
  const drawing=work.some(call=>call.name==='generate_image')
  const speakerText=channel==='qq-group'?prompt.slice(prompt.indexOf('\n')+1):prompt
  const success=document?'整理好了，给你看看。':drawing?picture:forecast
  const failure=blocked[generationFailure]??blocked.unverified
  const qqCalls=[],qqResults=[]
  const actions=qq && {snowluma(partner){
    assert.equal(partner,binding.id)
    return {workspace:root,config:{partner,accountId:'123456',senderId:'234567',channel:'qq',
      enabled:true,autonomousActions:true,enabledActions:['get_qzone_feeds'],nativeDirect:qq!=='independent'},
      store:{active:()=>true},current:()=>true,
      async call(op,args,signal,guard){
        guard()
        signal.throwIfAborted()
        qqCalls.push({op,args})
        return {items:[{uin:987654,content:'模拟动态'}]}
      }}
  }}
  const biliCalls=[],biliResults=[],recordings=[],audioResults=[]
  const services=bili?{bilibili:{grant(partner){
    assert.equal(partner,binding.id)
    return {partner,actions:['share_link'],current:()=>true,
      async call(op,params,signal,guard) {
        signal.throwIfAborted()
        guard()
        biliCalls.push({op,params})
        return 'fixture-link'
      }}
  }}}:{}
  const voice=audio && audio!=='denied' && new VoiceTurn({
    status(){return {enabled:true,provider:'mock'}},
    async deliver({text,guard,signal}) {
      signal.throwIfAborted()
      guard()
      recordings.push(text)
      if (audio==='unknown') throw Object.assign(Error('no receipt'),{unknown:true})
      if (audio==='failed') throw Error('no synthesis')
      return {status:'confirmed',spokenText:text}
    },
  },{partner:binding.id,channel:channel==='qq-group'?'qq':channel,group:channel==='qq-group',inputId:digest,
    routeId:()=>binding.id,nativeQqVoice:false,safe:text=>!text.includes(privateName)})
  const requests=[],replies=[],executed=[],errors=[],notices=[],summaries=[],voices=[]
  const handoffErrors=[]
  const claims=[],assistant=[],turnEnds=[],toolCalls=[],presented=[],triggers=[]
  const imageResult='后台绘图原稿，内部构图参数甲。图片生成成功！'+generated
  const report=voiceFailure==='echo'?done:'[debug] 不应进入前台的日志\n'+done+'\n文件路径 '+generated
  const foreground=[...steps,directDocument?noteDraft:'前台完成']
  const probes=probeChild?[[list],[describe('qq')],[describe('bilibili')],biliStep('call')]:[]
  const background=[...probes,work,document?'周六先去公园。\nATTACHMENT: '+notePath:drawing?imageResult:report]
  const children=new Set()
  let followup=false,assignment,seeding=false,childFinished=false,queued,afterDelivery
  class Local extends LlmAdapter {
    async resolveModel(provider,model) {return {id:model,name:model,provider}}
    async *stream(req) {
      assert.ok(!req.system?.includes('同伴后台委派核对'),'unexpected second delegation model')
      if (req.system?.includes('同伴前台回应')) {
        const {sessionId,provider,model,tools,system,messages}=req
        const stage=system.match(/同伴前台回应 · (已接手|完成交付|未启动|启动未确认|执行未完成|未能执行)/)?.[1]
        voices.push({stage,sessionId,provider,model,tools,system,messages,acknowledged:replies.length>0})
        if (fastChild && stage==='已接手') await until(()=>childFinished)
        if (queueDuringDelivery && stage==='完成交付' && !queued) {
          // The real owner posts a separate question *while* the front model
          // is composing the handoff. It must get its own turn and answer.
          queued=createUserMessage({source:{kind:'user'},content:[{type:'text',text:queuedQuestion}]})
          parent.agent.followup(queued)
        }
        if (archive==='voice' && stage==='完成交付') ctx.workspaceRegistry.archivedSessionIds.push('main')
        if (voiceFailure==='error') throw Error('模拟服务内部诊断 '+generated)
        const line=voiceFailure==='unsafe'?'[CQ:image,file='+generated+']':
          voiceFailure==='echo'?(stage==='已接手'?received:done):
          stage==='已接手'?received:stage==='完成交付'?success:failure
        yield *modelStep(line,voices.length,false)
        return
      }
      const main=req.sessionId==='main' || (identity && !req.sessionId && req.system.includes(binding.text))
      if (main && checkCatalog) modelInputs.push(req)
      if (main && (concern || bili || audio || withBrain)) {
        watchPrompts.push(req.system??'')
        registries.push(req.tools?.map(t=>t.name)??[])
      }
      if (seeding && main) {
        yield *modelStep('知道啦。',0,false)
        return
      }
      const ownerInput=main && req.messages.findLast(m=>m.role==='user' && m.source?.kind==='user')
      const answeringQueue=queued && ownerInput?.content?.some(block=>block.type==='text' && block.text===queuedQuestion)
      if (answeringQueue) afterDelivery=req.messages
      let step=main?(answeringQueue?queuedReply:followup?nextMessage:foreground.shift()):background.shift()
      if (!main && step===work) {
        const input=req.messages.flatMap(msg=>msg.content).find(b=>b.type==='text' && b.text.includes('{"prompt":'))
        assignment=JSON.parse(input.text.slice(input.text.indexOf('{"prompt":')))
        // Only reproduce the known, local fixture program. Never eval a model's response.
        if (assignment.pending.length && assignment.pending[0].name!=='run_code') step=assignment.pending
      }
      requests.push({main,step})
      if (step===undefined) errors.push('额外的模型请求')
      yield *modelStep(step??'意外请求',requests.length,ptc)
    }
  }
  cleanup.push(ctx.llm.registerAdapter(['mock'],new Local()))
  cleanup.push(ctx.on('agent/inbox/claimed',({agent,turn,message})=>{
    if (agent.id==='main') claims.push({turn,id:message.id,source:message.source.kind})
  }))
  cleanup.push(ctx.on('session/event',(session,event)=>{
    if (session.id!=='main') {
      children.add(session.id)
      if (event.type==='turn/end') childFinished=true
      return
    }
    if (event.type==='user/message' && event.data.source.form==='notice') {
      notices.push(event.data.content.map(b=>b.text).join(''))
      summaries.push(event.data.source.summary)
      triggers.push(event.data)
    }
    if (event.type==='tool/call') toolCalls.push(event.data)
    if (event.type==='deliverables/presented') presented.push(event.data)
    if (event.type==='turn/end') turnEnds.push(event.data)
    if (event.type==='assistant/message') {
      assistant.push({...event.data,surfaceOp:event.surfaceOp})
      const text=event.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('')
      if (text) replies.push(text)
    }
    if (event.type==='turn/end' && event.data.reason.kind!=='completed') errors.push(event.data.reason)
  }))
  cleanup.push(ctx.on('tools/result',(exec,result)=>{
    if (result.error?.info?.name==='CompanionHandoff') handoffErrors.push(result.error.info.code)
    if (exec.name==='companions') {
      const args=exec.arguments
      receipts.push({main:exec.agent.id==='main',args,value:result.value,failed:!!result.isError,code:result.error?.info?.code})
      if (!result.isError && args.action==='call') {
        if (args.tool==='reflect') assessments.push(args.arguments)
        if (args.tool==='concerns') watchResponses.push(result.value)
        if (args.tool==='qq') qqResults.push(result.value)
        if (args.tool==='bilibili') biliResults.push(result.value)
        if (args.tool==='voice') audioResults.push(result.value)
      }
    }
    if (result.isError) errors.push([exec.name,result.content])
  }))
  if (generationFailure==='approval') cleanup.push(ctx.on('tools/pre-execute',async (exec,next)=>
    exec.agent.id!=='main' && exec.name==='generate_image'?{kind:'ask'}:next()))
  // Mirror the canonical DSH write result, separate from its text rendering.
  // All bytes and the destination are fixed by this fixture, never by a model.
  if (document) cleanup.push(ctx.tools.register({
    name:'write',description:'local text output',isConcurrencySafe:()=>true,
    parameters:{type:'object',required:['file_path','content'],additionalProperties:false,
      properties:{file_path:{type:'string'},content:{type:'string'}}},
    output:{schema:{type:'object',required:['path','operation','before','after'],additionalProperties:false,
      properties:{path:{type:'string'},operation:{type:'string'},before:{type:'null'},after:{type:'string'}}},
      render:(_args,value)=>[{type:'text',text:'Created file '+value.path}]},
    async execute(args,exec) {
      const main=exec.agent.id==='main'
      executed.push({main,name:'write',args})
      if (!main) await release.promise
      assert.deepEqual(args,writeNote.args)
      await mkdir(join(root,'generated'),{recursive:true})
      await writeFile(note,writeNote.args.content,{flag:'wx'})
      return {path:note,operation:'create',before:null,after:writeNote.args.content}
    },
  }))
  for (const name of ['forecast','generate_image','bash']) cleanup.push(ctx.tools.register({
    name,description:'local fixture',isConcurrencySafe:()=>true,
    parameters:{type:'object',properties:{day:{type:'number'},prompt:{type:'string'},command:{type:'string'},
      referenceImages:{type:'array',items:{type:'string'}}},additionalProperties:false},
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute(args,exec) {
      const main=exec.agent.id==='main'
      executed.push({main,name,args})
      if (!main) await release.promise
      if (main && steer && args.day===1) exec.agent.steer(createUserMessage({source,content:[{type:'text',text:steer}]}))
      if (name==='forecast') return '天气回执-'+args.day
      if (name==='bash') return '模拟编译完成'
      for (const path of args.referenceImages??[]) observed.push({path,bytes:await readFile(path)})
      await mkdir(join(root,'generated'),{recursive:true})
      if (generationFailure!=='no-file') await writeFile(generated,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'))
      if (generationFailure==='no-receipt') return '模拟未确认的生成结果 '+generated
      return JSON.stringify({files:[{path:generated}]})
    },
  }))
  // Match the plugin service boundary. The host root would allow direct
  // property access to agents even when the plugin has not injected it.
  let scoped
  const plugin=await ctx.plugin({name:'companion-work-fixture',
    inject:['workspaceRegistry','sessionController','systemPrompt'],
    apply(scope){
      scoped=scope
      scope.effect(()=>identity?registerCompanionSessions(scope,workspace,store,actions,brain,services)
        :registerWork(scope,workspace.id,store,actions,undefined,services))
    },
  },{})
  cleanup.push(()=>plugin.dispose())
  assert.equal(typeof scoped.get('agents')?.get,'function')
  const parent=await ctx.agents.create({sessionId:'main',agentOptions:{provider:'mock',model:'weather'},meta:{cwd:root}})
  cleanup.push(()=>parent.dispose())
  function ask(text) {
    parent.agent.followup(createUserMessage({source,content:[{type:'text',text}]}))
    return parent.agent.whenIdle()
  }
  function trace(){return JSON.stringify({executed,replies,notices,steps:requests.map(x=>x.step),stages:voices.map(x=>x.stage),errors})}
  function checkVoices(...stages) {
    assert.deepEqual(voices.map(x=>x.stage),stages,trace())
    for (const call of voices) {
      assert.equal(call.provider,'mock')
      assert.equal(call.model,'weather')
      assert.equal(call.acknowledged,!noStart && call.stage!=='已接手',trace())
      assert.equal(call.sessionId,undefined)
      assert.deepEqual(call.tools,[])
      assert.equal(call.messages.length,1)
      const [message]=call.messages
      assert.equal(message.role,'user')
      assert.equal(message.content.length,1)
      assert.equal(message.content[0].type,'text')
      const data=JSON.parse(message.content[0].text)
      assert.ok(data && typeof data==='object' && !Array.isArray(data))
      const body=JSON.stringify(data)
      const {期间对话:later,...material}=data
      const request=call.system+'\n'+JSON.stringify(material)
      if (later) {
        assert.ok(!channel || (document && channel==='wechat'))
        assert.equal(call.stage,'完成交付')
        assert.deepEqual(later,[{本人:'能继续说话吗？',同伴:nextMessage}])
      }
      assert.ok(!request.includes(root))
      assert.doesNotMatch(request,/cloud\.png|\.companion-references-|内部构图参数|后台绘图原稿|图片生成成功|天气回执-|能继续说话吗|可以继续聊。|不应进入前台的日志/)
      assert.doesNotMatch(request,/周末计划\.md|ATTACHMENT:|后台文档交接草稿|报告草稿只在 DSH 展示|文档内容只随文件交付|另外，我想换个话题|行，你想聊什么/)
      if (call.stage==='未启动' || call.stage==='执行未完成')
        assert.deepEqual(data.执行回执,{执行方:'后台任务',状态:call.stage})
      if (protectedInput) {
        assert.equal(data.原话,undefined)
        assert.match(data.结果要点,/后台未启动.*疑似凭据/)
        assert.doesNotMatch(body,/缺少|fixture-only|已接手/)
        continue
      }
      assert.equal(data.原话,steer?speakerText+'\n'+steer:speakerText)
      if (call.stage==='已接手')
        assert.deepEqual(data.执行回执,{执行方:'后台任务',状态:'已接手',结果:'另行返回'})
      else if (call.stage==='完成交付') assert.equal(data.执行回执,undefined)
      if (channel==='qq-group') {
        assert.ok(request.includes(publicPersona),request)
        assert.doesNotMatch(request,/专属小星星|私密天气助手|私下叫对方/)
      } else assert.ok(request.includes(privateName),request)
      if (call.stage==='完成交付') {
        if (withBrain && engineRoot) {
          assert.match(call.system,/Anima Brain · 当前状态/)
          assert.match(call.system,/"relationship_note"/)
          assert.doesNotMatch(call.system,/tool=reflect/)
          // Only the two actual owner exchanges commit. The completed
          // result is a notice and does not become a third user message.
          assert.deepEqual(commits,[received,nextMessage])
          if (!channel) assert.ok(later)
        }
        if (drawing || document) {
          assert.equal(data.已核实附件,Number(document)+Number(drawing))
          assert.equal(data.类型,document?(drawing?'混合附件':'文档'):'图片')
          assert.equal(data.结果要点,document?'周六先去公园。':undefined)
        } else assert.equal(data.结果要点,done)
      } else if (call.stage==='未启动' || call.stage==='执行未完成') {
        assert.match(body,noStart?/参考照|本人的照片/:generationFailure==='approval'?/审批/:/未能核实|无法核实|未确认/)
      } else {
        assert.equal(data.已核实附件,undefined)
        assert.equal(data.结果要点,undefined)
      }
    }
  }
  function checkLine(line,expected) {
    assert.ok(line?.trim(),trace())
    assert.doesNotMatch(line,/内部构图参数|后台绘图原稿|图片生成成功|cloud\.png|\.companion-references-|模拟服务内部诊断|\[CQ:|已转到后台处理，完成后会在这里告诉你/)
    assert.ok(!line.includes(root) && !line.includes('我已经完成了。'))
    if (voiceFailure==='echo') assert.equal(line,expected===received?received:done)
    else if (!voiceFailure) assert.equal(line,expected,trace())
    else {
      assert.notEqual(line,expected)
      assert.match(line,/^【DSH 状态】/)
      assert.doesNotMatch(line,/专属小星星|私密天气助手|私下叫对方/)
    }
  }
  // A completion is an ordinary, independent AgentLoop turn. Its input is
  // only the status. The assistant owns the words and DSH owns the files.
  function checkDelivery(reply,files=[]) {
    const summary=generationFailure?'任务未完成':
      channel==='qq-group'||(!drawing&&!document)?'任务已返回结果':
      drawing && document?'已备好 2 份混合附件':drawing?'已备好 1 份图片':'已备好 1 份文档'
    assert.deepEqual(notices,[summary],trace())
    assert.deepEqual(summaries,[summary])
    const [trigger]=triggers
    assert.equal(trigger.source.kind,'plugin:@lemoncat7/dsh-companions')
    assert.deepEqual(trigger.content,[{type:'text',text:summary}])
    assert.equal(trigger.source.taskOrigin,claims.find(item=>item.source==='user')?.id)
    const claimed=claims.filter(item=>item.id===trigger.id)
    assert.equal(claimed.length,1,trace())
    const {turn}=claimed[0]
    assert.ok(claims.some(item=>item.source==='user' && item.turn<turn))
    assert.equal(claims.some(item=>item.turn===turn && item.source==='user'),false)
    assert.deepEqual(toolCalls.filter(call=>call.turn===turn),[])
    const delivered=assistant.filter(event=>event.turn===turn)
    if (archive==='voice') {
      assert.equal(delivered.some(event=>event.message.content.some(b=>b.type==='text' && b.text.trim())),false)
      assert.deepEqual(presented,[])
      return
    }
    assert.equal(turnEnds.find(end=>end.turn===turn)?.reason.kind,'completed',trace())
    assert.equal(delivered.length,1,trace())
    const [{message,stream,interrupted,surfaceOp}]=delivered
    assert.ok(!interrupted && stream.length>0)
    assert.equal(surfaceOp,'append')
    assert.equal(message.role,'assistant')
    assert.equal(message.source.kind,'model')
    assert.equal(message.source.provider,'mock')
    assert.equal(message.source.model,'weather')
    assert.equal(message.content.filter(b=>b.type==='text').map(b=>b.text).join(''),reply,trace())
    assert.equal(message.content.some(b=>b.type==='tool-call'),false)
    assert.notEqual(reply,summary)
    if (files.length) {
      assert.equal(presented.length,1)
      assert.equal(presented[0].turn,turn)
      assert.ok(typeof presented[0].callId==='string' && presented[0].callId.length>0)
      assert.deepEqual(presented[0].files.map(file=>file.path).sort(),[...files].sort())
    } else assert.deepEqual(presented,[])
    if (queueDuringDelivery) {
      assert.ok(queued)
      assert.ok(afterDelivery.some(m=>m.role==='assistant' && m.id===message.id && m.content.some(b=>b.text===reply)))
      assert.equal(afterDelivery.some(m=>m.id===trigger.id),false)
      const queueClaims=claims.filter(item=>item.id===queued.id)
      assert.equal(queueClaims.length,1)
      const next=queueClaims[0].turn
      assert.ok(next>turn)
      assert.equal(turnEnds.find(end=>end.turn===next)?.reason.kind,'completed')
      assert.deepEqual(assistant.filter(event=>event.turn===next).flatMap(event=>event.message.content)
        .filter(block=>block.type==='text').map(block=>block.text),[queuedReply])
      assert.deepEqual(replies.slice(-2),[reply,queuedReply])
      assert.deepEqual(toolCalls.filter(call=>call.turn===next),[])
    }
  }
  async function until(predicate) {
    for(let i=0;i<200 && !predicate();i++) await delay(20)
    assert.ok(predicate(),trace())
  }
  const original=steps.flat()
  const ordinary=original.filter(step=>typeof step!=='string' && !['reflect','background'].includes(operation(step)))
  const expected=ordinary.slice(0,Math.max(0,ordinary.length-work.length))
  function checkRejected() {
    assert.deepEqual(receipts.map(r=>r.args),original.filter(step=>step.name==='companions').map(step=>step.args),trace())
    assert.deepEqual(receipts.map(r=>r.failed),[true],trace())
    assert.equal(receipts[0].main,true)
    assert.notEqual(receipts[0].code,'COMPANION_HANDOFF_PENDING')
    assert.equal(voices.length,0,trace())
    assert.deepEqual(executed,original.filter(step=>step.name==='forecast').map(step=>({main:true,...step})))
    assert.deepEqual(errors.map(([name])=>name),ptc?['companions','run_code']:['companions'],trace())
  }
  const native=(text,from,digest)=>runNativeTurn(scoped,'main',{channel:from,text,digest,partner:binding.id,
    ...(verifiedGroupOwner&&{verifiedGroupOwner}),
    ...(from==='qq-group'&&{publicPersona,groupPrompt:speakerText}),...(voice&&{voice}),signal:new AbortController().signal,guard(){},status(){}})
  // Seed actual channel RPC turns, including their source and completed
  // assistant response, without mocking the session history reader.
  // Force a genuine host SDK replacement independently of any change in
  // companion permissions, whose wrapper stays stable across turns.
  const retire=rotate && ctx.tools.register({
    name:'retired_weather',description:'only in the first turn',
    parameters:{type:'object',properties:{}},
    output:{schema:{type:'string'},render:()=>[]},
    execute(){throw Error('retired fixture must not run')},
  })
  seeding=true
  for (const [index,line] of history.entries()) {
    const prior=await native(line.text??line,line.channel??channel,String(index+1).repeat(64))
    await parent.agent.whenIdle()
    assert.equal(prior.reply,'知道啦。')
    assert.equal(prior.completion,undefined)
  }
  seeding=false
  if (retire) retire()
  const seeded=checkCatalog && structuredClone(parent.agent.session.deriveMessages())
  replies.length=0
  claims.length=0
  if (fastChild) release.resolve()
  if (audio==='unknown') {
    await assert.rejects(native(prompt,channel,digest),/语音未确认/)
    assert.deepEqual(recordings,[forecast],trace())
    assert.equal(requests.length,1,trace())
    assert.deepEqual(audioResults,[{status:'unknown',retry:false}])
    return
  }
  const direct=channel?await native(prompt,channel,digest):undefined
  if (!direct) await ask(prompt)
  else if (resend) {
    await parent.agent.whenIdle()
    assert.equal(children.size,0,trace())
    assert.equal(direct.completion,undefined)
    if (resend==='allowed') {
      assert.deepEqual(direct.files,['generated/old.png'])
      assert.deepEqual(direct.resendHashes,['a'.repeat(64)])
      assert.equal(direct.reply,forecast)
      assert.equal(voices.length,1)
      assert.deepEqual(errors,[])
    } else {
      assert.equal(direct.files,undefined)
      assert.equal(direct.reply,'前台完成')
      assert.equal(voices.length,0)
      if (resend==='denied') checkRejected()
      else assert.equal(requests.length,1)
    }
    return
  }
  else if (qq || concern || bili || audio) await parent.agent.whenIdle()
  else {
    if (!directDocument) assert.equal(direct.reply,replies[0])
    assert.equal(!!direct.completion,!noStart && !directDocument,trace())
    if (document && !directDocument) assert.equal(direct.files,undefined,'a handoff must not send files at acknowledgement')
    await parent.agent.whenIdle()
  }
  if (checkCatalog) checkCatalog(modelInputs,seeded,parent.agent.session.deriveMessages())
  const delegation=original.find(step=>operation(step)==='background')?.args.arguments
  for (const {args,value,failed} of receipts) {
    if (args.action==='call' && (args.tool==='reflect' || args.tool==='background')) {
      assert.equal(failed,false,trace())
      assert.deepEqual(Object.keys(value),['text'])
      assert.ok(typeof value.text==='string' && value.text.trim())
    }
  }
  const reuse=delegation?.ack===received
  if (reuse) {
    assert.equal(voices.some(x=>x.stage==='已接手'),false,trace())
    assert.ok(!JSON.stringify(assignment).includes(received),'private ack leaked into the child')
  }
  if (withBrain) {
    assert.deepEqual(assessments,original.filter(step=>operation(step)==='reflect').map(step=>step.args.arguments),trace())
    assert.match(watchPrompts[0],/Anima Brain/)
    for (const tools of registries) {
      assert.ok(tools.includes(ptc?'run_code':'generate_image'),JSON.stringify(tools))
      assert.deepEqual(tools.filter(name=>name.startsWith('companions')),ptc?[]:['companions'])
    }
    if (audio || bili) assert.match(watchPrompts[0],audio?/tool=voice/:/tool=bilibili/)
    await until(()=>commits.length>0)
    assert.deepEqual(commits,[audio?forecast:work.length?received:'前台完成'])
  }
  if (audio) {
    assert.equal(ctx.tools.get('companions',parent.agent),undefined)
    assert.equal(children.size,0)
    if (audio==='allowed') {
      assert.deepEqual(errors,[],trace())
      assert.equal(audioResults[0].enabled,true)
      assert.equal(audioResults[1].status,'confirmed')
      assert.deepEqual(recordings,[forecast])
      assert.equal(requests.length,2,trace())
      assert.equal(direct.reply,forecast)
      assert.equal(direct.alreadyDelivered,true)
      assert.deepEqual(replies,[forecast],trace())
      if (identity) assert.match(watchPrompts[0],/tool=voice/)
    } else {
      checkRejected()
      assert.deepEqual(recordings,audio==='failed'?[forecast]:[],trace())
      assert.ok(!direct?.alreadyDelivered)
      assert.deepEqual(audioResults,[])
    }
    return
  }
  if ((bili || qq) && work.length) {
    assert.ok(direct.completion,trace())
    assert.equal((await direct.completion).reply,forecast,trace())
    await parent.agent.whenIdle()
    assert.deepEqual(executed,[1,2].map(n=>({main:true,...day(n)})))
    assert.deepEqual(assignment.completed.map(({name,args})=>({name,args})),[day(1),day(2)])
    assert.deepEqual(assignment.pending,work)
    assert.equal(children.size,1,trace())
    assert.deepEqual(qqCalls,qq?[{op:'get_qzone_feeds',args:{count:3}}]:[])
    assert.deepEqual(biliCalls,bili==='allowed'?[{op:'share_link',params:linkParams}]:[])
    const parentReceipts=receipts.filter(r=>r.main)
    const child=receipts.filter(r=>!r.main)
    assert.deepEqual(parentReceipts.at(-1).args,work[0].args)
    assert.equal(parentReceipts.at(-1).code,'COMPANION_HANDOFF_PENDING',trace())
    assert.deepEqual(child.map(r=>r.args),[...probes.flat(),...work].map(c=>c.args))
    assert.equal(child.at(-1).failed,bili==='denied',trace())
    if (probeChild) {
      assert.deepEqual(parentReceipts.map(r=>r.args),[list.args,describe('bilibili').args,work[0].args])
      assert.deepEqual(parentReceipts.map(r=>r.failed),[false,false,true],trace())
      const available=parentReceipts[0].value.operations.map(o=>o.name).sort()
      assert.deepEqual(available,['background','bilibili','concerns','qq'])
      assert.equal(parentReceipts[1].value.name,'bilibili')
      assert.deepEqual(child.map(r=>r.failed),[false,false,true,true,false],trace())
      assert.deepEqual(child[0].value.operations.map(o=>o.name),['qq'])
      assert.equal(child[1].value.name,'qq')
      assert.equal(child[1].value.parameters.type,'object')
      assert.ok(child[1].value.description)
      assert.equal(child[4].value.result.items[0].content,'模拟动态')
      assert.deepEqual(biliResults,[])
      assert.deepEqual(subscriptions,[])
    }
    return
  }
  if (bili) {
    assert.equal(ctx.tools.get('companions',parent.agent),undefined)
    assert.equal(children.size,0)
    if (bili==='allowed') {
      assert.deepEqual(errors,[],trace())
      assert.deepEqual(biliCalls,[{op:'share_link',params:linkParams}],trace())
      assert.equal(biliResults[0].actions.length,1)
      assert.equal(biliResults[1].operation,'share_link')
      assert.equal(biliResults[2].data,'fixture-link')
    } else {
      checkRejected()
      assert.deepEqual(biliCalls,[],trace())
      assert.deepEqual(biliResults,[])
    }
    return
  }
  if (concern) {
    assert.equal(ctx.tools.get('companions',parent.agent),undefined)
    assert.equal(children.size,0)
    if (concern==='list') {
      assert.deepEqual(errors,[],trace())
      assert.deepEqual(watchResponses,[{version:0,notificationMode:'session',watches:[]}])
      assert.deepEqual(subscriptions,[])
      assert.equal(checks,channel?2:0)
    } else if (concern==='allowed') {
      assert.deepEqual(errors,[],trace())
      const {subject,kind}=original[0].args.arguments
      const auto=kind!=='npm'
      assert.deepEqual(subscriptions,[{id:'watch',subject,kind,auto}],trace())
      assert.equal(watchResponses[0].version,1)
      assert.equal(watchResponses[0].watches[0].auto,auto)
      if(kind==='npm')assert.match(watchPrompts[0],/kind="npm".*@scope\/dsh-\*/)
      assert.match(watchPrompts[0],/tool=concerns.*不能用 web_fetch.*kind:"issues".*owner\/dsh-\*.*模型自动计划.*工具成功返回/)
      if (brain) assert.match(watchPrompts[0],/Anima Brain/)
      assert.equal(checks,channel?2:0)
    } else {
      checkRejected()
      assert.deepEqual(subscriptions,[],trace())
      assert.deepEqual(watchResponses,[])
      if (concern==='read-only') assert.match(watchPrompts[0],/tool=concerns/)
      else if (!privateBinding?.expire) assert.doesNotMatch(watchPrompts.join('\n'),/tool=concerns/)
      if (privateBinding?.expire) assert.equal(checks,2)
      if (channel==='qq-group' || !privateBinding) assert.equal(checks,0)
    }
    return
  }
  if (qq) {
    assert.equal(ctx.tools.get('companions',parent.agent),undefined)
    if (qq==='allowed') {
      assert.deepEqual(errors,[],trace())
      assert.deepEqual(qqCalls,[{op:'get_qzone_feeds',args:{count:3}}],trace())
      assert.equal(qqResults.length,3,trace())
      assert.equal(qqResults[0].actions.length,1)
      assert.equal(qqResults[1].operation,'get_qzone_feeds')
      assert.equal(qqResults[2].result.items[0].content,'模拟动态')
    } else {
      checkRejected()
      assert.deepEqual(qqCalls,[])
      assert.deepEqual(qqResults,[])
    }
    assert.equal(children.size,0)
    return
  }
  assert.deepEqual(executed.filter(x=>x.main).map(({name,args})=>({name,args})),expected,trace())
  async function newerWeChatTurn() {
    const newer=await native('能继续说话吗？','wechat','b'.repeat(64))
    await parent.agent.whenIdle()
    assert.equal(newer.reply,nextMessage,trace())
    assert.equal(newer.files,undefined)
    assert.equal(newer.completion,undefined)
  }
  if (directDocument) {
    assert.deepEqual(replies,[noteDraft],trace())
    checkLine(direct.reply,noteAnswer)
    assert.deepEqual(direct.files,[note])
    assert.equal(await readFile(note,'utf8'),writeNote.args.content)
    followup=true
    await newerWeChatTurn()
    checkVoices()
    assert.deepEqual(notices,[])
    assert.equal(children.size,0)
    assert.deepEqual(errors,[])
    return
  }
  if (noStart) {
    checkVoices('未启动')
    checkLine(direct.reply,failure)
    assert.equal(children.size,0)
    if (protectedInput) {
      assert.equal(executed.length,2)
      assert.deepEqual(handoffErrors,['COMPANION_HANDOFF_BLOCKED'])
      assert.doesNotMatch(JSON.stringify(errors),/等待交给|缺少|fixture-only/)
    } else assert.deepEqual(executed,[])
    assert.deepEqual(notices,[])
    assert.equal(replies.length,1)
    return
  }
  if (!work.length) {
    if (repeat) {
      foreground.push(...steps,'第二轮也完成')
      await ask('再复查一次')
      assert.deepEqual(executed.map(({name,args})=>({name,args})),[...expected,...expected],trace())
    }
    assert.equal(children.size,0,trace())
    if (!steps.length) assert.equal(requests.length,1,trace())
    assert.deepEqual(replies,repeat?['前台完成','第二轮也完成']:['前台完成'],trace())
    assert.deepEqual(errors,[])
    checkVoices()
    return
  }
  checkLine(replies[0],received)
  if (generationFailure==='approval') {
    const final=await direct.completion
    await parent.agent.whenIdle()
    assert.equal(children.size,1,trace())
    assert.deepEqual(executed,[],trace())
    assert.equal(final.files?.length??0,0)
    checkVoices('已接手','执行未完成')
    checkLine(final.reply,failure)
    checkDelivery(final.reply)
    return
  }
  await until(()=>executed.some(x=>!x.main))
  if (fastChild) {
    await until(()=>notices.length>0)
    await parent.agent.whenIdle()
    assert.deepEqual(replies,[received,success])
  }
  assert.equal(parent.agent.status,'idle')
  assert.equal(children.size,1,trace())
  if (!fastChild) assert.equal(replies.length,1,trace())
  assert.notEqual(replies[0],'前台完成',trace())
  assert.equal(requests.filter(x=>x.main).length,steps.length,trace())
  if (channel==='qq-group') assert.equal(assignment.prompt,speakerText,trace())
  else assert.ok(assignment.prompt.includes(prompt),trace())
  if (steer) assert.ok(assignment.prompt.includes(steer),trace())
  assert.deepEqual(assignment.completed.map(({name,args})=>({name,args})),expected)
  for (const {name,args,result} of assignment.completed)
    assert.ok(result.includes(name==='write'?notePath:'天气回执-'+args.day))
  if (delegation) {
    assert.ok(assignment.prompt.includes(delegation.task))
    assert.deepEqual(assignment.pending,[])
  } else if (!references.length) assert.deepEqual(assignment.pending,work)
  if (archive===true) {
    ctx.workspaceRegistry.archivedSessionIds.push('main')
    release.resolve()
    await assert.rejects(direct.completion)
    assert.deepEqual(notices,[],trace())
    checkVoices('已接手')
    return
  }
  followup=true
  if (document) await newerWeChatTurn()
  else await ask('能继续说话吗？')
  assert.equal(replies.at(-1),nextMessage,trace())
  if (fastChild) assert.ok(childFinished)
  else assert.equal(ctx.agents.get([...children][0])?.status,'running')
  release.resolve()
  if (archive==='voice') {
    await assert.rejects(direct.completion)
    await parent.agent.whenIdle()
    checkVoices('已接手','完成交付')
    checkDelivery()
    assert.deepEqual(replies,[received,nextMessage])
    return
  }
  await until(()=>!ctx.agents.get([...children][0]))
  const expectedWork=references.length?[{name:'generate_image',args:{...selfie.args,referenceImages:observed.map(r=>r.path)}}]:work
  assert.deepEqual(executed.filter(x=>!x.main).map(({name,args})=>({name,args})),expectedWork,trace())
  assert.equal(children.size,1,trace())
  assert.equal(requests.filter(x=>!x.main).length,2,trace())
  const delivered=direct?await direct.completion:undefined
  await until(()=>notices.length>0)
  await parent.agent.whenIdle()
  checkVoices(...(reuse?[]:['已接手']),generationFailure?'执行未完成':'完成交付')
  assert.equal(notices.length,1,trace())
  assert.equal(replies.length,queueDuringDelivery?4:3,trace())
  assert.equal(requests.filter(x=>x.main).length,steps.length+(queueDuringDelivery?2:1),trace())
  if (generationFailure) {
    assert.equal(delivered.files?.length??0,0)
    checkLine(delivered.reply,failure)
    checkDelivery(delivered.reply)
    return
  }
  const reply=delivered?.reply??success
  checkLine(reply,success)
  const expectedFiles=[...(drawing?[generated]:[]),...(document?[note]:[])]
  checkDelivery(reply,channel==='qq-group'?[]:expectedFiles)
  if (direct) {
    if ((channel==='wechat' || channel==='qq') && expectedFiles.length) assert.deepEqual([...delivered.files].sort(),expectedFiles.sort())
    else assert.equal(delivered.files,undefined)
    if (document) assert.equal(await readFile(note,'utf8'),writeNote.args.content)
  }
  assert.equal(observed.length,references.length)
  if (references.length) {
    for (const [i,key] of references.entries()) {
      assert.ok(observed[i].path.endsWith('/'+key+'.webp'))
      assert.ok(observed[i].bytes.equals(photos[key].bytes))
    }
    assert.deepEqual(await readdir(join(root,binding.id)),[])
    assert.equal(notices.some(text=>text.includes(generated)),false)
    assert.doesNotMatch(JSON.stringify([replies,notices]),/\.companion-references-/)
  }
}

test('exactly two short calls stay in the foreground and reset next turn',fixture,t=>run(t,{
  steps:[[day(1),day(2)]],repeat:true,
}))
test('third sequential call hands off and the next message runs immediately',fixture,t=>run(t,{
  steps:[[day(1)],[day(2)],[day(3)]],work:[day(3)],
}))
test('owner steering adds context to the handoff without resetting or blocking tool calls',fixture,t=>run(t,{
  identity:true,steer:'另外要算上周日。',steps:[[day(1)],[day(2)],[day(3)]],work:[day(3)],
}))
test('a parallel five-call batch sends calls three to five to one child',fixture,t=>run(t,{
  steps:[[day(1),day(2),day(3),day(4),day(5)]],work:[day(3),day(4),day(5)],
}))
const reflect=quote=>[call('reflect',{intent:'practical',quote})]
for (const ptc of [false,true]) {
  const mode=ptc?' PTC':' native'
  test('protected QQ handoff records the block at call three and never starts a worker'+mode,fixture,t=>run(t,{
    channel:'qq',ptc,privateBinding:{},prompt:'查天气 password=fixture-only',generationFailure:'protected',
    steps:[[day(1)],[day(2)],[day(3)]],work:[day(3)],
  }))
  test('the companion entry is absent when no operation is granted'+mode,fixture,t=>run(t,{
    ptc,identity:true,force:false,source:{kind:'user',rpcId:'companions-qq-'+'a'.repeat(64)},steps:[],
    checkCatalog(inputs) {
      assert.equal(inputs.length,1)
      const [{tools,messages}]=inputs
      assert.ok(tools.some(t=>t.name===(ptc?'run_code':'generate_image')))
      assert.ok(!tools.some(t=>t.name.startsWith('companions')))
      const sdk=messages.filter(m=>m.role==='system').flatMap(m=>m.content.map(b=>b.text)).join('\n')
      if (ptc) assert.match(sdk,/\bgenerate_image:/)
      assert.doesNotMatch(sdk,/\bcompanions(?:_|:)/)
    },
  }))
  test('QQ owner uses the full registry after Brain and gets only the verified image'+mode,fixture,t=>run(t,{
    channel:'qq',ptc,privateBinding:{},identity:true,withBrain:true,prompt:'想画啥 画给我看呗',
    steps:[reflect('画给我看呗'),[image]],work:[image],
  }))
  test('Brain does not consume a foreground action before the third call'+mode,fixture,t=>run(t,{
    ptc,identity:true,withBrain:true,steps:[reflect('查查下周天气'),[day(1)],[day(2)],[day(3)]],work:[day(3)],
  }))
  test('A completed action followed by Brain cannot trigger a second delegation'+mode,fixture,t=>run(t,{
    ptc,identity:true,withBrain:true,prompt:'查查下周天气，后台情况我知道了',
    steps:[[day(1)],reflect('查查下周天气')],
  }))
  test('explicit handoff reuses a prewritten reply only after acceptance'+mode,fixture,t=>run(t,{
    channel:'qq',privateBinding:{},ptc,identity:true,withBrain:true,prompt:'用后台任务整理天气预报',
    steps:[reflect('整理天气预报'),[delegateWith(received)]],work:[day(1)],
  }))
  test('a progress question alone uses one unmodified conversation call'+mode,fixture,t=>run(t,{
    ptc,identity:true,withBrain:true,prompt:'刚才那个后台任务怎么样了？',steps:[],
  }))
  test('an invalid draft is replaced by the normal accepted reply, never sent as-is'+mode,fixture,t=>run(t,{
    ptc,identity:true,prompt:'后台整理下周天气',
    steps:[[delegateWith('[CQ:image,file=unsafe]')]],work:[day(1)],
  }))
  test('A single native model delegates directly after Brain'+mode,fixture,t=>run(t,{
    ptc,identity:true,withBrain:true,prompt:'请用后台任务整理天气预报',
    steps:[reflect('整理天气预报'),[delegate]],work:[day(1)],
  }))
}
test('a first-call image task runs only in the child',fixture,t=>run(t,{
  steps:[[image]],work:[image],prompt:'帮我生成一张云朵图片',
}))
test('a slow command moves to the child even below the three-call limit',fixture,t=>run(t,{
  steps:[[day(1),compile]],work:[compile],prompt:'查天气并编译报表',
}))
test('a model can hand off a long job before any ordinary calls with companion identity active',fixture,t=>run(t,{
  identity:true,steps:[[call('background',{task:'分析下周天气数据并整理详细报告'})]],work:[day(1)],
}))
test('a shared viewer does not start a private companion job',fixture,t=>run(t,{
  steps:[[image]],source:{kind:'user',principal:{kind:'share-viewer',shareId:'qa',actor:{providerId:'qa',tenantId:'t',subjectId:'v'}}},
}))
test('switch off permits image generation and four ordinary calls',fixture,t=>run(t,{
  steps:[[image,day(1),day(2),day(3),day(4)]],force:false,
}))
test('PTC switch off permits calls through the real run_code registry',fixture,t=>run(t,{
  ptc:true,steps:[[image,day(1),day(2),day(3),day(4)]],force:false,
}))
test('PTC counts nested calls once and hands off the third tool',fixture,t=>run(t,{
  ptc:true,steps:[[day(1),day(2),day(3),day(4)]],work:[day(3),day(4)],
}))
test('separate PTC programs do not consume a slot in addition to their inner calls',fixture,t=>run(t,{
  ptc:true,steps:[[day(1)],[day(2)],[day(3)]],work:[day(3)],
}))
test('PTC programs without tool calls do not consume a foreground action',fixture,t=>run(t,{
  ptc:true,steps:[[],[day(1)],[],[day(2)],[day(3)]],work:[day(3)],
}))
test('PTC forwards an image job immediately while the companion prompt is active',fixture,t=>run(t,{
  identity:true,ptc:true,steps:[[image]],work:[image],
}))
test('a WeChat turn has a foreground receipt and a completion with only this image',fixture,t=>run(t,{
  channel:'wechat',identity:true,steps:[[image]],work:[image],prompt:'画一朵白云',
}))
test('an owner question queued during the real completion gets its own answer and no WeChat files',fixture,t=>run(t,{
  channel:'wechat',identity:true,queueDuringDelivery:true,steps:[[image]],work:[image],prompt:'帮我画白云',
}))
test('WeChat reuses the foreground reply without an extra model call and DSH keeps the document link',fixture,t=>run(t,{
  channel:'wechat',identity:true,document:true,steps:[[writeNote]],prompt:'整理一份周末计划给我',
}))
test('WeChat receives a verified background document after a newer same-channel request',fixture,t=>run(t,{
  channel:'wechat',identity:true,document:true,steps:[[delegate]],work:[writeNote],prompt:'帮我整理天气报告发过来',
}))
test('WeChat gets one mixed handoff with both the image and the written report through PTC',fixture,t=>run(t,{
  channel:'wechat',identity:true,document:true,ptc:true,steps:[[delegate]],work:[image,writeNote],prompt:'天气报告配图，两个都发来',
}))
test('a background ATTACHMENT marker can select this turn’s foreground write, never delivered early',fixture,t=>run(t,{
  channel:'wechat',identity:true,document:true,steps:[[writeNote],[day(1)],[day(2)]],
  work:[day(2)],prompt:'写份计划，查完两天天气再一起发给我',
}))
for (const generationFailure of ['no-file','no-receipt','approval']) {
  test('a model cannot claim a successful image without verification ('+generationFailure+')',fixture,t=>run(t,{
    channel:'wechat',steps:[[image]],work:[image],prompt:'画一朵云',generationFailure,
  }))
}
test('private WeChat portrait gives the child just the companion card and delivers only the generated file',fixture,t=>run(t,{
  channel:'wechat',identity:true,steps:[[selfie]],work:[selfie],references:['card'],prompt:'给我画一张你的头像',
}))
test('private WeChat group portrait preserves card and owner order across PTC and clears both temporary files',fixture,t=>run(t,{
  channel:'wechat',identity:true,ptc:true,steps:[[selfie]],work:[selfie],references:['card','owner'],prompt:'画一张我们俩的合影',
}))
test('QQ group route excludes the private owner reference and returns text only',fixture,t=>run(t,{
  channel:'qq-group',steps:[[selfie]],work:[selfie],references:['card'],prompt:'我 → @小雨\n画一张我们俩的合影',
}))
test('QQ group tools receive only the original multiline request after a quote heading',fixture,t=>run(t,{
  channel:'qq-group',steps:[[image]],work:[image],prompt:'我引用了小雨的消息\n画一朵云\n署名 @天空',
}))
test('QQ group never uses a private nickname in a fallback or notice',fixture,t=>run(t,{
  channel:'qq-group',voiceFailure:'unsafe',steps:[[image]],work:[image],prompt:'我 → @小雨\n画一朵白云',
}))
test('a QQ turn keeps its own receipt after a newer browser message',fixture,t=>run(t,{
  channel:'qq',identity:true,steps:[[day(1),day(2),day(3),day(4)]],work:[day(3),day(4)],
}))
test('a child finishing before the acknowledgement never overtakes it or triggers another tool',fixture,t=>run(t,{
  channel:'wechat',fastChild:true,steps:[[image]],work:[image],prompt:'画一朵白云',
}))
test('archiving the original chat suppresses the late channel completion and notice',fixture,t=>run(t,{
  channel:'qq',archive:true,steps:[[image]],work:[image],
}))
test('archiving during delivery leaves only the status trigger, never the answer or file',fixture,t=>run(t,{
  channel:'wechat',archive:'voice',steps:[[image]],work:[image],prompt:'画一朵云',
}))
test('missing owner photo explains the problem without acknowledging or launching a child',fixture,t=>run(t,{
  channel:'wechat',generationFailure:'missing-owner',steps:[[selfie]],work:[selfie],prompt:'请画一张我的头像',
}))
for (const voiceFailure of ['error','unsafe']) {
  test('an explicit system status preserves image delivery on '+voiceFailure,fixture,t=>run(t,{
    channel:'wechat',identity:true,voiceFailure,steps:[[image]],work:[image],prompt:'画一朵云',
  }))
}
test('a verified plain answer can match the background report verbatim',fixture,t=>run(t,{
  channel:'qq',voiceFailure:'echo',steps:[[day(1),day(2),day(3),day(4)]],work:[day(3),day(4)],
}))
for (const [scenario,history,prompt,references] of [
  ['continues a portrait',['画一张你的头像'],'再来一张',['card']],
  ['continues a portrait through two short follow-ups',['画一张你的头像','再来一张'],'？',['card']],
  ['does not reuse owner consent',['画一张我们俩的合影'],'再来一张',['card']],
  ['stops on a subject change',['画一张你的头像','画一只猫'],'再来一张',[]],
  ['does not inherit a QQ request',[{channel:'qq',text:'画一张你的头像'}],'再来一张',[]],
]) {
  test('native WeChat history '+scenario,fixture,t=>run(t,{
    channel:'wechat',identity:true,history,prompt,references,steps:[[selfie]],work:[selfie],
  }))
}

const qqStep=args=>[call('qq',args)]
const audioStep=args=>[call('voice',args)]
const say=audioStep({action:'speak',text:forecast})
const linkParams={bvid:'BV1234567890'}
const biliStep=action=>[call('bilibili',{action,operation:'share_link',...(action==='call' && {params:linkParams})})]
for (const rotate of [false,true]) test('QQ owner PTC changes grants without rewriting history or '+
  (rotate?'retaining a retired SDK':'redeclaring the SDK'),fixture,t=>run(t,{
  // Only the current private RPC has a verified receipt. The extra weather
  // plugin, when present, retires between the same two QQ turns.
  channel:'qq',identity:true,ptc:true,privateBinding:{},bili:'allowed',rotate,
  history:['我刚看到一个新视频'],prompt:'帮我拿一下分享链接',
  steps:['list','describe','call'].map(biliStep),
  checkCatalog([first,...live],seeded,durable) {
    const catalogs=messages=>messages.filter(m=>m.role==='system').flatMap(m=>
      m.source.sections.filter(s=>s.name==='tools:sdk').map(s=>m.content[s.contentIndex].text))
    const all=catalogs(durable)
    assert.equal(all.length,rotate?2:1)
    assert.equal(all[0].includes('retired_weather'),rotate)
    assert.doesNotMatch(all.at(-1),/retired_weather/)
    for (const sdk of all) {
      assert.match(sdk,/\bcompanions:/)
      assert.doesNotMatch(sdk,/companions_[a-z]+|\b(?:bilibili|concerns|qq|reflect|background|voice)\b/)
    }
    assert.doesNotMatch(first.system,/tool=bilibili/)
    assert.deepEqual(durable.slice(0,seeded.length),seeded)
    assert.deepEqual(catalogs(first.messages),[all[0]])
    assert.equal(live.length,4)
    for (const {messages,tools,system} of live) {
      assert.match(system,/QQ 私聊/)
      assert.match(system,/tool=bilibili/)
      assert.ok(tools.some(t=>t.name==='run_code'))
      const current=catalogs(messages)
      assert.equal(current.length,1)
      assert.equal(current[0],all.at(-1))
      const visible=messages.filter(m=>m.role==='system').flatMap(m=>m.content.map(b=>b.text))
      assert.ok(!visible.some(text=>text.includes('retired_weather')))
      assert.ok(messages.some(m=>m.role==='system' && m.source.sections.some(s=>s.name==='tools:ptc-only')))
      assert.ok(messages.some(m=>m.role==='user' && m.content.some(b=>b.text?.endsWith('我刚看到一个新视频'))))
      assert.ok(messages.some(m=>m.role==='assistant' && m.content.some(b=>b.text==='知道啦。')))
      assert.ok(messages.some(m=>m.role==='user' && m.content.some(b=>b.text==='帮我拿一下分享链接')))
    }
    const transcript=live.at(-1).messages
    assert.equal(transcript.filter(m=>m.role==='tool').length,3)
    assert.ok(transcript.some(m=>m.role==='tool' && m.content.some(b=>b.text?.includes('fixture-link'))))
  },
}))
test('DSH receives Brain and the native voice tool together and commits only the spoken words',fixture,t=>run(t,{
  prompt:'想听你用语音告诉我明天会不会下雨',withBrain:true,channel:'qq',identity:true,audio:'allowed',
  steps:[audioStep({action:'status'}),say],
}))
test('DSH receives Brain and the authorized WeChat Bilibili tool together in PTC',fixture,t=>run(t,{
  prompt:'看看 B 站那条动态吧',channel:'wechat',ptc:true,identity:true,privateBinding:{},bili:'allowed',withBrain:true,
  steps:['list','describe','call'].map(biliStep),
}))
for (const ptc of [false,true]) {
  for (const channel of ['qq','wechat','qq-group']) {
    test('TTS confirms one recording and keeps its words in DSH '+channel+(ptc?' PTC':' native'),fixture,t=>run(t,{
      prompt:'请用语音告诉我天气',channel,ptc,identity:channel!=='qq-group',audio:'allowed',
      steps:[audioStep({action:'status'}),say],
    }))
  }
  test('TTS stops without a text retry on a missing receipt'+(ptc?' PTC':' native'),fixture,t=>run(t,{
    prompt:'语音回复',channel:'qq',ptc,identity:true,audio:'unknown',steps:[say],
  }))
  for(const channel of [undefined,'qq','wechat','qq-group']) {
    test('Bilibili tools on verified '+(channel??'main')+(ptc?' PTC':' native'),fixture,t=>run(t,{
      prompt:'看看这个 B 站视频',channel,ptc,identity:true,privateBinding:{},bili:'allowed',verifiedGroupOwner:channel==='qq-group',
      steps:['list','describe','call'].map(biliStep),
    }))
  }
}
for(const [name,options] of Object.entries({
  'browser':{},'fake':{source:{kind:'user',rpcId:'companions-qq-'+'a'.repeat(64)}},
  'missing route':{channel:'wechat'},'guest':{source:{kind:'user',principal:{kind:'visitor'}}},
  'private group content':{channel:'qq-group',audio:'unsafe',steps:[audioStep({action:'speak',text:privateName})]},
  'rejected synthesis':{channel:'qq',audio:'failed'},
})) test('TTS sends no audio for '+name,fixture,t=>run(t,{
  prompt:'发语音',audio:'denied',steps:[say],...options,
}))
for(const [name,options] of Object.entries({
  'group':{channel:'qq-group'},'guest':{source:{kind:'user',principal:{kind:'visitor'}}},
  'fake':{source:{kind:'user',rpcId:'companions-qq-'+'a'.repeat(64)},privateBinding:{channel:'qq'}},
  'standalone':{channel:'qq',privateBinding:{nativeDirect:false}},
  'expired':{channel:'wechat',privateBinding:{expire:true}},
  'unverified':{channel:'qq',privateBinding:{unclaimed:true}},
})) test('Bilibili tools denied for '+name,fixture,t=>run(t,{
  prompt:'查一下 B 站',identity:true,bili:'denied',steps:[biliStep('call')],...options,
}))
const feedCall=qqStep({action:'call',operation:'get_qzone_feeds',params:{count:3}})
for (const ptc of [false,true]) {
  const mode=ptc?' PTC':' native'
  test('parallel third action keeps the QQ call intact; the child cannot inspect or run parent Bilibili'+mode,fixture,t=>run(t,{
    prompt:'看看天气，再查 QQ 空间动态',channel:'qq',ptc,identity:true,privateBinding:{},
    qq:'allowed',bili:'parent-only',probeChild:true,
    steps:[[list],[describe('bilibili')],[day(1),day(2),...feedCall]],work:feedCall,
  }))
  test('QQ discovery is free and the third action uses the original SnowLuma grant in the child'+mode,fixture,t=>run(t,{
    prompt:'看看天气，再查 QQ 空间动态',channel:'qq',ptc,identity:true,privateBinding:{},qq:'allowed',
    steps:[qqStep({action:'list',category:'space'}),[day(1)],qqStep({action:'describe',operation:'get_qzone_feeds'}),
      [day(2)],feedCall],work:feedCall,
  }))
  test('Bilibili discovery is free and the third action uses the verified owner grant in the child'+mode,fixture,t=>run(t,{
    prompt:'看看天气，再查 B 站链接',channel:'wechat',ptc,identity:true,privateBinding:{},bili:'allowed',
    steps:[biliStep('list'),[day(1)],biliStep('describe'),[day(2)],biliStep('call')],work:biliStep('call'),
  }))
  for (const [why,step] of [
    ['expired receipt',biliStep('call')],
    ['ungranted operation',[call('bilibili',{action:'call',operation:'hot'})]],
    ['invalid service parameters',[call('bilibili',{action:'call',operation:'share_link',params:{bvid:'x'}})]],
    ['malformed call',[call('bilibili',{action:'call',operation:'share_link',extra:true})]],
  ]) test('No child or acknowledgement for a third Bilibili call with '+why+mode,fixture,t=>run(t,{
    prompt:'看看天气，再查 B 站链接',channel:'wechat',ptc,identity:true,privateBinding:{expire:why==='expired receipt'},bili:'denied',
    steps:[[day(1)],[day(2)],step],
  }))
  test('QQ third call with a disabled operation never launches a child'+mode,fixture,t=>run(t,{
    prompt:'看看天气和空间',channel:'qq',ptc,identity:true,privateBinding:{},qq:'denied',
    steps:[[day(1)],[day(2)],qqStep({action:'call',operation:'send_qzone_msg'})],
  }))
}
for(const ptc of [false,true])for(const channel of [undefined,'qq','qq-group']) {
  test('SnowLuma scoped tool reads the authorized space through '+(channel??'main')+(ptc?' PTC':' native'),fixture,t=>run(t,{
    prompt:'看看 QQ 空间的最新动态',qq:'allowed',channel,ptc,identity:true,verifiedGroupOwner:channel==='qq-group',
    steps:[qqStep({action:'list',category:'space'}),qqStep({action:'describe',operation:'get_qzone_feeds'}),feedCall],
  }))
}
for(const [name,options] of Object.entries({
  'visitor':{source:{kind:'user',principal:{kind:'visitor'}}},
  'group':{channel:'qq-group'},'other platform':{channel:'wechat'},'independent QQ':{channel:'qq',qq:'independent'},
})) test('SnowLuma denies a tool call from '+name,fixture,t=>run(t,{
  prompt:'打开 QQ 空间',qq:'denied',...options,steps:[feedCall],
}))

for (const [name,options] of Object.entries({
  main:{concern:'allowed',identity:true},ptc:{concern:'allowed',identity:true,ptc:true},
  group:{channel:'qq-group',identity:true,privateBinding:{channel:'qq'}},visitor:{source:{kind:'user',principal:{kind:'visitor'}}},
  fake:{source:{kind:'user',rpcId:'companions-qq-'+'a'.repeat(64)},identity:true,privateBinding:{channel:'qq'}},
  malformed:{channel:'qq',digest:'a'.repeat(63),identity:true,privateBinding:{}},
  standalone:{channel:'qq',identity:true,privateBinding:{nativeDirect:false}},
  disabled:{channel:'wechat',identity:true,privateBinding:{allowDirect:false}},
  self:{channel:'qq',identity:true,privateBinding:{senderId:'bot'}},
  target:{channel:'qq',identity:true,privateBinding:{targetId:'room'}},
  mismatched:{channel:'wechat',identity:true,privateBinding:{partner:'not-this-owner'}},
  unverified:{channel:'wechat',identity:true,privateBinding:{unclaimed:true}},
  expired:{channel:'qq',identity:true,privateBinding:{expire:true}},
  matrix:{channel:'matrix',identity:true,privateBinding:{}},
  channel:{channel:'qq'},unrequested:{concern:'read-only',identity:true,prompt:'example/test 发布了什么？'},
})) test('DSH owner concern scope '+name,fixture,t=>run(t,{
  prompt:'持续关注 example/test 的正式版',concern:'denied',...options,
  steps:[[call('concerns',{action:'add',kind:'github',subject:'example/test'})]],
}))

for(const ptc of [false,true])test('DSH owner daily npm concern '+(ptc?'PTC':'native'),fixture,t=>run(t,{
  identity:true,ptc,concern:'allowed',
  prompt:'你后面帮我关注下 demo 的npm dsh 插件的下载量，推断一下存量和 新下载',
  steps:[[call('concerns',{action:'add',kind:'npm',subject:'@demo/dsh-*'})]],
}))

for (const channel of ['qq','wechat']) for (const ptc of [false,true]) {
  const single=channel==='wechat'
  test('DSH owner concern scope verified '+channel+(ptc?' PTC':' native'),fixture,t=>run(t,{
    channel,ptc,identity:true,privateBinding:{},concern:'allowed',
    prompt:single?'持续关注 example/test 的 Issue 和 PR':'关注 example 在 GitHub 的 dsh 插件的新 Issue',
    steps:[[call('concerns',{action:'add',kind:'issues',subject:single?'example/test':'example/dsh-*'})]],
  }))
}

for (const channel of [undefined,'qq','wechat','qq-group']) {
  test('A natural question can read the owner list only in private '+(channel??'main'),fixture,t=>run(t,{
    channel,identity:true,privateBinding:{},verifiedGroupOwner:channel==='qq-group',
    concern:channel==='qq-group'?'denied':'list',prompt:'你手里还有哪些事情在办呀',
    steps:[[call('concerns',{action:'list'})]],
  }))
}

for (const ptc of [false,true]) {
  const mode=ptc?' PTC':' native'
  const prompt='刚才断网了，那张图片麻烦补给我一下'
  const steps=[[call('resend',{quote:prompt,item:'图片'})]]
  test('verified WeChat request selects a past receipt without starting a worker'+mode,fixture,t=>run(t,{
    identity:true,channel:'wechat',privateBinding:{},ptc,resend:'allowed',steps,prompt,
  }))
  test('a phrase alone cannot bypass the conversation or cause a resend'+mode,fixture,t=>run(t,{
    identity:true,channel:'wechat',privateBinding:{},ptc,resend:'conversation',steps:[],prompt:'我没收到图片',
  }))
  for (const channel of ['qq','wechat']) test('resend is unavailable in '+channel+' without its direct WeChat receipt'+mode,fixture,t=>run(t,{
    identity:true,channel,privateBinding:{unclaimed:channel==='wechat'},ptc,resend:'denied',steps,prompt,
  }))
}
