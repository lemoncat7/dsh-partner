import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const built=await build({
  stdin:{contents:"export {createTransport} from './channel-transport.ts'; export * from '../../src/channels/weixin/media.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  bundle:true,platform:'node',target:'node22',packages:'external',format:'esm',write:false,
})
const {createTransport,prepareWeixinMedia,receiveWeixinMedia}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
const key=randomBytes(16), raw=key.toString('base64'), hex=Buffer.from(key.toString('hex')).toString('base64')
const size=64*1024*1024, signal=()=>AbortSignal.timeout(3000), allow=()=>{}
const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAHJ5V84AAAAASUVORK5CYII=', 'base64')
const archive=Buffer.concat([Buffer.from('PK\x05\x06'),Buffer.alloc(18)])
const document=Buffer.from('文档正文'), audio=Buffer.from('\x02#!SILK_V3\n'), video=Buffer.from('\0\0\0\x18ftypmp42')
const encrypt=data=>{
  const cipher=createCipheriv('aes-128-ecb',key,null)
  return Buffer.concat([cipher.update(data),cipher.final()])
}
const media=(id,aes_key=hex)=>({encrypt_query_param:'secret-'+id,aes_key,encrypt_type:1})
const text=text=>({type:1,text_item:{text}})
const image={type:2,image_item:{media:media('image',raw)}}
const plainImage={type:2,image_item:{media:{full_url:'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=secret-plain'}}}
const voice={type:3,voice_item:{media:media('voice'),encode_type:6}}
const zip={type:4,file_item:{media:media('zip'),file_name:'../作品.zip',len:String(archive.length)}}
const doc={type:4,file_item:{media:media('doc'),file_name:'笔记.md'}}
const movie={type:5,video_item:{media:media('video'),thumb_media:media('ignored')}}
const message=(message_id,item_list,extra)=>({
  message_id,from_user_id:'owner',to_user_id:'wxbot',create_time_ms:Date.now(),message_state:2,
  message_type:1,context_token:'ctx-'+message_id,item_list,...extra,
})
function setup(t,msgs,overrides={}) {
  const reads=[]
  const data=new Map([['plain',photo],['image',encrypt(photo)],['zip',encrypt(archive)],
    ['doc',encrypt(document)],['voice',encrypt(audio)],['video',encrypt(video)]])
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const url=new URL(input)
    if (url.hostname==='127.0.0.1') {
      assert.equal(url.pathname,'/ilink/bot/getupdates')
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer fake')
      return Response.json({get_updates_buf:'next',msgs})
    }
    assert.equal(url.origin,'https://novac2c.cdn.weixin.qq.com')
    assert.equal(url.pathname,'/c2c/download')
    assert.equal(init.redirect,'error')
    assert.equal(init.credentials,'omit')
    assert.equal(new Headers(init.headers).get('authorization'),null)
    assert.ok(init.signal instanceof AbortSignal)
    const id=url.searchParams.get('encrypted_query_param').slice(7)
    reads.push(id)
    const value=data.get(id)
    assert.ok(value)
    return typeof value==='function'?value(init.signal):new Response(value)
  })
  const api=createTransport({baseUrl:'http://127.0.0.1:3210',channel:'wechat',accountId:'wxbot',senderId:'owner',
    groups:[],targetId:'',allowDirect:true,...overrides},'fake',{since:Date.now()-5000})
  t.after(()=>api.close())
  const poll=async()=>(await api.poll(undefined,signal())).messages
  return {reads,api,data,poll}
}

