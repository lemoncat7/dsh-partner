import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints:[fileURLToPath(new URL('../src/native-background.ts',import.meta.url))],
  bundle:true, platform:'node', format:'esm', write:false,
})
const { startNativeBackground,backgroundFailure } = await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
const runtime = process.env.DSH_TEST_RUNTIME
const task = {
  prompt:'继续整理天气报告',
  completed:[{name:'forecast',args:{city:'A',day:1},result:'已查询第一天'}],
  pending:[{name:'generate_image',args:{prompt:'第二天的天气图'}}],
  valid:()=>true,signal:new AbortController().signal,
}

test('no child with a context-inheriting provider or a depth limit of zero',async()=>{
  for (const [inheritsParentContext,depth] of [[true,1],[false,0]]) {
    const ctx={get:()=>({getProvider:()=>({inheritsParentContext}),resolveMaxDepth:()=>depth})}
    await assert.rejects(startNativeBackground(ctx,{},task),/独立后台任务|不允许创建/)
  }
})

test('start failures distinguish capacity, model and authority without exposing the raw host error',()=>{
  for(const [code,hint] of [['ACTIVATION_LIMIT_REACHED',/已满/],['MODEL_UNAVAILABLE',/模型/],
    ['UNAUTHORIZED',/授权/],['UNEXPECTED',/未能确认/]]) {
    const {text:message,stage}=backgroundFailure(Object.assign(Error('private-context'),{code}))
    assert.equal(stage,code==='UNEXPECTED'?'启动未确认':'未启动')
    assert.match(message,hint)
    assert.doesNotMatch(message,/private-context/)
  }
})

test('delegation reads the live child default for each start, never retries a rejected route',async()=>{
  const parent={id:'main',session:{header:{}}},starts=[]
  const provider={inheritsParentContext:false}
  let route,reads=0
  const runtime={
    getProvider:()=>provider,resolveMaxDepth:()=>1,
    async startActivation(spec){starts.push(spec);throw Object.assign(Error('unavailable'),{code:'MODEL_UNAVAILABLE'})},
  }
  const services={subagents:runtime,agents:{get:()=>parent}}
  const ctx={get:k=>services[k],on:()=>()=>{}}
  async function start(expected) {
    const count=starts.length
    await assert.rejects(startNativeBackground(ctx,parent,task),{code:'MODEL_UNAVAILABLE'})
    assert.equal(starts.length,count+1)
    const spec=starts.at(-1)
    assert.equal(spec.provider,'spawn')
    for(const req of [spec,spec.request]) {
      assert.deepEqual(req.agentOptions,expected)
      assert.equal(Object.hasOwn(req,'agentOptions'),!!expected)
    }
  }
  await start()
  services.subagentModelSelection={defaultRoute(){reads++;return route}}
  await start()
  for(const model of ['one','two']){
    route={provider:'worker',model}
    await start({...route,reasoningEffort:undefined})
  }
  route={provider:'worker',model:''}
  await assert.rejects(startNativeBackground(ctx,parent,task),/默认模型/)
  assert.equal(starts.length,4)
  provider.agentRouteDefaults={provider:'fixed',model:'preset'}
  await start()
  assert.equal(reads,4)
})

test('abort or loss of the original session suppresses late results',async()=>{
  for (const reason of ['abort','replaced','unavailable']) {
    const control=new AbortController(), outcome=Promise.withResolvers()
    const parent={id:'main',session:{header:{}}}
    let active=parent, available=true, created, disposed=0
    const service={
      getProvider:()=>({inheritsParentContext:false}),resolveMaxDepth:()=>1,
      async startActivation({childId}) {
        const agent={id:childId,session:{header:{origin:'subagent',parentSession:parent.id}},ctx:{on(){}}}
        await created({agent})
        return {childId,result:outcome.promise,dispose:async()=>{disposed++}}
      },
    }
    const ctx={
      get:key=>key==='subagents'?service:key==='agents'?{get:()=>active}:undefined,
      get agents(){throw Error('Uninjected service')},
      on(_event,handler){created=handler;return ()=>{created=undefined}},
    }
    const handle=await startNativeBackground(ctx,parent,{
      ...task,signal:control.signal,valid(){if (!available) throw Error('gone');return true},
    })
    assert.equal(created,undefined)
    if (reason==='abort') { control.abort();assert.equal(disposed,1) }
    if (reason==='replaced') active={...parent}
    if (reason==='unavailable') available=false
    outcome.resolve({stopReason:'completed',output:[{type:'text',text:'不能投递的消息'}]})
    assert.deepEqual(await handle.result,{ok:false,text:'原会话或后台任务授权已变更。',files:[]})
    await handle.dispose()
    assert.equal(disposed,1)
  }
})

