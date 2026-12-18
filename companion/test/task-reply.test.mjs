import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export * from './task-reply.ts'",
    "export {taskUpdates} from './task-input.ts'",
    "export {previousWechat} from './channel-runtime/wechat-resend.ts'",
  ].join('\n')},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {taskReply,attachmentReply,directAttachmentText,taskUpdates,previousWechat}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const prompt='给我看看刚才的成果'
const persona='你是小雨，称对方小舟。\nAnima Brain\n{"mood":0.45,"response_style":"调皮一点"}'
const line='小舟，猜猜我给你带来了什么？'
const raw='[TRACE] 后台草稿中的私密内容\n[DEBUG] 工具回执\n[打开](</workspace/generated/秘密.pdf>)'
const signal=()=>new AbortController().signal
function mock(answer=line,overrides={}) {
  const requests=[]
  const voice={
    selection:{provider:'mock',model:'rain'},persona:()=>persona,prompt,image:false,
    address:'小舟',target:'wechat',allowed:()=>true,...overrides,
    llm:{async *stream(req){
      requests.push(req)
      yield {type:'text-delta',index:0,text:'未定稿的中间消息'}
      if (answer instanceof Error) throw answer
      yield {type:'block-end',index:0,block:{type:'text',text:answer}}
      yield {type:'finish',reason:{kind:'stop'}}
    }},
  }
  const read=()=>{
    assert.equal(requests.length,1)
    const [req]=requests
    assert.equal(req.sessionId,undefined)
    assert.equal(req.provider,'mock')
    assert.equal(req.model,'rain')
    assert.deepEqual(req.tools,[])
    assert.equal(req.messages.length,1)
    assert.equal(req.messages[0].role,'user')
    assert.equal(req.messages[0].content.length,1)
    assert.equal(req.messages[0].content[0].type,'text')
    return {system:req.system,data:JSON.parse(req.messages[0].content[0].text)}
  }
  return {voice,requests,read}
}

test('a live handoff answers an accepted request without reopening the brief or inventing progress',async()=>{
  for (const [prompt,image,answer] of [
    ['画个图给我看看',true,'等着瞧。'],
    ['帮我整理这些资料',false,'行，给我点时间。'],
  ]) {
    const {voice,read}=mock(answer,{prompt,image})
    assert.equal(await taskReply(voice,signal(),'accepted'),answer)
    const {system,data}=read()
    assert.ok(system.includes(persona))
    assert.match(system,/同伴前台回应 · 已接手/)
    assert.doesNotMatch(system,/不能调用工具|执行由后台负责/)
    assert.doesNotMatch(system,/未能执行|完成交付|已核实附件/)
    assert.deepEqual(data,{原话:prompt,...(image && {事项:'画图'}),
      执行回执:{执行方:'后台任务',状态:'已接手',结果:'另行返回'}})
  }
})

test('a missing outcome never authorizes a handoff reply',async()=>{
  const {voice,requests}=mock()
  await assert.rejects(taskReply(voice,signal()),/缺少后台任务回执/)
  assert.equal(requests.length,0)
})

test('delivery prioritizes the requested outcome without dropping requested process evidence',async()=>{
  const result={ok:true,files:['generated/草图.png'],text:'重试两次后成功。'}
  for (const [prompt,answer] of [
    ['画个图给我看看','喏。'],
    ['画好以后告诉我重试了几回','重试了两回。'],
  ]) {
    const {voice,read}=mock(answer,{prompt,image:true})
    assert.equal(await taskReply(voice,signal(),result),answer)
    const {system,data}=read()
    assert.match(system,/同伴前台回应 · 完成交付/)
    assert.match(system,/除非对方询问或影响结果/)
    assert.doesNotMatch(system,/尚无结果|结果另行反馈/)
    assert.deepEqual(data,{原话:prompt,事项:'画图',已核实附件:1,类型:'图片',结果要点:result.text})
  }
})

