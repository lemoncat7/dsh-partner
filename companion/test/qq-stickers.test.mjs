import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/channel-transport.ts',import.meta.url))],
  bundle:true,platform:'node',target:'node22',format:'esm',packages:'external',write:false,
})
const {createTransport,ChannelDeliveryError}=await import('data:text/javascript;base64,'+
  Buffer.from(result.outputFiles[0].contents).toString('base64'))
const bot=123450, owner=234560, group=345670
const config={channel:'qq',baseUrl:'ws://fixture.invalid',accountId:String(bot),senderId:String(owner),
  allowDirect:true,groups:[String(group)],autonomousActions:true,enabledActions:['fetch_custom_face_detail'],
  groupStickersEnabled:true,facesEnabled:true}
const signal=()=>AbortSignal.timeout(4000)
const allow=()=>{}
const nativeId='opaque-item'
const entry={emoji_id:nativeId,desc:'开心、得意 开心',url:'https://fixture.invalid/preview'}
const id=createHash('sha256').update(nativeId).digest('hex').slice(0,32)

async function mockBot(t,overrides={}) {
  let socket, sequence=0
  const calls=[]
  const responses={
    get_login_info:{user_id:bot},get_status:{online:true},get_friend_list:[{user_id:owner}],
    get_group_list:[{group_id:group}],get_group_member_info:{group_id:group,user_id:owner},
    fetch_custom_face_detail:[entry,entry,{emoji_id:'no-tags'},{desc:'invalid'},{emoji_id:'url',desc:entry.url}],
    send_group_msg:{message_id:10},send_private_msg:{message_id:11},send_custom_face:{message_id:-12},
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=class Socket extends EventTarget {
    static OPEN=1
    readyState=0
    constructor(){
      super()
      socket=this
      queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'))})
    }
    emit(value){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}))}
    async send(json){
      const {action,params,echo}=JSON.parse(json)
      calls.push({action,params})
      assert.ok(Object.hasOwn(responses,action))
      const data=await responses[action]
      this.emit(data instanceof Error?{echo,status:'failed',retcode:1}:{echo,status:'ok',retcode:0,data})
    }
    close(){this.readyState=3;this.dispatchEvent(new Event('close'))}
  }
  t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected HTTP request')})
  const api=createTransport({...config,...overrides},'fake')
  t.after(()=>{api.close();globalThis.WebSocket=original})
  await api.validate(signal())
  const incoming=async (direct=false)=>{
    const text={type:'text',data:{text:'下午好'}}
    socket.emit({post_type:'message',self_id:bot,user_id:owner,message_id:++sequence,time:Math.floor(Date.now()/1000),
      ...direct?{message_type:'private',sub_type:'friend',message:[text]}:
        {message_type:'group',sub_type:'normal',group_id:group,message:[{type:'at',data:{qq:String(bot)}},text]}})
    const {messages}=await api.poll(undefined,signal())
    assert.equal(messages.length,1)
    return messages[0]
  }
  return {api,incoming,responses,drop:()=>socket.close(),reads:()=>calls.filter(c=>c.action==='fetch_custom_face_detail'),
    sends:()=>calls.filter(c=>c.action.startsWith('send_')),options:(event,s=signal())=>api.stickerOptions(event,s),
    send:(event,sticker,reply='下午好')=>api.send(event,reply,signal(),allow,undefined,true,[],sticker)}
}

test('one bounded catalog read serves concurrent QQ turns, sends native face and sticker after text',async t=>{
  const {incoming,options,send,reads,sends}=await mockBot(t)
  const a=await incoming(),b=await incoming()
  const [first,second]=await Promise.all([options(a),options(b)])
  assert.deepEqual(first,[{id,tags:['开心','得意']}])
  assert.notEqual(first[0],second[0])
  assert.ok(Object.isFrozen(first[0]) && Object.isFrozen(first[0].tags))
  await options(await incoming())
  assert.deepEqual(reads(),[{action:'fetch_custom_face_detail',params:{count:10_000}}])
  await send(a,first[0],'下午好[QQ 表情 得意]')
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg','send_custom_face'])
  assert.deepEqual(sends()[0].params.message.at(-1),{type:'face',data:{id:'4'}})
  assert.deepEqual(sends()[1].params,{group_id:group,emoji_id:nativeId})
  assert.deepEqual(await options(a),[])
  await assert.rejects(send(a,first[0]),/没有可用/)
})

test('includes labels beyond the first 200 entries, deduplicating across pages without fetching previews',async t=>{
  const {incoming,options,send,sends,responses}=await mockBot(t)
  responses.fetch_custom_face_detail=[entry,...Array(400).fill({emoji_id:'no-label'}),entry,
    {emoji_id:'last',desc:'高兴',url:entry.url}]
  const event=await incoming(),choices=await options(event)
  assert.deepEqual(choices.map(c=>c.tags),[['开心','得意'],['高兴']])
  await send(event,choices[1])
  assert.deepEqual(sends()[1].params,{group_id:group,emoji_id:'last'})
})