// The installed development SDK has the older agent driver. Pin the native
// integration to the same split services used by a deployed 0.3 host.
test('native spawn hands off once, keeps approvals, and leaves the parent free', {
  skip:!runtime && 'Set DSH_TEST_RUNTIME to the 0.3 host', timeout:10000,
},async t=>{
  const resolve=createRequire(join(runtime,'package.json')).resolve
  const host=key=>import(pathToFileURL(resolve('@deepseek-ai/'+key)))
  const {Context}=await host('cordis')
  const {LlmAdapter,createUserMessage}=await host('dsh-llm')
  const root=await mkdtemp(join(tmpdir(),'companion-child-'))
  const ctx=new Context(), cleanup=[]
  const blocked=Promise.withResolvers(), release=Promise.withResolvers()
  t.after(async()=>{
    release.resolve()
    try {for (const dispose of cleanup.reverse()) await dispose()}
    finally {await rm(root,{recursive:true,force:true})}
  })
  ctx.provide('workingDirectory',{ensure:async()=>root,set:async()=>{}})
  for (const name of ['dsh-llm','dsh-session-data-persisted','dsh-session-store','dsh-session-projection',
    'dsh-system-prompt','dsh-tools','dsh-agent','dsh-agent-loop','dsh-user-approval',
    'dsh-subagent','dsh-subagent-spawn-in-process','dsh-tool-subagent-control','dsh-tool-registry-native']) {
    const plugin=await host(name)
    const instance=await ctx.plugin(plugin.default??plugin,{})
    cleanup.push(()=>instance.dispose())
  }
  const route={provider:'worker',model:'child-model'}
  const selection=await host('dsh-tool-subagent/model-selection-settings')
  const settings=await ctx.plugin(selection.default,{enabled:true,allowedModels:[route],defaultModel:route})
  cleanup.push(()=>settings.dispose())
  const calls=[], prompts=[], parentReplies=[],catalogues=[]
  let child
  class Local extends LlmAdapter {
    async resolveModel(provider,model){return {id:model,provider,name:model}}
    async *stream(request){
      const expected=request.sessionId==='main'?{provider:'mock',model:'local'}:route
      assert.deepEqual({provider:request.provider,model:request.model},expected)
      catalogues.push({parent:request.sessionId==='main',
        tools:request.tools.map(t=>t.name),context:JSON.stringify([request.system,request.messages])})
      if (request.sessionId!=='main') {
        prompts.push(JSON.stringify(request.messages))
        if (prompts.length===1) {
          for (const [index,name] of ['forecast','approval_needed','send_message','generate_image'].entries()) {
            const args=name==='forecast'?{day:1,city:'A'}:name==='generate_image'?task.pending[0].args:{}
            const block={type:'tool-call',id:'call-'+index,name,arguments:JSON.stringify(args)}
            yield {type:'block-start',index,blockType:'tool-call'}
            yield {type:'tool-call-delta',index,id:block.id,name,argumentsDelta:block.arguments}
            yield {type:'block-end',index,block}
          }
          yield {type:'finish',reason:{kind:'tool-calls'}}
          return
        }
      }
      const text=request.sessionId==='main'?'现在就回复':'天气图已生成。'
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  cleanup.push(ctx.llm.registerAdapter(['mock','worker'],new Local()))
  const dir=join(root,'generated'),image=join(dir,'weather.png'),outside=join(root,'other.png')
  await mkdir(dir)
  await writeFile(outside,'reference')
  const link=join(dir,'link.png')
  await symlink(outside,link)
  cleanup.push(ctx.on('tools/pre-execute',async (exec,next)=>exec.name==='approval_needed'?{kind:'ask'}:next()))
  cleanup.push(ctx.on('session/event',(session,event)=>{
    if(session.id==='main' && event.type==='assistant/message') parentReplies.push(event.data.message.content[0].text)
  }))
  for(const name of ['generate_image','forecast','approval_needed']) {
    cleanup.push(ctx.tools.register({
      name,description:'local fixture',parameters:{type:'object',properties:{},additionalProperties:true},
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
      async execute(_,exec) {
        calls.push(name)
        if(name!=='generate_image') return 'unexpected tool'
        assert.equal(exec.agent,child)
        blocked.resolve()
        await release.promise
        await writeFile(image,'fixture')
        return JSON.stringify({files:[image,outside,link,image].map(path=>({path}))})
      },
    }))
  }
  const parent=await ctx.agents.create({sessionId:'main',agentOptions:{model:'local',provider:'mock'},meta:{cwd:root}})
  cleanup.push(()=>parent.dispose())
  function ask(text){
    parent.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}))
    return parent.agent.whenIdle()
  }
  await ask('这句历史不能进入独立任务')
  const handle=await startNativeBackground(ctx,parent.agent,{...task,onChild:agent=>{child=agent}})
  await Promise.race([blocked.promise,handle.result.then(r=>assert.fail('early termination '+JSON.stringify(r)))])
  assert.equal(handle.childId,child.id)
  assert.equal(child.session.header.parentSession,'main')
  assert.equal(child.session.header.cwd,root)
  assert.equal(parent.agent.status,'idle')
  assert.deepEqual(calls,['generate_image'])
  await ask('新问题')
  assert.deepEqual(parentReplies,['现在就回复','现在就回复'])
  assert.equal(child.status,'running')
  release.resolve()
  assert.deepEqual(await handle.result,{ok:true,text:'天气图已生成。',files:[image]})
  assert.equal(prompts.length,2)
  assert.deepEqual(catalogues.map(c=>c.parent),[true,false,true,false])
  for(const c of catalogues) {
    assert.ok(c.tools.includes('generate_image'))
    assert.equal(c.tools.includes('send_message'),c.parent)
    if(c.parent) assert.doesNotMatch(c.context,/最终输出会自动返回原会话/)
    else {
      assert.match(c.context,/最终输出会自动返回原会话/)
      assert.doesNotMatch(c.context,/When you finish, use send_message/)
    }
  }
  assert.match(prompts[0],/已查询第一天/)
  assert.match(prompts[0],/第二天的天气图/)
  assert.doesNotMatch(prompts.join(''),/这句历史不能|新问题/)
  assert.match(prompts[1],/前台已尝试过此调用/)
  assert.match(prompts[1],/user rejected/)
  await parent.agent.whenIdle()
  assert.equal(parentReplies.length,2)
  assert.equal(ctx.agents.get(child.id),undefined)
})
