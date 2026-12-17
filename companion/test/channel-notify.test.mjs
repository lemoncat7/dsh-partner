import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:`export {ChannelStore} from './channel-store.ts'
    export {ChannelRuntime} from './channel-runtime.ts'
    export {Channels} from './channels.ts'
    export {createTransport} from './channel-transport.ts'
    export {notificationTarget} from './channel-notify.ts'`,
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {ChannelStore,ChannelRuntime,Channels,createTransport,notificationTarget}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const partner='new-notify',group='444444',owner='222222',bot='111111'
const qq={channel:'qq',partner,enabled:true,version:1,key:'link-qq',accountId:bot,senderId:owner,targetId:'',
  allowDirect:true,nativeDirect:true,groups:[group],baseUrl:'ws://invalid.test'}
const wx={...qq,channel:'wechat',baseUrl:'https://invalid.test',key:'link-wx',accountId:'wx-bot',senderId:'wx-owner',groups:[]}
const signal=()=>AbortSignal.timeout(3000)
const yes=()=>true

// A fresh database and live runtime with fully simulated transport boundaries.
// Incoming messages use the usual owner validation and inbox receipt claim.
function fixture(t) {
  const db=new DatabaseSync(':memory:')
  const store=new ChannelStore(db)
  const identity={enabled:true}
  const roster={channels:store,database:'fixture',
    channelProfile:()=>({identity,entry:{name:'清风'},memory:false,version:1,mind:1})}
  const service=new Channels({},roster)
  const options=()=>service.notificationOptions(partner)
  const recent=()=>options().find(o=>o.recent)
  const changes=()=>db.prepare('SELECT total_changes() AS writes').get().writes
  const notify=(target,text='散步回来啦',valid=yes,active=signal())=>service.notify(partner,target,text,active,valid)
  const attach=(config,link)=>{
    store.save(config)
    const runtime=new ChannelRuntime({},roster,config)
    runtime.transport=link
    runtime.state.status='running'
    service.live.set(partner+'/'+config.channel,runtime)
    const accept=event=>runtime.handle(link,event,signal(),{nativeEpoch:0})
    return {runtime,accept}
  }
  t.after(()=>{service.close();db.close()})
  return {db,store,service,identity,options,recent,changes,notify,attach}
}

test('only verified fresh owner DMs change the recent contact in the existing receipt write',async t=>{
  const {db,store,attach,recent,changes,options}=fixture(t)
  const {accept,runtime}=attach(qq,{close(){}})
  const dm={senderId:owner,id:'one',text:'先私聊',receivedAt:100}
  assert.deepEqual(options().map(o=>o.channel),['qq'])
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('companion_channels') WHERE name='direct_at'").get(),undefined)
  await accept({...dm,senderId:'999999'})
  runtime.recovery={archivedGroup:()=>'archived',reopenGroup:async()=>true}
  await accept({...dm,groupId:group,wakeOnly:true,archivedGroup:'archived'})
  assert.equal(recent(),undefined)
  const writes=changes()
  await accept(dm)
  assert.equal(changes(),writes+1)
  assert.equal(recent().lastInboundAt,100)
  await accept({...dm,receivedAt:400})
  assert.equal(recent().lastInboundAt,100)
  assert.equal(changes(),writes+1)
  await accept({...dm,id:'delayed',receivedAt:50})
  await accept({...dm,id:'group',groupId:group,wakeOnly:true,archivedGroup:'archived',receivedAt:800})
  assert.equal(recent().lastInboundAt,100)
  const reopened=new ChannelStore(db)
  assert.equal(reopened.notificationRows(partner)[0].lastInboundAt,100)
  assert.equal(store.list()[0].lastInboundAt,undefined)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM companion_channels').all()),/先私聊/)
})

test('a stopped latest DM is not bypassed and removing or replacing it cannot revive an older route',t=>{
  const {store,options,recent}=fixture(t)
  store.save(qq);store.save(wx)
  store.save({...qq,channel:'matrix',targetId:'room'})
  assert.equal(options().length,2)
  assert.equal(recent(),undefined)
  store.claim(qq,'qq',100)
  store.claim(wx,'wx',200)
  const binding=recent().binding
  assert.equal(recent().channel,'wechat')
  store.save({...wx,version:2,enabled:false})
  assert.equal(recent().binding,binding)
  assert.equal(recent().ready,false)
  assert.match(recent().reason,/停用/)
  store.remove(partner,'wechat')
  assert.equal(recent(),undefined)
  store.save(wx)
  store.claim(wx,'new',300)
  store.claim(qq,'new',400)
  store.save({...qq,version:2,senderId:'555555'})
  assert.equal(recent(),undefined)
  assert.ok(options().every(o=>!o.lastInboundAt))
  assert.equal(store.claim(qq,'stale',999),false)
  assert.equal(recent(),undefined)
  for(const field of ['senderId','accountId','partner','key','baseUrl'])
    assert.notEqual(notificationTarget({...qq,[field]:'changed'}).binding,notificationTarget(qq).binding)
  assert.equal(notificationTarget({...qq,targetId:group}),undefined)
  assert.equal(notificationTarget({...wx,senderId:''}),undefined)
  assert.equal(notificationTarget({...qq,channel:'matrix'}),undefined)
})

function mockQQ(t) {
  const calls=[]
  const responses={
    get_login_info:()=>({user_id:+bot}),get_status:()=>({online:true,good:true}),
    get_friend_list:()=>[{user_id:+owner}],send_private_msg:()=>({message_id:1}),
  }
  class Socket extends EventTarget {
    static OPEN=1
    readyState=0
    constructor(){
      super()
      queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'))})
    }
    send(json) {
      const {action,params,echo}=JSON.parse(json)
      calls.push({action,params})
      assert.ok(Object.hasOwn(responses,action),action)
      const data=responses[action]()
      queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',
        {data:JSON.stringify({echo,status:'ok',retcode:0,data})})))
    }
    close(){this.readyState=3;this.dispatchEvent(new Event('close'))}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.after(()=>{globalThis.WebSocket=original})
  t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected HTTP request')})
  return {calls,responses,sends:()=>calls.filter(c=>c.action.startsWith('send_'))}
}

