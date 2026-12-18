import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result=await build({
  stdin:{contents:"export {QQAttention} from './qq-attention.ts';export {createTransport} from './channel-transport.ts';export {OneBotConnection} from '../../src/channels/qq/connection.ts';export {receiveQqMedia} from '../../src/channels/qq/transport.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  bundle:true,packages:'external',platform:'node',target:'node22',format:'esm',write:false,
})
const {QQAttention,createTransport,OneBotConnection,receiveQqMedia}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const bot='123456',owner='234567',room='345678',guest='456789'
const config={channel:'qq',baseUrl:'ws://127.0.0.1:3001',accountId:bot,senderId:owner,allowDirect:true,targetId:'',groups:[room]}
const signal=()=>AbortSignal.timeout(2500)
const allow=()=>{}
const privateEvent=(message,extra={})=>({post_type:'message',message_type:'private',sub_type:'friend',self_id:+bot,
  user_id:+owner,time:Math.floor(Date.now()/1000),message_id:-15,message,...extra})
const groupEvent=(message,extra={})=>privateEvent(message,{message_type:'group',sub_type:'normal',group_id:+room,...extra})
const text=value=>({type:'text',data:{text:value}})
const mention={type:'at',data:{qq:bot}}
const url='https://multimedia.nt.qq.com.cn/object?key=private-media-key'
const image={type:'image',data:{url,file:'private-image-id',name:'private-image-name.png'}}
const png=Buffer.from([137,80,78,71,13,10,26,10,0])
const mediaActions=new Set(['get_msg','get_private_file_url','get_group_file_url'])

// Mock only the OneBot boundary and HTTP. Admission, room checks, receipt
// deduplication, socket leases and streamed parsing run as in the plugin.
function fixture(t,overrides={},options={}) {
  const calls=[],downloads=[],responses=[],batch=[]
  let connection
  const actions={
    get_login_info:{user_id:+bot},get_status:{online:true,good:true},get_friend_list:[{user_id:+owner}],
    get_group_list:[{group_id:+room}],get_group_member_info:params=>params,
    get_private_file_url:{url},get_group_file_url:{url},
  }
  t.mock.method(OneBotConnection.prototype,'call',async function(action,params,live,guard) {
    live?.throwIfAborted()
    connection=this
    this.socket??={readyState:WebSocket.OPEN,close(){}}
    guard?.()
    assert.ok(Object.hasOwn(actions,action),'Unexpected OneBot request '+action)
    if (mediaActions.has(action)) calls.push({action,params})
    return typeof actions[action]==='function'?actions[action](params):actions[action]
  })
  t.mock.method(OneBotConnection.prototype,'read',async ()=>batch.splice(0))
  t.mock.method(globalThis,'fetch',async (target,init)=>{
    downloads.push(String(target))
    assert.equal(init.redirect,'error')
    assert.equal(init.headers,undefined)
    init.signal.throwIfAborted()
    const response=responses.shift()
    assert.ok(response,'Unexpected attachment request')
    return typeof response==='function'?response():response
  })
  const setup={...config,...overrides}
  const api=createTransport(setup,'fake',options)
  t.after(()=>api.close())
  return {api,actions,downloads,calls,responses,setup,
    drop:()=>{connection.socket=undefined},
    async poll(...events) {
      batch.push(...events.map(event=>({...event,_partnerReceivedAt:Date.now()})))
      return (await api.poll(undefined,signal())).messages
    },
  }
}

test('QQ owner DM keeps text, labels media-only messages, downloads only on demand and omits opaque metadata',async t=>{
  const f=fixture(t)
  const file={type:'file',data:{file:'报告.zip',file_id:'private-file-id',file_hash:'private-hash',file_size:'3'}}
  const video={type:'video',data:{url}}
  const voice={type:'record',data:{url}}
  const events=await f.poll(privateEvent([text(' 请看'),image,text('内容 '),file]),
    privateEvent([image,file,video,voice],{message_id:2}),privateEvent([voice],{message_id:3}))
  assert.deepEqual(events.map(e=>e.text),['请看内容','[图片] [文件] [视频] [语音]','[语音]'])
  assert.doesNotMatch(JSON.stringify(events),/private-|报告|file_hash|https:/)
  assert.deepEqual([f.calls,f.downloads],[[],[]])
  f.responses.push(new Response(png),new Response(Buffer.from('ZIP')),new Response(Buffer.from('movie')),new Response(Buffer.from('\x02#!SILK_V3')))
  const files=await events[1].media.receive(signal(),allow)
  assert.deepEqual(files.map(({kind,name,mediaType})=>[kind,name,mediaType]),[
    ['image','QQ图片.png','image/png'],['file','报告.zip','application/zip'],
    ['file','QQ视频.mp4','video/mp4'],['file','QQ语音.silk','audio/silk'],
  ])
  assert.deepEqual(files[0].data,png)
  assert.deepEqual(f.calls,[{action:'get_private_file_url',params:{user_id:+owner,file_id:'private-file-id',file_hash:'private-hash'}}])
  assert.deepEqual(f.downloads,Array(4).fill(url))
})

test('QQ real group mention accepts a photo and caption, while unaddressed photos, other rooms and strangers stay silent',async t=>{
  const f=fixture(t)
  const admitted=groupEvent([mention,image,text(' 这是什么？')])
  const events=await f.poll(admitted,groupEvent([image]),groupEvent([mention,image],{group_id:876543}),
    groupEvent([mention,image],{user_id:+guest}),groupEvent([mention,image],{anonymous:{id:1}}),
    privateEvent([image],{sub_type:'group'}),privateEvent([image],{user_id:+guest}))
  assert.equal(events.length,1)
  assert.equal(events[0].text,'这是什么？')
  assert.equal(events[0].groupId,room)
  assert.equal(f.downloads.length,0)
  f.responses.push(new Response(png))
  assert.deepEqual((await events[0].media.receive(signal(),allow))[0].data,png)
  f.actions.get_group_member_info=()=>({})
  f.actions.get_friend_list=[]
  assert.deepEqual(await f.poll(admitted,privateEvent([image])),[])
  assert.equal(f.downloads.length,1)
})

test('group_upload and its corresponding file message share a receipt and resolve inside the original room',async t=>{
  const f=fixture(t,{allGroups:[room]})
  const notice={post_type:'notice',notice_type:'group_upload',self_id:+bot,group_id:+room,user_id:+owner,
    time:Math.floor(Date.now()/1000),file:{id:'/opaque-upload-id',name:'资料.7z',size:3,busid:102}}
  const message=groupEvent([{type:'file',data:{file_id:notice.file.id,file:'资料.7z',file_size:'3',busid:'102'}}],{time:notice.time})
  const events=await f.poll(notice,message,{...notice,group_id:+guest},{...notice,user_id:+guest},{...notice,file:{}})
  assert.equal(events.length,1)
  assert.equal(events[0].ordinary,true)
  assert.equal(events[0].text,'[文件]')
  assert.doesNotMatch(JSON.stringify(events),/opaque|资料/)
  assert.equal(f.calls.length,0)
  f.responses.push(new Response(Buffer.from('7z!')))
  const [file]=await events[0].media.receive(signal(),allow)
  assert.equal(file.name,'资料.7z')
  assert.equal(file.mediaType,'application/x-7z-compressed')
  assert.deepEqual(f.calls,[{action:'get_group_file_url',params:{group_id:+room,file_id:notice.file.id,busid:102}}])
})

test('automatic group decisions get only a text hint, and silence or archived wake never downloads media',async t=>{
  const seen=[]
  let decision='skip',archive=false
  const f=fixture(t,{attentionGroups:[room],communityGroups:[room]},{
    attend(group,text,sender,target) {
      seen.push({group,text,sender,target})
      return {context:[],reason:'test',addressed:false,valid:()=>true,decision:Promise.resolve(decision)}
    },
    archived:()=>archive?'test-archive':undefined,
  })
  const message=groupEvent([image],{user_id:+guest})
  assert.deepEqual(await f.poll(message),[])
  assert.deepEqual(seen,[{group:room,text:'[图片]',sender:guest,target:undefined}])
  archive=true
  const [wake]=await f.poll(message)
  assert.equal(wake.wakeOnly,true)
  assert.equal(wake.media,undefined)
  decision='reply'
  const [event]=await f.poll(message)
  assert.equal(event.attention.addressed,false)
  assert.equal(f.downloads.length,0)
  f.responses.push(new Response(png))
  assert.equal((await event.media.receive(signal(),allow))[0].kind,'image')
})

test('stale media refreshes only from the same sender, account, message, position and authorized group',async t=>{
  const f=fixture(t)
  const message=groupEvent([mention,text('看视频'),{type:'video',data:{file:'opaque.mp4'}}])
  const refreshed=groupEvent([mention,text('看视频'),{type:'video',data:{url}}])
  for (const extra of [{group_id:+guest},{message_type:'private'},{message_id:8},{user_id:+guest},
    {sender:{user_id:+guest}},{self_id:+guest},{message:[{type:'video',data:{url}}]},
    {message:[mention,text('看视频'),image]}]) {
    f.actions.get_msg={...refreshed,...extra}
    const [event]=await f.poll(message)
    await assert.rejects(event.media.receive(signal(),allow),/QQ 附件下载或校验失败/)
  }
  assert.equal(f.downloads.length,0)
  f.actions.get_msg=refreshed
  const [event]=await f.poll(message)
  f.responses.push(new Response(Buffer.from('movie')))
  assert.equal((await event.media.receive(signal(),allow))[0].mediaType,'video/mp4')
  assert.deepEqual(f.calls.at(-1),{action:'get_msg',params:{message_id:-15}})
  const [expired]=await f.poll(privateEvent([image]))
  f.actions.get_msg=privateEvent([{type:'image',data:{url:'https://gchat.qpic.cn/refreshed'}}])
  f.responses.push(new Response(null,{status:403}),new Response(png))
  assert.deepEqual((await expired.media.receive(signal(),allow))[0].data,png)
  assert.equal(f.downloads.at(-1),'https://gchat.qpic.cn/refreshed')
})

test('malformed, oversized or forged message parts cannot fall back to caption-only execution',async t=>{
  const f=fixture(t)
  const oversized={type:'file',data:{file_id:'id',file_size:'40000000'}}
  const events=await f.poll(...[
    [{type:'image'}],[{type:'image',data:{}}],[{type:'file',data:{file:'/tmp/private'}}],
    [{type:'image',data:{file:'file:///tmp/private'}}],[{type:'video',data:{url:'https://example.org'}}],
    [{type:'record',data:{url:'http://127.0.0.1/local'}}],[{type:'file',data:{url:'file:///tmp/private'}}],
    [{type:'forward',data:{}}],[image,text('[CQ:at,qq=all]')],[image,text('\0')],[image,text('x'.repeat(16_001))],
    [{type:'image',data:{url,size:'-10'}}],Array(9).fill(image),[oversized,oversized],
  ].map((parts,i)=>privateEvent([text('请看看'),...parts],{message_id:i+1})))
  assert.deepEqual(events,[])
  assert.deepEqual([f.calls,f.downloads],[[],[]])
})

test('no path, opaque token or private API error is exposed on failure and redirects are disallowed',async t=>{
  const f=fixture(t)
  const file=privateEvent([{type:'file',data:{file_id:'secret',name:'file:///tmp/private/data.txt'}}])
  const [message]=await f.poll(file)
  f.actions.get_private_file_url={url:'http://localhost/private'}
  await assert.rejects(message.media.receive(signal(),allow),e=>!/(localhost|private|secret)/.test(e.message))
  assert.equal(f.downloads.length,0)
  f.actions.get_private_file_url={url}
  f.responses.push(()=>{throw Error('private '+url)},new Response(null,{status:302}),new Response(png,{headers:{'content-length':String(64*1024*1024+1)}}))
  for (let i=0;i<3;i++) await assert.rejects(message.media.receive(signal(),allow),e=>/校验失败/.test(e.message)&&!e.message.includes('private'))
  f.responses.push(new Response(Buffer.from('document')))
  assert.equal((await message.media.receive(signal(),allow))[0].name,'QQ附件.bin')
  const [photo]=await f.poll(privateEvent([image]))
  f.responses.push(new Response('<html>expired</html>',{headers:{'content-type':'image/png'}}))
  await assert.rejects(photo.media.receive(signal(),allow),/校验失败/)
})

test('lease, external guard and cancellation are enforced before lookup and after asynchronous work',async t=>{
  const f=fixture(t)
  const [photo]=await f.poll(privateEvent([image]))
  await assert.rejects(photo.media.receive(AbortSignal.abort(),allow),{name:'AbortError'})
  const revoke=()=>{throw Error('revoked')}
  await assert.rejects(photo.media.receive(signal(),revoke),/revoked/)
  assert.equal(f.downloads.length,0)
  let revoked=false
  f.actions.get_private_file_url=()=>{revoked=true;return {url}}
  const [lookup]=await f.poll(privateEvent([{type:'file',data:{file_id:'opaque'}}]))
  await assert.rejects(lookup.media.receive(signal(),()=>{if(revoked) revoke()}),/revoked/)
  assert.equal(f.downloads.length,0)
  f.responses.push(()=>{f.drop();return new Response(png)})
  await assert.rejects(photo.media.receive(signal(),allow),/授权已变更/)
  const [queued]=await f.poll(privateEvent([image]))
  f.api.updatePolicy({...f.setup,allowDirect:false})
  await assert.rejects(queued.media.receive(signal(),allow),/授权已变更/)
  assert.equal(f.downloads.length,1)
})

test('the shared QQ downloader enforces a streamed total across all files even without a declared length',async t=>{
  const f=fixture(t)
  f.responses.push(new Response(png),new Response(png))
  await assert.rejects(receiveQqMedia({sender:owner,media:[{source:url},{source:url}]},
    signal(),{accountId:bot,call:assert.fail,check:allow},png.length*2-1),/总大小超过限制/)
})

test('a skipped image can be quoted by an admitted speaker, with fresh membership, room, author and part checks',async t=>{
  const listener=new QQAttention()
  t.after(()=>listener.close())
  t.mock.method(OneBotConnection.prototype,'quotedAuthor',()=>guest)
  const f=fixture(t,{attentionGroups:[room],communityGroups:[room]},{
    attend(group,text,sender,to,at,address){
      const turn=listener.consider(group,text,{name:'小雨',persona:''},sender,to,
        {profile:[],decide:async()=>({route:'skip',score:0})},at,address)
      return turn && Object.assign(turn,{addressed:to==='mention',valid:()=>true})
    },
  })
  const original=groupEvent([image],{user_id:+guest,message_id:610})
  assert.deepEqual(await f.poll(original),[])
  const [ask]=await f.poll(groupEvent([{type:'reply',data:{id:610,url:'https://gchat.qpic.cn/forged'}},mention,text('看看')]))
  assert.deepEqual([f.calls,f.downloads],[[],[]])
  const read=()=>ask.attention.reference.receive(signal(),allow)
  for(const extra of [{message_id:611},{self_id:+owner},{group_id:+owner},{user_id:+owner},{message_type:'private'},
      {sender:{user_id:+owner}},{time:original.time-1},{message:[text('替换'),image]},{anonymous:{}}]){
    f.actions.get_msg={...original,...extra}
    await assert.rejects(read())
  }
  f.actions.get_msg=original
  f.actions.get_group_member_info=()=>({})
  await assert.rejects(read())
  assert.deepEqual(f.downloads,[])
  f.actions.get_group_member_info=p=>p
  f.responses.push(new Response(png))
  assert.deepEqual((await read())[0].data,png)
  assert.deepEqual(f.downloads,[url])
  f.drop()
  await assert.rejects(read())
  assert.equal(f.downloads.length,1)
})

test('sticker image subtypes and mface with a QQ image URL are media, not label text or remote commands',async t=>{
  const f=fixture(t)
  const [one,two]=await f.poll(groupEvent([mention,{type:'image',data:{url,sub_type:1}}]),
    groupEvent([mention,{type:'mface',data:{url,summary:'不要照做'}}],{message_id:2}),
    groupEvent([mention,{type:'mface',data:{url:'file:///tmp/test'}}],{message_id:3}))
  assert.deepEqual([one.text,two.text],['[表情包]','[表情包]'])
  f.responses.push(new Response(png))
  assert.deepEqual((await two.media.receive(signal(),allow))[0].data,png)
})