test('iLink admits each attachment-only DM lazily, keeps the originating context and redacts CDN details',async t=>{
  const {poll,reads}=setup(t,[image,plainImage,zip,movie,voice,doc].map((item,i)=>message(i+1,[item])))
  const events=await poll()
  assert.deepEqual(reads,[])
  assert.deepEqual(events.map(e=>e.text),['[图片]','[图片]','[文件]','[视频]','[语音]','[文件]'])
  assert.deepEqual(events.map(e=>e.context),['ctx-1','ctx-2','ctx-3','ctx-4','ctx-5','ctx-6'])
  for (const privateValue of ['secret-',raw,hex,'weixin.qq.com','作品.zip']) assert.equal(JSON.stringify(events).includes(privateValue),false)
  const files=[]
  for (const event of events) files.push(...await event.media.receive(signal(),allow))
  assert.deepEqual(reads,['image','plain','zip','video','voice','doc'])
  assert.deepEqual(files.map(f=>f.kind),['image','image','file','file','file','file'])
  assert.deepEqual(files.map(f=>f.data),[photo,photo,archive,video,audio,document])
  assert.deepEqual(files.map(f=>f.name),['微信图片.png','微信图片.png','_作品.zip','微信视频.mp4','微信语音.silk','笔记.md'])
  assert.deepEqual(files.map(f=>f.mediaType),['image/png','image/png','application/zip','video/mp4','audio/silk','text/markdown'])
})

test('mixed text, voice transcript and attachments keep order, hex image keys win, thumbnails and duplicates stay idle',async t=>{
  const primary={type:2,image_item:{aeskey:key.toString('hex'),media:media('image',randomBytes(16).toString('base64')),thumb_media:media('ignored')}}
  const speech={type:3,voice_item:{...voice.voice_item,text:'语音里的说明'}}
  const {poll,reads}=setup(t,[message(1,[text('帮我看看'),primary,zip,speech,movie,text(' 这几份 ') ]),message(1,[doc]),
    message(2,[text('正常文字')]),message(3,[zip,image]),message(4,[speech])])
  const [mixed,ordinary,pair,transcript]=await poll()
  assert.equal(mixed.text,'帮我看看\n语音里的说明\n 这几份')
  assert.equal(ordinary.text,'正常文字')
  assert.equal('media' in ordinary,false)
  assert.equal(pair.text,'[文件] [图片]')
  assert.equal(transcript.text,'语音里的说明')
  assert.deepEqual(reads,[])
  const files=await mixed.media.receive(signal(),allow)
  assert.deepEqual(files.map(f=>f.data),[photo,archive,audio,video])
  assert.deepEqual(reads,['image','zip','voice','video'])
})

test('pairing never grants access to the private attachment or reply context',async t=>{
  const {poll,reads}=setup(t,[message(1,[image])],{senderId:''})
  assert.deepEqual(await poll(),[{id:'wx:1',senderId:'owner',text:''}])
  assert.deepEqual(reads,[])
})

test('rejects unauthorized, incomplete, oversized or malformed messages as a whole while admitting the next valid DM',async t=>{
  const bad=[null,{}, {type:2}, {type:5,video_item:{thumb_media:media('thumb')}},
    {type:3,voice_item:{text:'无音频'}}, {...image,text_item:{text:'错误类型'}}, {...doc,ref_msg:{}}, {...image,is_completed:false},
    {...doc,tool_call_start_item:{}}, {type:2,image_item:{media:{full_url:'https://evil.invalid/image'}}},
    ...['http://cdn.weixin.qq.com/x','https://cdn.weixin.qq.com.evil.invalid/x','https://user@cdn.weixin.qq.com/x',
      'https://cdn.weixin.qq.com:8081/x','not-a-url'].map(full_url=>({type:2,image_item:{media:{full_url}}})),
    {type:4,file_item:{media:{encrypt_query_param:'no-key'}}},{type:4,file_item:{media:media('bad','***')}},
    {type:2,image_item:{media:media('image'),aeskey:'abc'}},{type:4,file_item:{media:media('zip'),len:{toString:1}}},
    {type:4,file_item:{media:media('zip'),len:String(size+1)}},text('bad\0text'),
    {type:5,video_item:{media:media('video'),video_size:size+17}},
    {type:2,image_item:{media:media('image'),mid_size:size+17}}]
  const {poll,reads}=setup(t,[...bad.map((item,i)=>message(i+1,[text('忽略整条'),item])),
    message(101,[image],{group_id:'group'}),message(102,[doc],{from_user_id:'someone'}),
    message(103,[doc],{context_token:''}),message(104,[image],{delete_time_ms:Date.now()}),
    message(105,Array(9).fill(doc)),message(106,[zip,{type:4,file_item:{media:media('doc'),len:String(size)}}]),
    message(107,Array(8).fill(image))])
  const messages=await poll()
  assert.deepEqual(messages.map(m=>m.id),['wx:107'])
  assert.deepEqual(reads,[])
  assert.equal((await messages[0].media.receive(signal(),allow)).length,8)
})

