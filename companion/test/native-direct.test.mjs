import assert from 'node:assert/strict'
import {EventEmitter,getEventListeners} from 'node:events'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const bundle=await build({
  entryPoints:[fileURLToPath(new URL('../src/native-direct.ts',import.meta.url))],
  platform:'node',format:'esm',packages:'external',bundle:true,write:false,
})
const {nativeDirect}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const text=value=>({type:'text',text:value})
const guest={kind:'share-viewer'}
function fixture(t,respond,channel='qq'){
  const events=new EventEmitter(),abort=new AbortController(),status=[],removed=[]
  const session={id:'sid'},workspace={id:'workspace',sessionIds:[session.id]}
  const registry={archivedSessionIds:[],get:()=>workspace}
  const agent={session,status:'idle',whenIdle:async()=>{},
    inbox:{nextTurn:[],nextStep:[],remove:id=>removed.push(id)}}
  let submitted=0
  const ctx={
    on(key,fn){events.on(key,fn);return ()=>events.off(key,fn)},
    workspaceRegistry:registry,
    sessionController:{
      resolveAgent:async()=>({agent}),
      async prompt(request,signal){
        submitted++
        assert.equal(signal,abort.signal)
        assert.equal(request.sessionId,session.id)
        assert.equal(request.mode,'queue')
        assert.equal(request.requestId,'companions-'+channel+'-'+'a'.repeat(64))
        assert.deepEqual(request.content,[text('来信')])
        let turn=0
        const send=(type,data,surfaceOp='append')=>events.emit('session/event',session,{type,data,surfaceOp})
        const start=()=>send('turn/start',{turn:++turn})
        const message={source:{kind:'user',rpcId:request.requestId},id:'input',content:request.content}
        const claim=(item=message)=>events.emit('agent/inbox/claimed',{agent,turn,message:item})
        const user=(item=message,op)=>send('user/message',item,op)
        const answer=(content=[text('答复')],interrupted=false)=>send('assistant/message',
          {turn,interrupted,message:{source:{kind:'model'},content}})
        const end=(kind='completed')=>send('turn/end',{turn,reason:{kind}})
        const tool=(name,value,isError=false,owner=agent)=>events.emit('tools/result',{agent:owner,name},{value,isError})
        await respond({start,send,message,claim,user,answer,end,agent,abort,registry,tool})
        return {accepted:true}
      },
    },
  }
  const service=nativeDirect(ctx,workspace,{linkedSession:()=>session.id,binding:()=>({id:'partner'})},
    async()=>({session:session.id}))
  t.after(()=>{
    assert.deepEqual(events.eventNames(),[])
    assert.equal(getEventListeners(abort.signal,'abort').length,0)
  })
  const run=()=>service({signal:abort.signal,partner:'partner',channel,digest:'a'.repeat(64),
    text:'来信',guard:()=>{},status:value=>status.push(value)})
  return {run,status,abort,agent,registry,removed,count:()=>submitted}
}

test('only the matching final answer returns, even if a browser turn finishes before prompt resolves',async t=>{
  const f=fixture(t,({start,send,claim,user,answer,end})=>{
    const browser=()=>{
      const input={id:'web',source:{kind:'user',rpcId:'browser'},content:[text('另一轮')]}
      start();claim(input);user(input);answer([text('网页内容')]);end()
    }
    browser()
    start();claim();user()
    for(const [kind,form] of [['time-context','snapshot'],['latest-reminder','snapshot'],['skill-catalog','catalog'],
      ['agent-instructions','instructions'],['skill-invocation','instructions'],['todo-reminder','snapshot']])
      user({source:{kind,form},content:[text('宿主指引')]})
    answer([text('正在查'),{type:'tool-call',name:'weather'}])
    send('approval/asked',{})
    send('approval/decided',{})
    send('tool/result',{text:'内部数据'})
    answer([{type:'reasoning',text:'过程'},text('最终答复')])
    end()
    browser()
  })
  const result=await f.run()
  assert.equal(result.reply,'最终答复')
  assert.ok(f.status.some(value=>value.includes('审批')))
  assert.equal(f.count(),1)
  f.registry.archivedSessionIds.push('sid')
  assert.throws(result.guard,/主会话已变更/)
})

test('a resumed WeChat PTC turn retains its answer across the native program reset reminder',async t=>{
  const f=fixture(t,({start,claim,user,answer,end})=>{
    start();claim();user()
    user({id:'notice',source:{kind:'ptc-mode'},content:[text('PTC reset, private runtime metadata')]})
    user({id:'clock',source:{kind:'time-context',form:'snapshot'},content:[text('clock')]})
    answer([text('已交接')]);end()
  },'wechat')
  assert.equal((await f.run()).reply,'已交接')
})

test('reading an old drawing and echoing its markdown cannot send a path to WeChat',async t=>{
  const f=fixture(t,({start,claim,user,answer,end,tool})=>{
    start();claim();user()
    tool('read_image',{path:'/data/room/generated/old.png'})
    answer([text('第二张来了。\n![旧画](/data/room/generated/old.png)')]);end()
  },'wechat')
  const response=await f.run()
  assert.equal(response.files,undefined)
  assert.doesNotMatch(response.reply,/generated|第二张|旧画|png/)
  assert.match(response.reply,/附件/)
})