test('an unconfirmed startup does not receive the successful handoff instructions',async()=>{
  const reason='未能确认后台任务是否启动。'
  const answer='我还没法确定这次有没有开始。'
  const {voice,read}=mock(answer)
  assert.equal(await taskReply(voice,signal(),{ok:false,stage:'启动未确认',text:reason,files:[]}),answer)
  const {system,data}=read()
  assert.match(system,/同伴前台回应 · 启动未确认/)
  assert.match(system,/无法核实/)
  assert.doesNotMatch(system,/已接手|执行由后台负责|结果另行反馈|完成交付/)
  assert.deepEqual(data,{原话:prompt,结果要点:reason,执行回执:{执行方:'后台任务',状态:'启动未确认'}})
})

for (const [kind,extensions] of [
  ['图片',['PNG','jpg','webp','gif']],['文档',['md','PDF','docx','xlsx','ppt','csv','json','txt']],
  ['视频',['mp4','webm','mov']],['音频',['mp3','wav','ogg','opus','m4a','flac']],
  ['压缩包',['zip']],['文件',['other']],['混合附件',['png','pdf','mp4']],['混合附件',['wav','md']],
]) {
  test('verified '+extensions.join(', ')+' share a single in-character delivery without the draft or filenames',async()=>{
    const files=extensions.map(ext=>'/workspace/generated/秘密.'+ext)
    const {voice,read}=mock(line,{image:extensions.includes('png') || kind==='图片'})
    assert.equal(await taskReply(voice,signal(),{ok:true,text:raw,files}),line)
    const {system,data}=read()
    assert.ok(system.includes(persona))
    assert.match(system,/同伴前台回应 · 完成交付/)
    assert.match(system,/正文/)
    assert.doesNotMatch(system,/秘密|workspace|generated|后台草稿|工具回执/)
    assert.deepEqual(data,{原话:prompt,...(kind==='图片'&&{事项:'画图'}),已核实附件:files.length,类型:kind})
  })
}

test('direct and deferred deliveries use the same request and strip old links from the prompt and context',async()=>{
  const files=Object.freeze(['/workspace/generated/秘密.txt'])
  const options={prompt:'再发下 秘密.txt',persona:()=>persona+'\n[旧链接](sandbox:/workspace/generated/秘密.txt)'}
  const first=mock(line,options),second=mock(line,options)
  assert.equal(await attachmentReply(first.voice,signal(),files),line)
  assert.equal(await taskReply(second.voice,signal(),{ok:true,text:raw,files}),line)
  assert.deepEqual(first.read(),second.read())
  assert.deepEqual(first.read().data,{已核实附件:1,类型:'文档'})
  assert.ok(first.read().system.includes(persona))
  assert.doesNotMatch(first.read().system,/秘密|旧链接|workspace|generated/)
})

test('unsafe or interrupted model output preserves only verified system status',async()=>{
  for (const answer of [
    '看秘密.txt','[文件](sandbox:/workspace/generated/秘密.txt)','https://example.invalid',
    '看一下 example.com','[DEBUG] 最后一条工具回执','文件路径 D:\\临时\\结果.docx','[CQ:image,file=1]',
    '最末'+ '行'.repeat(16000),new Error('服务内部诊断'),
  ]) {
    const {voice,read}=mock(answer)
    const reply=await taskReply(voice,signal(),{ok:true,text:'后台交付原文',files:['/workspace/generated/秘密.txt']})
    assert.equal(reply,'【DSH 状态】已核实 1 份附件，暂未生成文字回复。')
    assert.equal(read().data.结果要点,'后台交付原文')
  }
})

test('a companion can speak naturally across two sentences when the file is ready',async()=>{
  const spoken='小舟，画好啦！\n\n你看看，合不合心意？'
  const {voice}=mock(spoken)
  assert.equal(await taskReply(voice,signal(),{ok:true,text:raw,files:['/workspace/generated/秘密.png']}),spoken)
})

test('an explicit request for an explanation retains evidence with a file, without exposing worker paths',async()=>{
  const spoken='周六更适合出发，降雨概率低。\n\n周日可能有阵雨，骑行的话得带雨衣。\n我把逐时天气也整理好了。'
  const {voice,read}=mock(spoken,{prompt:'做一份天气表，再解释一下周末哪天适合出发。'})
  const text='周六预计天晴。周日午后有阵雨。\n[DEBUG] 天气接口\nATTACHMENT: generated/天气表.csv'
  assert.equal(await taskReply(voice,signal(),{ok:true,text,files:['/workspace/generated/天气表.csv']}),spoken)
  const {data}=read()
  assert.equal(data.类型,'文档')
  assert.equal(data.结果要点,'周六预计天晴。周日午后有阵雨。')
})

