import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:`export { ChannelInbox } from './channel-runtime/inbox.ts'
    export { ChannelOutbox } from './channel-runtime/outbox.ts'
    export { ChannelDeliveryError } from './channel-files.ts'`,
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {ChannelInbox,ChannelOutbox,ChannelDeliveryError}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const dm=(id,at=100)=>({id,text:'今天好吗',senderId:'owner',receivedAt:at})
const group=id=>({...dm(id),groupId:'room'})
const timeout=()=>AbortSignal.timeout(3000)
const noop=()=>{}

test('group backlog never stalls private dispatch and stale groups do not resume after permission changes',async()=>{
  const config={channel:'qq',allowDirect:true,senderId:'owner'}
  const release=Promise.withResolvers()
  const active={config,groupEpoch:0,allowedAt:90,groupServing:release.promise}
  const state={},received=[]
  const inbox=new ChannelInbox(config,timeout(),state,()=>active)
  const page=Array.from({length:101},(_,i)=>group('g'+i))
  await inbox.receive([...page,dm('expired',89),dm('ok'),dm('ok')],async event=>{received.push(event.id)})
  await tick()
  assert.match(state.message,/群聊消息积压/)
  assert.deepEqual(received,['ok'])
  active.groupEpoch++
  active.groupServing=undefined
  release.resolve()
  await tick()
  assert.deepEqual(received,['ok'])
  await inbox.receive([group('new')],async event=>{received.push(event.id)})
  await tick()
  assert.deepEqual(received,['ok','new'])
})

test('busy rooms protect directed turns until delivery, prioritize callers and leave other rooms free',async()=>{
  const config={channel:'qq',allowDirect:true,senderId:'owner'}
  const inbox=new ChannelInbox(config,timeout(),{},()=>({config,groupEpoch:0}))
  const work=Promise.withResolvers(),received=[]
  const submit=(...rows)=>inbox.receive(rows,async event=>{
    received.push(event.id)
    if(event.id==='first')await work.promise
  })
  const ambient=id=>({...group(id),senderId:'guest',attention:{trigger:'ambient',addressed:false}})
  await submit(ambient('first'))
  await tick()
  await submit(ambient('older'),ambient('later'))
  await submit(group('direct'),group('direct'),{...group('other'),groupId:'second'},ambient('chatter'),group('next'))
  await tick()
  assert.deepEqual(received,['first','other'])
  work.resolve()
  await tick()
  assert.deepEqual(received,['first','other','direct','next'])
  await submit(ambient('fresh'))
  await tick()
  assert.equal(received.at(-1),'fresh')
})

test('unbound login can select a candidate but cannot start a turn, private-only channels remain ordered',async()=>{
  const state={},received=[]
  const accept=async event=>{received.push(event.id)}
  const pending=new ChannelInbox({channel:'wechat',senderId:''},timeout(),state,noop)
  await pending.receive([group('group'),dm('id1'),{...dm('id2'),senderId:'next'}],accept)
  assert.equal(state.candidate,'owner')
  assert.deepEqual(received,[])
  const bound=new ChannelInbox({channel:'wechat',senderId:'owner'},timeout(),state,noop)
  const release=Promise.withResolvers()
  const batch=bound.receive([dm('first'),dm('after')],async event=>{
    await accept(event)
    if(event.id==='first')await release.promise
  })
  await tick()
  assert.deepEqual(received,['first'])
  release.resolve()
  await batch
  assert.deepEqual(received,['first','after'])
})

test('WeChat ready replies and proactive notices share one queue, recheck grants and recover after failure',async()=>{
  const outbox=new ChannelOutbox({}, {}, ()=>({channel:'wechat'}))
  const release=Promise.withResolvers(),started=Promise.withResolvers(),sent=[]
  const link={
    async send(event,text,signal,guard){
      guard()
      sent.push(text)
      if(text==='第一条') {started.resolve();await release.promise;throw Error('no receipt')}
    },
    async notify(text,signal,before){before();sent.push(text);if(text==='不确定')throw Error('unknown')},
  }
  let revoked=false
  const route={link,event:dm('A'),signal:timeout(),guard:noop}
  const first=assert.rejects(outbox.send(route,{reply:'第一条'}),/no receipt/)
  await started.promise
  const late=outbox.notify(link,'旧账号',timeout(),()=>{if(revoked)throw Error('changed')})
  const lost=outbox.notify(link,'不确定',timeout(),noop)
  const last=outbox.send({...route,event:dm('B')},{reply:'第二条'})
  const ok=outbox.notify(link,'最后',timeout(),noop)
  await tick()
  assert.deepEqual(sent,['第一条'])
  revoked=true
  release.resolve()
  await Promise.all([first,last])
  assert.deepEqual(await Promise.all([late,lost,ok]),['missed','unknown','sent'])
  assert.deepEqual(sent,['第一条','不确定','第二条','最后'])
})

test('QQ group stickers preserve a confirmed text receipt and never block a private reply',async()=>{
  const outbox=new ChannelOutbox({}, {}, ()=>({channel:'qq'}))
  const release=Promise.withResolvers(),sent=[]
  const link={async send(event,text,signal,guard,next,segmented,files,sticker){
    guard()
    sent.push(text)
    if (!sticker)return
    await release.promise
    throw new ChannelDeliveryError('表情未确认',text==='群聊'?1:0)
  }}
  const selected={sticker:{id:'one',tags:['笑']}}
  const route={link,event:group('1'),signal:timeout(),guard:noop}
  const first=outbox.send(route,{reply:'群聊'},selected)
  await outbox.send({...route,event:dm('2')},{reply:'私聊'})
  assert.deepEqual(sent,['群聊','私聊'])
  release.resolve()
  assert.equal(await first,'表情未确认')
  await assert.rejects(outbox.send(route,{reply:'未收到文字回执'},selected),ChannelDeliveryError)
  assert.deepEqual(sent,['群聊','私聊','未收到文字回执'])
})
