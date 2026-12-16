import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {Roster} from './roster.ts'; export {Channels} from './channels.ts'; export {ChannelDeliveryError} from './channel-files.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,Channels,ChannelDeliveryError}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const partner='new-channel-runtime',owner='222222',groupId='333333'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAHJ5V84AAAAASUVORK5CYII=', 'base64')
const first={id:'one',text:'给我画张新的',context:'context-1'}
const second={id:'two',text:'早安',context:'context-2'}
const task=()=>{const job=Promise.withResolvers();void job.promise.catch(()=>{});return job}
const ack=job=>({reply:'转到后台了。',completion:job.promise})

// Use a real roster and channel supervisor. Only the transport and the DSH
// turns are simulated, with a new workspace and inbox for each case.
async function fixture(t,{channel='wechat',messages=[first],answers,fail,onSend}){
  const root=await mkdtemp(join(tmpdir(),'companions-runtime-'))
  const image=join(root,'generated','春雨 (1).png'),note=join(root,partner,'笔记.txt')
  await mkdir(join(root,'generated'))
  await mkdir(join(root,partner))
  await writeFile(image,png)
  await writeFile(note,'内容')
  const roster=new Roster(':memory:')
  roster.change('save',{entry:{id:partner,name:'清风',group:'male'},identity:{address:'专属昵称'},creating:true},'test')
  roster.finishChat(partner,'session-owned','test')
  const config={channel,partner,key:'link-00000000-0000-0000-0000-000000000001',senderId:owner,accountId:'111111',
    enabled:true,allowDirect:true,nativeDirect:true,version:1,baseUrl:'https://invalid.test',targetId:'',
    groups:[groupId],attentionGroups:[groupId],communityGroups:[groupId]}
  roster.channels.save(config)
  const ctx={get:key=>key==='credentials'?{readRecord:async()=>({kind:'grant',payload:{...config,token:'mock'}})}:{}}
  const attempts=[],reserved=[],calls=[]
  let open=true,polled=false
  const transport={
    async validate(){return config.accountId},
    async poll(_,signal){
      if(polled){await once(signal,'abort');throw Error('closed')}
      polled=true
      return {cursor:'seen',messages:messages.map(event=>Object.freeze({receivedAt:Date.now(),senderId:owner,...event}))}
    },
    reserveCompletion(event){
      assert.ok(!attempts.some(call=>call.event===event))
      const target=Object.freeze({...event})
      reserved.push(target)
      return target
    },
    async send(event,text,signal,guard,next,segmented,files=[]){
      signal.throwIfAborted()
      guard()
      const data=await Promise.all(files.map(({path})=>readFile(path)))
      attempts.push({event,text,files,data,next})
      await onSend?.(text)
      if(fail)throw fail
    },
    close(){},
  }
  const native=async job=>{
    const index=calls.length
    calls.push(job)
    const guard=()=>{job.guard();if(!open)throw Error('archived')}
    return {guard,...answers({image,note,root})[index]}
  }
  const service=new Channels(ctx,roster,{createTransport:()=>transport},root,undefined,undefined,undefined,native,native)
  t.after(async()=>{service.close();roster.close();await rm(root,{recursive:true,force:true})})
  service.start()
  const runtime=[...service.live.values()][0]
  const idle=async count=>t.waitFor(()=>{assert.equal(attempts.length,count);assert.ok(!runtime.serving)})
  return {service,config,roster,attempts,reserved,calls,runtime,idle,image,note,archive(){open=false}}
}

test('WeChat sends only native outputs, removes their links and permits a photo-only reply',async t=>{
  const {idle,attempts,calls}=await fixture(t,{messages:[first,first,second],answers:({image,note})=>[
    {reply:'画好了！\n![查看](<sandbox:'+encodeURI(image)+'>)\n[文档](<'+note+'>)\n`generated/春雨 (1).png`',files:[image,note]},
    {reply:'![照片](generated/春雨 (1).png)',files:[image]},
  ]})
  await idle(2)
  assert.equal(calls.length,2)
  assert.deepEqual(attempts.map(call=>call.text),['画好了！',''])
  assert.deepEqual(attempts[0].data,[png,Buffer.from('内容')])
  assert.deepEqual(attempts[1].data,[png])
  assert.deepEqual(attempts[0].files.map(f=>f.kind),['image','file'])
  for(const {files} of attempts)for(const file of files)await assert.rejects(readFile(file.path),{code:'ENOENT'})
})