test('private names and links stay out of group deliveries, text-only channels point to DSH',async()=>{
  const files=['/workspace/generated/秘密.pdf']
  const group=mock('小舟，给你看看。',{target:'group',persona:()=>'公开天气播报员',allowed:text=>!text.includes('小舟')})
  const publicLine=await attachmentReply(group.voice,signal(),files)
  assert.doesNotMatch(publicLine,/小舟|秘密/)
  assert.match(publicLine,/^【DSH 状态】/)
  assert.match(group.read().system,/不能在群里发送/)
  const text=mock(new Error('故障'),{target:'text'})
  assert.match(await attachmentReply(text.voice,signal(),files),/DSH/)
  assert.match(text.read().system,/DSH 主会话查看文件/)
})

test('no files means a regular report, not an attachment acknowledgement',async()=>{
  const answer='周三得带把伞。\n周六应该能去散步。'
  const {voice,read}=mock(answer)
  assert.equal(await taskReply(voice,signal(),{ok:true,text:'[debug] 内部日志\n周三有雨，周六晴。',files:[]}),answer)
  assert.deepEqual(read().data,{原话:prompt,结果要点:'周三有雨，周六晴。',结果节选:true})
  const failed=mock('这一步还得等你审批。')
  const reason='需要审批，尚未执行。'
  assert.equal(await taskReply(failed.voice,signal(),{ok:false,text:reason,files:[]}),'这一步还得等你审批。')
  assert.deepEqual(failed.read().data,{原话:prompt,结果要点:reason})
  assert.match(failed.read().system,/未能执行/)
})

test('no empty or cancelled direct delivery starts a model request',async()=>{
  const {voice,requests}=mock()
  await assert.rejects(attachmentReply(voice,signal(),[]),/已核实/)
  await assert.rejects(attachmentReply(voice,AbortSignal.abort(),['a.pdf']),{name:'AbortError'})
  assert.equal(requests.length,0)
})

test('an identical numeric answer is valid, and straight answers keep the original paragraphs',async()=>{
  for (const text of ['123','周一\n周二\n周三','已完成 1/2，剩余两件。','这次详细说明。\n\n'+'甲'.repeat(4200)]) {
    const {voice,read}=mock(text,{prompt:'按我的要求直接贴出结果'})
    assert.equal(await taskReply(voice,signal(),{ok:true,text,files:[]}),text)
    assert.equal(read().data.结果要点,text)
  }
})

test('an attachment cannot hide requested copy or later same-task instructions',async()=>{
  const text='完成 3/5，剩余 2 项。\n\n周一\n周二\n周三'
  const {voice,read}=mock(text,{prompt:'做一份周报，正文也贴出来',followups:[{本人:'先写整体进展。',同伴:'秘密.pdf'},{本人:'秘密.pdf'}]})
  const result={ok:true,text:text+'\nATTACHMENT: generated/秘密.pdf',files:['generated/秘密.pdf']}
  assert.equal(await taskReply(voice,signal(),result),text)
  assert.deepEqual(read().data,{原话:voice.prompt,期间对话:[{本人:'先写整体进展。'}],已核实附件:1,类型:'文档',结果要点:text,结果节选:true})
})

test('replaying a text response never announces a file; public contexts cannot include recent private turns',async()=>{
  const answer='周六先去公园。'
  const direct=mock(answer,{previous:answer,prompt:'再发一次'})
  const result={ok:true,text:'',files:[]}
  assert.equal(await taskReply(direct.voice,signal(),result),answer)
  assert.deepEqual(direct.read().data,{原话:'再发一次',上次答复:answer})
  const group=mock(answer,{target:'group',followups:[{本人:'私聊内容',同伴:'私下回答'}],previous:answer})
  assert.equal(await taskReply(group.voice,signal(),result),answer)
  assert.deepEqual(group.read().data,{原话:prompt})
})