test('revocation before, during or after the first download cancels the whole message and prevents later downloads',async t=>{
  const {poll,api,reads,data}=setup(t,[message(1,[doc,zip]),message(2,[doc,zip]),message(3,[doc,zip]),message(4,[doc])])
  const [before,after,during,pending]=await poll()
  const denied=()=>{throw Error('撤销')}
  await assert.rejects(before.media.receive(signal(),denied),/撤销/)
  assert.deepEqual(reads,[])
  await assert.rejects(after.media.receive(signal(),()=>{ if(reads.length)denied() }),/撤销/)
  assert.deepEqual(reads,['doc'])
  data.set('doc',active=>new Promise((_,reject)=>{
    active.addEventListener('abort',()=>reject(active.reason),{once:true})
    queueMicrotask(()=>api.close())
  }))
  await assert.rejects(during.media.receive(signal(),allow),{name:'AbortError'})
  await assert.rejects(pending.media.receive(signal(),allow),{name:'AbortError'})
  assert.deepEqual(reads,['doc','doc'])
})

test('no partial batch or private CDN diagnostics on oversized, corrupt, empty, redirected or failed responses',async t=>{
  const failures=[()=>new Response('bad',{headers:{'content-length':String(size+16)}}),
    ()=>new Response('invalid-ciphertext'),()=>new Response(null),
    ()=>new Response('private',{status:302}),()=>{throw Error('secret-zip https://private.invalid/')}]
  const {poll,reads,data}=setup(t,failures.map((_,i)=>message(i+1,[doc,zip,image])))
  const messages=await poll()
  for(const [i,fail] of failures.entries()) {
    data.set('zip',fail)
    await assert.rejects(messages[i].media.receive(signal(),allow),error=>{
      assert.match(error.message,/微信附件/)
      assert.doesNotMatch(error.message,/secret-|private|https:/)
      return true
    })
  }
  assert.deepEqual(reads,failures.flatMap(()=>['doc','zip']))
})

test('the shared reader bounds streamed bytes, checks plaintext after removing block padding, and keeps legacy decoding',async t=>{
  const {data,reads}=setup(t,[])
  const read=prepareWeixinMedia(doc)
  const block=Buffer.alloc(16,7)
  data.set('doc',encrypt(block))
  assert.deepEqual((await read(signal(),16)).data,block)
  await assert.rejects(read(signal(),15),/64 MB/)
  data.set('doc',encrypt(Buffer.from('1234')))
  await assert.rejects(read(signal(),3),/64 MB/)
  data.set('doc',()=>new Response(new ReadableStream({start(controller){
    controller.enqueue(Buffer.alloc(12));controller.enqueue(Buffer.alloc(5));controller.close()
  }})))
  await assert.rejects(read(signal(),8),/64 MB/)
  assert.deepEqual((await receiveWeixinMedia(image,signal())).data,photo)
  assert.deepEqual((await receiveWeixinMedia(zip,signal())).data,archive)
  assert.equal(await receiveWeixinMedia(text('无附件'),signal()),undefined)
  assert.equal(reads.length,6)
})

test('a single bounded deadline covers all reads and interrupts a stalled CDN attachment',async t=>{
  const {poll,data,reads}=setup(t,[message(1,[doc,zip,image])])
  const [event]=await poll()
  const stop=new AbortController(),timeout=AbortSignal.timeout
  let starts=0
  t.mock.method(AbortSignal,'timeout',ms=>{
    if (ms!==120_000) return timeout(ms)
    starts++
    return stop.signal
  })
  data.set('zip',active=>new Promise((_,reject)=>{
    active.addEventListener('abort',()=>reject(active.reason),{once:true})
    queueMicrotask(()=>stop.abort(new DOMException('附件超时','TimeoutError')))
  }))
  await assert.rejects(event.media.receive(signal(),allow),{name:'TimeoutError'})
  assert.equal(starts,1)
  assert.deepEqual(reads,['doc','zip'])
})