test('a partial WeChat send reports confirmed progress without repeating the turn or any part',async t=>{
  const fail=new ChannelDeliveryError('文字已送达，已确认 1 个附件，其余未确认，未自动重发。',1,1)
  const {idle,runtime,calls}=await fixture(t,{messages:[first,first],fail,
    answers:({image,note})=>[{reply:'画好了',files:[image,note]}]})
  await idle(1)
  assert.equal(calls.length,1)
  assert.equal(runtime.state.message,fail.message)
})

test('the same owner can explicitly request a verified photo again without overwriting the original mixed batch',async t=>{
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
  const {idle,attempts,roster,config}=await fixture(t,{messages:[first,{...second,text:'把刚才那张图片再发给我'}],
    answers:({image,note})=>[{reply:'给你看看。',files:[image,note]},
      {reply:'再给你看一次。',files:['generated/春雨 (1).png'],resendHashes:[hash(png)]}]})
  await idle(2)
  assert.deepEqual(attempts.map(a=>a.data),[[png,Buffer.from('内容')],[png]])
  assert.deepEqual(roster.channels.lastFiles(config,'session-owned'),[
    {path:'generated/春雨 (1).png',hash:hash(png)},{path:partner+'/笔记.txt',hash:hash('内容')}])
})

test('a replaced attachment is rejected before the first text bubble on explicit resend',async t=>{
  const {runtime,attempts}=await fixture(t,{answers:({image,note})=>[
    {reply:'看这里',files:[image,note],resendHashes:[createHash('sha256').update(png).digest('hex'),'a'.repeat(64)]}]})
  await t.waitFor(()=>assert.match(runtime.state.message,/附件已经变化/))
  assert.deepEqual(attempts,[])
})

test('an unreadable attachment never exposes a file path or sends a misleading success',async t=>{
  const {runtime,attempts}=await fixture(t,{answers:({root})=>[{reply:'文件已发',files:[join(root,'missing.txt')]}]})
  await t.waitFor(()=>assert.match(runtime.state.message,/附件不可用/))
  assert.doesNotMatch(runtime.state.message,/missing/)
  assert.deepEqual(attempts,[])
})

test('two completed tasks cannot split a WeChat reply from its uploading attachment',async t=>{
  const one=task(),two=task(),upload=task()
  t.after(()=>upload.resolve())
  const {idle,attempts,image,note}=await fixture(t,{messages:[first,second],answers:()=>[ack(one),ack(two)],
    onSend:text=>text==='第一件'?upload.promise:undefined})
  await idle(2)
  one.resolve({reply:'第一件',files:[image]})
  await idle(3)
  two.resolve({reply:'第二件',files:[note]})
  await tick()
  assert.equal(attempts.length,3)
  upload.resolve()
  await idle(4)
  assert.deepEqual(attempts.slice(2).map(a=>[a.event.context,a.text,a.data]),[
    [first.context,'第一件',[png]],[second.context,'第二件',[Buffer.from('内容')]],
  ])
})

test('a pending background task releases the lane and sends to its own original WeChat context',async t=>{
  const job=task()
  const {idle,attempts,reserved,image}=await fixture(t,{messages:[first,second],answers:()=>[ack(job),{reply:'早！'}]})
  await idle(2)
  assert.equal(reserved.length,1)
  job.resolve({reply:'看这里\n'+image,files:[image]})
  await idle(3)
  assert.deepEqual(attempts.map(a=>[a.event.context,a.text]),[
    [first.context,'转到后台了。'],[second.context,'早！'],[first.context,'看这里'],
  ])
  assert.equal(attempts[2].event,reserved[0])
  assert.notEqual(attempts[2].event,attempts[0].event)
  assert.deepEqual(attempts[2].data,[png])
})