for(const reason of ['web','guest','retry','foreign','edited','missing','principal','notice','replaced','ptc-guest','ptc-rpc',
  'cancelled','interrupted','tool-only','reasoning-only','archived','revoked']){
  test('do not relay or repeat a native turn when '+reason,async t=>{
    const f=fixture(t,({start,claim,user,message,answer,end,registry,abort})=>{
      start()
      const source={...message.source}
      if(reason==='foreign')source.rpcId='web'
      if(reason==='guest')source.principal=guest
      if(reason!=='missing')claim({...message,source})
      user({...message,source,...(reason==='edited' && {content:[text('改过了')]})},
        reason==='replaced'?'replace':'append')
      if(reason==='web'||reason==='retry')claim({source:{kind:reason==='web'?'user':'retry'},id:'other'})
      if(reason==='principal')user({source:{kind:'time-context',form:'snapshot',principal:guest}})
      if(reason==='notice')user({source:{kind:'plugin:unknown',form:'notice'}})
      if(reason==='ptc-guest')user({source:{kind:'ptc-mode',principal:guest}})
      if(reason==='ptc-rpc')user({source:{kind:'ptc-mode',rpcId:'browser'}})
      if(reason==='tool-only')answer([text('中间结果'),{type:'tool-call',name:'work'}])
      else if(reason==='reasoning-only')answer([{type:'reasoning',text:'分析'}])
      else answer(undefined,reason==='interrupted')
      if(reason==='archived')registry.archivedSessionIds.push('sid')
      if(reason==='revoked')abort.abort()
      end(reason==='cancelled'?'cancelled':'completed')
    })
    await assert.rejects(f.run())
    assert.equal(f.count(),1)
  })
}

test('simultaneous ready inputs have independent observers on a shared idle agent',async t=>{
  const opened=Promise.withResolvers(),release=Promise.withResolvers()
  let n=0
  const f=fixture(t,async({start,claim,user,answer,end})=>{
    const seq=++n
    start();claim();user()
    if(seq===1){opened.resolve();await release.promise}
    answer([text('回答'+seq)]);end()
  })
  const results=Promise.all([f.run(),f.run()])
  await opened.promise
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(n,1)
  release.resolve()
  assert.deepEqual((await results).map(x=>x.reply),['回答1','回答2'])
})

test('revocation while waiting for a busy web session cancels only the channel wait',async t=>{
  const f=fixture(t,()=>assert.fail('unexpected submission'))
  const waiting=Promise.withResolvers()
  f.agent.status='running'
  f.agent.whenIdle=()=>{waiting.resolve();return new Promise(()=>{})}
  const result=f.run()
  await waiting.promise
  f.abort.abort()
  await assert.rejects(result,{name:'AbortError'})
  assert.equal(f.count(),0)
  assert.deepEqual(f.removed,[])
})

test('withdraw only our unclaimed queue item on disconnect',async t=>{
  const f=fixture(t,({agent,message,abort})=>{
    agent.inbox.nextTurn.push({source:{kind:'user',rpcId:'web'},id:'web'},message)
    abort.abort()
  })
  await assert.rejects(f.run(),{name:'AbortError'})
  assert.deepEqual(f.removed,['input'])
})

test('verified WeChat outputs survive a later browser turn and exclude unrelated receipts and paths',async t=>{
  const root=await mkdtemp(join(tmpdir(),'companion-outputs-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const image=join(root,'generated','fresh.png')
  const doc=join(root,'partner','出行计划.txt')
  const unselected=join(root,'partner','memo.txt')
  const old=join(root,'generated','old.png')
  const secret=join(root,'partner','.companion-references-separate','owner.png')
  const other=join(root,'other','notes.txt')
  for (const file of [image,doc,old,unselected,secret,other]) {
    await mkdir(join(file,'..'),{recursive:true})
    await writeFile(file,'fixture')
  }
  const result=(...paths)=>JSON.stringify({files:paths.map(path=>({path})),diagnosticPath:secret})
  const f=fixture(t,({start,claim,user,answer,end,tool})=>{
    start()
    tool('generate_image',result(old))
    claim();user()
    tool('generate_image',result(old),true)
    tool('generate_image',result(old),false,{})
    tool('run_code',result(old))
    tool('generate_image',result(image,image,secret))
    for (const path of [unselected,doc,secret,other]) tool('write',{path,operation:'create'})
    answer([text('报告 [文件](partner/出行计划.txt) '+other+' '+old)])
    end()
    const msg={id:'later',source:{kind:'user',rpcId:'browser'},content:[text('下一轮')]}
    start();claim(msg);user(msg);tool('generate_image',result(old));answer();end()
  },'wechat')
  f.agent.session.header={cwd:root}
  const turn=await f.run()
  assert.deepEqual(turn.files,[image,doc])
  assert.match(turn.reply,/报告/)
})
