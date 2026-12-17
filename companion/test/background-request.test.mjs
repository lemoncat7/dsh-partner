import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export {checkBackground,mentionsBackground} from './background-request.ts'",
    "export {ownerThread} from './native-group.ts'",
  ].join('\n')},
  bundle:true,platform:'node',format:'esm',packages:'external',write:false,
})
const {checkBackground,mentionsBackground,ownerThread}=await import('data:text/javascript;base64,'+
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const prompt='用后台任务去生成 视频脚本'
const draft='行，交给我。后台跑着，生成好我喊你。'
const failed='还没能确认，这次没启动。'
const task='给小狗写个“飞盘”脚本。\n标题里有 "引号"、反斜线 \\、`小狗` 和 ${片名} 🐶'
const delegate=JSON.stringify({action:'delegate',task})
const mainUsage={inputTokens:7,outputTokens:4,cacheReadTokens:2}
const reviewUsage={inputTokens:5,outputTokens:3,reasoningTokens:1}
const combined={inputTokens:12,outputTokens:7,cacheReadTokens:2,reasoningTokens:1}
const finish=kind=>({type:'finish',reason:{kind}})
const text=(value,usage=mainUsage)=>[
  {type:'block-start',index:0,blockType:'text'},
  {type:'text-delta',index:0,text:value},
  {type:'block-end',index:0,block:{type:'text',text:value}},
  {type:'usage',usage},finish('stop'),
]
const room={group:{fromOwner:true},entry:{name:'小雨'}}
const peer='群友2'
const attention=rows=>({
  peer,context:['当前发言者：'+peer,...rows.map(row=>row[1])],
  timeline:rows.map(([actor,,target,kind='member'],at)=>({actor,target,kind,at})),
})

function fixture({tools=['companions_background'],source=text(draft),review=text(delegate,reviewUsage),
    request={},onReview}={}) {
  const calls=[],output=[]
  const llm={async *stream(options){
    calls.push(options)
    onReview?.()
    yield* review
  }}
  const options={provider:'local',model:'rain',reasoningEffort:'low',tools:tools.map(name=>({name})),
    sessionId:'private-session',system:'私人设定',messages:[{role:'user',content:[{type:'text',text:'私聊记录'}]}]}
  const stream=checkBackground(source,llm,options,{
    prompt,recent:[],active:false,signal:new AbortController().signal,
    valid:()=>true,failed:async()=>failed,...request,
  })
  return {calls,output,async run(){for await(const part of stream)output.push(part)}}
}

function reviewInput({messages}){
  assert.equal(messages.length,1)
  assert.equal(messages[0].role,'user')
  const {content}=messages[0]
  assert.equal(content.length,1)
  assert.equal(content[0].type,'text')
  return JSON.parse(content[0].text)
}

test('background wording only enables a review, including traditional and full-width input',()=>{
  for(const value of [prompt,'後台','後臺','Ｂａｃｋｇｒｏｕｎｄ'])assert.equal(mentionsBackground(value),true)
  assert.equal(mentionsBackground('给我写一个脚本'),false)
})

for(const name of ['companions_background','run_code']){
  test(name+' emits a single host tool step, with quoted task data and no draft',async()=>{
    const recent=ownerThread({...room,attention:attention([
      [peer,'小狗叼着蓝色飞盘。','mention'],['群友1','群友2对伙伴：写一段小猫脚本。'],
      [peer,'可以在草地上拍。',undefined,'self'],
    ])})
    const {calls,output,run}=fixture({tools:[name],request:{recent}})
    await run()
    assert.equal(calls.length,1)
    const [req]=calls
    assert.equal(req.provider,'local')
    assert.equal(req.model,'rain')
    assert.equal(req.reasoningEffort,'low')
    assert.equal(req.sessionId,undefined)
    assert.deepEqual(req.tools,[])
    assert.doesNotMatch(JSON.stringify(req),/私聊记录|私人设定|小猫|后台跑着/)
    assert.deepEqual(reviewInput(req),{
      本轮原话:prompt,本渠道有执行中的任务:false,同一人近期对话:['小狗叼着蓝色飞盘。','可以在草地上拍。'],
    })
    const block=output[2].block
    assert.equal(block.type,'tool-call')
    assert.equal(block.name,name)
    assert.ok(block.id)
    const args=JSON.parse(block.arguments)
    if(name==='run_code'){
      assert.equal(args.code,'inspect(await tools.companions_background('+JSON.stringify({task})+'))')
    }else assert.deepEqual(args,{task})
    assert.deepEqual(output,[
      {type:'block-start',index:0,blockType:'tool-call'},
      {type:'tool-call-delta',index:0,id:block.id,name,argumentsDelta:block.arguments},
      {type:'block-end',index:0,block},{type:'usage',usage:combined},finish('tool-calls'),
    ])
  })
}

test('keep preserves the original answer and sends only bounded, shareable context to review',async()=>{
  const recent=['旧话题','前一件事','不要记录这句','甲'.repeat(601),'password=example','保密','上一句']
  const question='刚才真的在后台跑吗？'
  const source=text('还在写呢。')
  const review=text('{"action":"keep"}',reviewUsage)
  const {calls,output,run}=fixture({source,review,request:{prompt:question,recent,active:true}})
  await run()
  assert.deepEqual(output,text('还在写呢。',combined))
  assert.equal(calls.length,1)
  assert.deepEqual(reviewInput(calls[0]),{
    本轮原话:question,本渠道有执行中的任务:true,同一人近期对话:['前一件事','上一句'],
  })
})

test('existing tool calls, incomplete answers, provider errors and unavailable tools pass through untouched',async()=>{
  const block={type:'tool-call',id:'existing',name:'skill',arguments:'{}'}
  const call=[
    {type:'block-start',index:1,blockType:'tool-call'},
    {type:'tool-call-delta',index:1,id:block.id,name:block.name,argumentsDelta:block.arguments},
    {type:'block-end',index:1,block},
  ]
  const partial=text('我先看看。').slice(0,-1)
  for(const {source,tools} of [
    {source:[...partial,...call,finish('tool-calls')]},
    {source:[...partial,call[1],finish('stop')]},
    {source:[...partial,call[2],finish('stop')]},
    {source:partial},{source:text('  ')},{source:[...partial,finish('error')]},
    {source:text(draft),tools:['skill']},
  ]){
    const {output,calls,run}=fixture({source,tools})
    await run()
    assert.deepEqual(output,source)
    assert.deepEqual(calls,[])
  }
})

test('unconfirmed review never emits a tool or releases the claim that work started',async()=>{
  for(const review of [
    text('不是 JSON'),text('{"action":"keep","task":"不应执行"}'),text('{"action":"delegate","task":" "}'),
    text('{"action":"delegate","task":"password=example"}'),text('{"action":"delegate","task":"写作","extra":1}'),
    text(delegate).slice(0,-1),[finish('error')],[{type:'block-start',index:0,blockType:'tool-call'}],
  ]){
    const {output,calls,run}=fixture({review})
    await run()
    assert.equal(calls.length,1)
    assert.deepEqual(output.filter(c=>c.type!=='usage'),text(failed).filter(c=>c.type!=='usage'))
  }
})

test('a provisional delegate replaced by a final keep never triggers a task',async()=>{
  const review=text('{"action":"keep"}',reviewUsage)
  review[1].text=delegate
  const {output,run}=fixture({source:text('好，先不做。'),review,request:{prompt:'别用后台了。'}})
  await run()
  assert.deepEqual(output,text('好，先不做。',combined))
})

test('revocation before or during review prevents all output, even on the failure path',async()=>{
  for(const when of ['before','during','invalid','abort']){
    let valid=when!=='before'
    const controller=new AbortController()
    const {output,calls,run}=fixture({
      request:{valid:()=>valid,signal:controller.signal},
      review:text(when==='invalid'?'bad':delegate),
      onReview(){if(when==='abort')controller.abort(Error('已撤销'));else valid=false},
    })
    await assert.rejects(run,when==='abort'?/已撤销/:/原会话已改变/)
    assert.equal(calls.length,when==='before'?0:1)
    assert.deepEqual(output,[])
  }
})

test('revocation while composing the failure reply also prevents a stale session message',async()=>{
  for(const abort of [false,true]){
    const controller=new AbortController()
    let valid=true
    const {output,calls,run}=fixture({review:text('bad'),request:{
      signal:controller.signal,valid:()=>valid,
      async failed(){
        if(abort)controller.abort(Error('已撤销'))
        else valid=false
        return failed
      },
    }})
    await assert.rejects(run,abort?/已撤销/:/原会话已改变/)
    assert.equal(calls.length,1)
    assert.deepEqual(output,[])
  }
})

test('only the aligned owner thread is retained, stopping at a change of addressee',()=>{
  for(const target of ['other','unknown']){
    const frame=attention([
      [peer,'旧的讨论'],[peer,'转向他人',target],[peer,'新的话题'],['群友1','插话','other'],
      [peer,'回答新话题',undefined,'self'],['群友1','别人的回答',undefined,'self'],
    ])
    assert.deepEqual(ownerThread({...room,attention:frame}),['新的话题','回答新话题'])
  }
  const rows=Array.from({length:8},(_,i)=>[peer,'话题'+i])
  assert.deepEqual(ownerThread({...room,attention:attention(rows)}),rows.slice(-6).map(row=>row[1]))
})

test('guest, relay and malformed metadata cannot fall back to older owner turns',()=>{
  const follow={prompt:'之前的请求',reply:'之前的回答'}
  const recentGroup=[{name:'别的同伴',...follow},{name:'小雨',prompt:'刚才的话',reply:'刚才的回答'}]
  const frame=attention([[peer,'当前内容']])
  const input={...room,follow,recentGroup,attention:frame}
  for(const props of [
    {group:{fromOwner:false}},{group:undefined},{previous:{name:'别人',text:'接力'}},
    {attention:{...frame,peer:undefined}},{attention:{...frame,timeline:[]}},
    {attention:{...frame,timeline:undefined}},
  ])assert.deepEqual(ownerThread({...input,...props}),[])
  assert.deepEqual(ownerThread({...room,follow,recentGroup}),[follow.prompt,follow.reply])
  assert.deepEqual(ownerThread({...room,recentGroup}),['刚才的话','刚才的回答'])
})