test('excluded QQ IDs stay out of counts and offers across pages, including renamed and same-tag items',async t=>{
  const {api,incoming,options,send,reads,sends,responses}=await mockBot(t,{excludedStickerIds:[id]})
  responses.fetch_custom_face_detail=[entry,{emoji_id:'allowed',desc:entry.desc},
    ...Array(200).fill({emoji_id:'unlabelled'}),{...entry,desc:'renamed'}]
  const event=await incoming()
  assert.equal(await api.stickerCount(signal(),()=>true),1)
  const choices=await options(event)
  assert.equal(choices.length,1)
  assert.notEqual(choices[0].id,id)
  assert.deepEqual(choices[0].tags,['开心','得意'])
  assert.equal(reads().length,1)
  await send(event,choices[0])
  assert.deepEqual(sends()[1].params,{group_id:group,emoji_id:'allowed'})
})

test('updating exclusions revokes a pending sticker and drops the old catalog without silencing text',async t=>{
  const {api,incoming,options,send,reads,sends}=await mockBot(t)
  const event=await incoming(),[old]=await options(event)
  api.updatePolicy({...config,excludedStickerIds:[id]})
  await send(event,old)
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg'])
  assert.equal(await api.stickerCount(signal(),()=>true),0)
  assert.equal(reads().length,2)
  api.updatePolicy(config)
  assert.equal(await api.stickerCount(signal(),()=>true),1)
})

test('no catalog without separate opt-in, QQ action grants and pinned account',async t=>{
  for (const change of [{groupStickersEnabled:false},{autonomousActions:false},{enabledActions:['add_custom_face']},{accountId:''}]) {
    await t.test(JSON.stringify(change),async t=>{
      const {api,incoming,options,reads}=await mockBot(t,change)
      await assert.rejects(api.stickerCount(signal(),()=>true))
      assert.deepEqual(await options(await incoming()),[])
      assert.equal(reads().length,0)
    })
  }
})

test('private, fabricated, copied, cross-message and background choices cannot send stickers',async t=>{
  const {api,incoming,options,send,reads,sends}=await mockBot(t)
  const dm=await incoming(true),a=await incoming()
  assert.deepEqual(await options(dm),[])
  assert.deepEqual(await options({...a}),[])
  assert.equal(reads().length,0)
  const [choice]=await options(a)
  await send(dm,choice)
  await send(await incoming(),choice)
  await send(a,{...choice})
  const job=await incoming(),[reserved]=await options(job),completion=api.reserveCompletion(job)
  assert.deepEqual(await options(job),[])
  assert.deepEqual(await options(completion),[])
  await send(job,reserved)
  await send(completion,reserved)
  await assert.rejects(api.qqCall('send_custom_face',{group_id:group,emoji_id:nativeId},signal(),allow),/未授权/)
  assert.deepEqual(sends().map(s=>s.action),['send_private_msg',...Array(4).fill('send_group_msg')])
})

test('permission and socket changes revoke candidates without suppressing normal text',async t=>{
  const {api,incoming,options,send,reads,sends,drop}=await mockBot(t)
  const a=await incoming(),[old]=await options(a)
  const queued=await incoming()
  drop()
  await api.validate(signal())
  assert.deepEqual(await options(queued),[])
  assert.equal(reads().length,1)
  await send(a,old)
  const b=await incoming(),[next]=await options(b)
  assert.equal(reads().length,2)
  api.updatePolicy({...config,groupStickersEnabled:false})
  api.updatePolicy(config)
  assert.deepEqual(await options(b),[])
  await send(b,next)
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg','send_group_msg'])
})

test('a rejected catalog read falls back to text and subsequent turns back off',async t=>{
  const {api,incoming,options,send,reads,responses,sends}=await mockBot(t)
  responses.fetch_custom_face_detail=Error('offline')
  await assert.rejects(api.stickerCount(signal(),()=>true))
  const a=await incoming()
  assert.deepEqual(await options(a),[])
  assert.deepEqual(await options(await incoming()),[])
  assert.equal(reads().length,1)
  await send(a)
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg'])
})

test('one cancelled waiter cannot issue a choice or cancel another turn',async t=>{
  const {incoming,options,reads,responses}=await mockBot(t)
  const a=await incoming(),b=await incoming(),controller=new AbortController()
  const {promise,resolve}=Promise.withResolvers()
  responses.fetch_custom_face_detail=promise
  const first=options(a,controller.signal),second=options(b)
  controller.abort()
  resolve([entry])
  await assert.rejects(first,{name:'AbortError'})
  assert.equal((await second).length,1)
  assert.equal(reads().length,1)
})

test('cancelled or closed turns cannot use earlier offers',async t=>{
  const {api,incoming,options,send,sends}=await mockBot(t)
  const a=await incoming(),controller=new AbortController()
  const [choice]=await options(a,controller.signal)
  controller.abort()
  await send(a,choice)
  const b=await incoming(),[other]=await options(b)
  api.close()
  await assert.rejects(send(b,other),{name:'AbortError'})
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg'])
})

test('no receipt never replays confirmed text or delivers an extra sticker',async t=>{
  const {incoming,options,send,responses,sends}=await mockBot(t)
  const a=await incoming(),[choice]=await options(a)
  responses.send_custom_face={message_id:0}
  await assert.rejects(send(a,choice,'下午好\n今天真开心'),error=>
    error instanceof ChannelDeliveryError && error.sentText===2 && error.sentAttachments===0)
  await assert.rejects(send(a,choice),/没有可用/)
  const b=await incoming(),[other]=await options(b)
  responses.send_group_msg={}
  await assert.rejects(send(b,other),/未确认发送/)
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg','send_group_msg','send_custom_face','send_group_msg'])
})