test('fixed QQ uses the pinned owner DM only, with live account and friend checks and no new inbound turn',async t=>{
  const {calls,sends,responses}=mockQQ(t)
  const {options,notify,attach,changes,recent}=fixture(t)
  const link=createTransport(qq,'fake')
  await link.validate(signal(),true)
  attach(qq,link)
  const reads=calls.length,writes=changes()
  const [option]=options()
  assert.ok(option.ready)
  assert.doesNotMatch(JSON.stringify(option),/link-qq|invalid.test|222222|111111|444444/)
  assert.equal(calls.length,reads)
  assert.equal(await notify({...option,binding:'stale'}),'missed')
  assert.equal(await notify({...option,channel:'matrix'}),'missed')
  assert.equal(await notify(option,'过期',()=>false),'missed')
  assert.equal(await notify(option,'已取消',yes,AbortSignal.abort()),'missed')
  assert.equal(calls.length,reads)
  assert.equal(await notify({...option,groupId:group,senderId:'999999'}),'sent')
  assert.deepEqual(sends(),[{action:'send_private_msg',params:{user_id:+owner,message:[{type:'text',data:{text:'散步回来啦'}}]}}])
  assert.equal(calls.filter(c=>c.action==='get_friend_list').length,1)
  assert.equal(changes(),writes)
  assert.equal(recent(),undefined)
  responses.get_friend_list=()=>[]
  assert.equal(await notify(option),'missed')
  responses.get_login_info=()=>({user_id:555555})
  responses.get_friend_list=()=>[{user_id:+owner}]
  assert.equal(await notify(option),'missed')
  assert.equal(sends().length,1)
})

test('QQ rechecks revocation immediately before sending and never retries a missing receipt',async t=>{
  const {sends,responses}=mockQQ(t)
  const {attach,notify,options,store}=fixture(t)
  const link=createTransport(qq,'fake')
  await link.validate(signal(),true)
  attach(qq,link)
  const [option]=options()
  responses.send_private_msg=()=>({message_id:0})
  assert.equal(await notify(option),'unknown')
  assert.equal(sends().length,1)
  let allowed=true
  responses.get_friend_list=()=>{allowed=false;return [{user_id:+owner}]}
  assert.equal(await notify(option,'取消',()=>allowed),'missed')
  responses.get_friend_list=()=>{store.save({...qq,senderId:'555555',version:2});return [{user_id:+owner}]}
  assert.equal(await notify(option),'missed')
  assert.equal(await notify(option),'missed')
  assert.equal(sends().length,1)
})

test('WeChat retains only a claimed owner context in memory, and invalidates it on unconfirmed delivery or reconnect',async t=>{
  const {attach,options,recent,notify,changes,db}=fixture(t)
  const sent=[]
  let inbox=[],reject=false
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url.endsWith('/getupdates'))return Response.json({msgs:inbox})
    assert.ok(url.endsWith('/sendmessage'))
    sent.push(JSON.parse(init.body).msg)
    return Response.json(reject?{ret:1,errmsg:'context expired'}:{ret:0})
  })
  const msg=(id,more)=>({message_id:id,from_user_id:wx.senderId,to_user_id:wx.accountId,
    message_type:1,message_state:2,item_list:[{type:1,text_item:{text:'早上好'}}],
    create_time_ms:1000+id,context_token:'wx-context-'+id,...more})
  const link=createTransport(wx,'fake',{since:1})
  await link.validate(signal(),true)
  const {runtime,accept}=attach(wx,link)
  const receive=async(...items)=>{
    inbox=items
    const {messages}=await link.poll(undefined,signal())
    for(const event of messages)await accept(event)
    return messages
  }
  const [option]=options()
  assert.equal(option.ready,false)
  assert.match(option.reason,/本人账号/)
  assert.equal(await notify(option),'missed')
  assert.deepEqual(await receive(msg(1,{group_id:'room'}),msg(2,{from_user_id:'other'}),msg(3,{context_token:''})),[])
  link.acceptDirect({senderId:wx.senderId,context:'forged',receivedAt:2000})
  assert.equal(recent(),undefined)
  assert.equal(await notify(option),'missed')
  await receive(msg(10),msg(8))
  await receive(msg(10,{create_time_ms:9000,context_token:'replayed'}))
  assert.equal(recent().lastInboundAt,1010)
  assert.equal(recent().ready,true)
  assert.doesNotMatch(JSON.stringify([options(),db.prepare('SELECT * FROM companion_channels').all()]),/context-|早上好|replayed|wx-context/)
  const writes=changes()
  assert.equal(await notify(option),'sent')
  assert.equal(sent.length,1)
  assert.equal(sent[0].to_user_id,wx.senderId)
  assert.equal(sent[0].context_token,'wx-context-10')
  assert.equal(changes(),writes)
  reject=true
  assert.equal(await notify(option),'unknown')
  assert.equal(recent().ready,false)
  assert.match(recent().reason,/失效/)
  assert.equal(await notify(option),'missed')
  assert.equal(sent.length,2)
  await receive(msg(11))
  assert.equal(recent().ready,true)
  link.close()
  runtime.transport=createTransport(wx,'fake',{since:1})
  await runtime.transport.validate(signal(),true)
  assert.equal(recent().ready,false)
  assert.equal(await notify(option),'missed')
  assert.equal(sent.length,2)
})