test('each task reply reports usage once and keeps valid prose intact',async()=>{
  const usage={inputTokens:31,outputTokens:12,totalTokens:43},captured=[]
  const {voice}=mock(line,{onUsage:value=>captured.push(value)})
  const stream=voice.llm.stream
  voice.llm.stream=async function*(req) {
    for await(const part of stream(req)) {
      if (part.type==='finish') yield {type:'usage',usage}
      yield part
    }
  }
  assert.equal(await taskReply(voice,signal(),'accepted'),line)
  assert.deepEqual(captured,[usage])
})

test('direct WeChat attachments keep natural text and permit a file without a caption',()=>{
  const files=['generated/秘密.pdf']
  assert.equal(directAttachmentText('给你。\n\n正文如下\nATTACHMENT:',files),'给你。\n\n正文如下')
  assert.equal(directAttachmentText('ATTACHMENT:\ngenerated/秘密.pdf\n[DEBUG] 任务流程',files),'')
  assert.equal(directAttachmentText('第一步\n第二步\n第三步',files),'第一步\n第二步\n第三步')
})

const content=text=>[{type:'text',text}]
const user=(id,text,channel='wechat')=>({role:'user',id,content:content(text),
  source:{kind:'user',rpcId:'companions-'+channel+'-'+id.repeat(64)}})