for(const reason of ['archived','revoked','rebound','stopped','failed','ack failed']){
  test('WeChat drops late completion after '+reason,async t=>{
    const job=task()
    const {idle,config,roster,service,runtime,attempts,archive}=await fixture(t,{
      answers:()=>[ack(job)],fail:reason==='ack failed'?Error('ambiguous'):undefined})
    await idle(1)
    if(reason==='archived')archive()
    if(reason==='revoked'){
      runtime.updateSharing({...config,nativeDirect:false})
      runtime.updateSharing(config)
    }
    if(reason==='rebound')roster.channels.save({...config,senderId:'555555'})
    if(reason==='stopped')service.close()
    if(reason==='failed')job.reject(Error('private diagnostic'))
    else job.resolve({reply:'结果'})
    await tick()
    assert.equal(attempts.length,1)
    assert.doesNotMatch(runtime.state.message,/private diagnostic/)
  })
}

test('QQ DMs do not receive WeChat attachments or local links',async t=>{
  const {idle,attempts}=await fixture(t,{channel:'qq',answers:({image})=>[{reply:'![照片](<'+image+'>)',files:[image]}]})
  await idle(1)
  assert.deepEqual(attempts[0].files,[])
  assert.match(attempts[0].text,/DSH/)
  assert.doesNotMatch(attempts[0].text,/generated|春雨/)
})

test('QQ group result uses the original sender and group even after the next message updates memory',async t=>{
  const job=task()
  const {idle,attempts,roster,reserved}=await fixture(t,{channel:'qq',messages:[{...first,groupId},
    {...second,groupId,text:'记住我喜欢下雨天'}],answers:()=>[ack(job),{reply:'好！'}]})
  await idle(2)
  assert.equal(roster.mind(partner).notes.length,1)
  job.resolve({reply:'任务完成了。'})
  await idle(3)
  assert.equal(attempts[2].event,reserved[0])
  assert.equal(attempts[2].event.groupId,groupId)
  assert.equal(attempts[2].event.senderId,owner)
  assert.equal(attempts[2].next,undefined)
  assert.equal(roster.mind(partner).notes.length,1)
})

for(const reason of ['private reply','changed policy','guest']){
  test('QQ group prevents an untrusted completion for '+reason,async t=>{
    const job=task()
    const guest=reason==='guest'?{senderId:'555555',attention:{valid:()=>true,addressed:true,reason:'点名',context:[]}}:{}
    const {idle,runtime,attempts,reserved,config}=await fixture(t,{channel:'qq',messages:[{...first,groupId,...guest}],answers:()=>[ack(job)]})
    await idle(1)
    if(reason==='changed policy'){
      runtime.updatePolicy({...config,groupReplies:false})
      runtime.updatePolicy(config)
    }
    if(reason==='guest')assert.deepEqual(reserved,[])
    job.resolve({reply:reason==='private reply'?'专属昵称':'结果'})
    await tick()
    assert.equal(attempts.length,1)
  })
}

test('QQ short context includes the actual completion only after the group accepts it',async t=>{
  const job=task(),sending=task(),resume=task()
  t.after(()=>resume.resolve())
  const {idle,runtime}=await fixture(t,{channel:'qq',messages:[{...first,groupId}],answers:()=>[ack(job)],
    onSend:async text=>{if(text==='这次的结果是晴天。'){sending.resolve();await resume.promise}}})
  await idle(1)
  const replies=()=>runtime.attention.rooms.get(groupId)?.lines.filter(x=>x.input).map(x=>x.text)??[]
  job.resolve({reply:'这次的结果是晴天。'})
  await sending.promise
  assert.deepEqual(replies(),['转到后台了。'])
  resume.resolve()
  await t.waitFor(()=>assert.deepEqual(replies(),['转到后台了。','这次的结果是晴天。']))
})