const said=text=>({role:'assistant',source:{kind:'model'},content:content(text)})
const clock={role:'user',source:{kind:'time-context',form:'snapshot'},content:content('宿主时间')}
const start=user('a','做周报'),ack=said('好的'),extra=user('b','正文也给我一份'),end=said('周报整理好了。')
const notice={role:'user',content:content('已备好 1 份文档'),
  source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',taskOrigin:start.id,summary:'已备好 1 份文档'}}
const again=user('c','再发一次')
const guest={...extra,source:{...extra.source,principal:{kind:'share-viewer'}}}
const tool={role:'assistant',source:{kind:'model'},content:[{type:'tool-call',name:'write'}]}

test('only identified same-channel updates are passed to the originating completion',()=>{
  const request=start.source.rpcId
  const valid=[start,ack,extra,clock,said('嗯'),notice]
  assert.deepEqual(taskUpdates(valid,start.id,request,digests=>{
    assert.deepEqual(digests,['b'.repeat(64)])
    return true
  }),[{本人:'正文也给我一份',同伴:'嗯'}])
  assert.deepEqual(taskUpdates(valid,start.id,request,()=>false),[])
  assert.deepEqual(taskUpdates(valid,start.id,undefined,()=>true),[])
  assert.deepEqual(taskUpdates(valid.slice(0,-1),start.id,request,()=>true),[])
  for (const invalid of [guest,user('b','无关对话','qq'),user('b','这句话不要记录'),tool,
      {...notice,source:{...notice.source,taskOrigin:'other'}}]) {
    assert.deepEqual(taskUpdates([start,ack,extra,invalid,notice],start.id,request,()=>true),[])
  }
})

test('delivery keeps the latest four exchanges, never an ack, tool draft, private path or reasoning',()=>{
  const request=start.source.rpcId
  const turns=['b','c','d','e','f'].flatMap(id=>[user(id,'追问'+id),said('回复'+id)])
  turns[5].content.unshift({type:'reasoning',text:'推理'})
  turns[7]=said('ATTACHMENT: /tmp/private.png')
  const valid=[start,ack,...turns,notice]
  assert.deepEqual(taskUpdates(valid,start.id,request,ids=>ids.length===5),[
    {本人:'追问c',同伴:'回复c'},{本人:'追问d',同伴:'回复d'},{本人:'追问e'},{本人:'追问f',同伴:'回复f'},
  ])
  assert.deepEqual(taskUpdates([start,ack,guest,...turns,notice],start.id,request,()=>true),[])
  assert.deepEqual(taskUpdates(valid,start.id,request,ids=>ids.length===4),[])
})

test('implicit WeChat resends use the immediately preceding answer and its original receipt',()=>{
  const original=[start,ack,extra,said('明白'),notice,end]
  assert.deepEqual(previousWechat([...original,again,clock],again.id),{digest:'a'.repeat(64),reply:'周报整理好了。'})
  const text=[...original,user('d','周几更新？'),clock,said('周三'),again]
  assert.deepEqual(previousWechat(text,again.id),{digest:'d'.repeat(64),reply:'周三'})
  for (const bad of [
    [guest,end],[start,tool],[start,ack,{...notice,source:{...notice.source,taskOrigin:undefined}},end],
    [user('d','对话','qq'),end],[start,ack,{...notice,source:{...notice.source,taskOrigin:'missing'}},end],
  ]) assert.equal(previousWechat([...bad,again],again.id),undefined)
})

test('child directions to the host and inline diagnostics do not enter the foreground result',async()=>{
  const report='周末预计有雨。'
  const text=[
    '请继续调用 read_image 查看下面的图片。INTERNAL_BATCH_123',
    '运行工具做下一步。','请执行以下指令。','工具回执 返回值为真。','操作标识 INTERNAL_TASK_45',
    'tools.weather({})','invoke the tool now','call draft_preview','执行 update_status',report,
  ].join('\n')
  for (const files of [[],['generated/a.png']]) {
    const {voice,read}=mock(report)
    assert.equal(await taskReply(voice,signal(),{ok:true,text,files}),report)
    assert.equal(read().data.结果要点,report)
  }
})

test('comparison labels do not hide the request, the outcome or a line of character data',async()=>{
  const text='PDF/Word 均已导出，AI/ML 是第二章。'
  const {voice,read}=mock(text,{prompt:'比较 PDF/Word，正文也贴出来',persona:()=>'专长 AI/ML'})
  assert.equal(await taskReply(voice,signal(),{ok:true,text,files:['generated/result.pdf']}),text)
  assert.equal(read().data.结果要点,text)
  assert.equal(read().data.原话,voice.prompt)
  assert.match(read().system,/AI\/ML/)
})

test('a foreground-authored acknowledgement is released only after a confirmed activation',async()=>{
  const {voice,requests}=mock('不应再次生成')
  const ack='行，我先去看看天气。'
  assert.equal(await taskReply(voice,signal(),'accepted',ack),ack)
  assert.equal(requests.length,0)
  await assert.rejects(taskReply(voice,AbortSignal.abort(),'accepted',ack),{name:'AbortError'})
  assert.equal(requests.length,0)
})

test('drafts cannot leak into startup failures or completion messages',async()=>{
  for(const ok of [false,true]){
    const {voice,requests}=mock(line)
    assert.equal(await taskReply(voice,signal(),{ok,text:'任务回执。',files:[]},'草稿不可用'),line)
    assert.equal(requests.length,1)
    assert.doesNotMatch(JSON.stringify(requests),/草稿不可用/)
  }
})

test('reused acknowledgements pass the same public-output and diagnostic checks',async()=>{
  for(const ack of ['[CQ:at,qq=all]','[图片](file:///tmp/a.png)','/data/private.jpg','内部口令','a'.repeat(241)]){
    const {voice,requests}=mock(line,{target:'group',allowed:t=>!t.includes('内部口令')})
    assert.equal(await taskReply(voice,signal(),'accepted',ack),line)
    assert.equal(requests.length,1)
    assert.equal(JSON.stringify(requests).includes(ack),false)
  }
})

test('a malformed channel id and a group event cannot be used as a local follow-up',()=>{
  const message=(id,rpcId)=>({role:'user',id,source:{kind:'user',...(rpcId&&{rpcId})},content:[{type:'text',text:'请补充一下'}]})
  const response={role:'assistant',content:[{type:'text',text:'好的'}]}
  const receipt={role:'user',source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',taskOrigin:'old'},content:[]}
  for(const rpc of ['companions-qq','companions-qq-group-'+'b'.repeat(64),'companions-foo-'+'b'.repeat(64)]){
    assert.deepEqual(taskUpdates([message('old'),response,message('later',rpc),receipt],'old'),[])
    assert.deepEqual(taskUpdates([message('old',rpc),response,message('later'),receipt],'old'),[])
  }
})
