import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../dist/index.js'
import { qqSessionHost } from './qq-session-host.mjs'

const id='new-first'
const name='合成角色'
const owner='234567'
const account='123456'
const group='345678'
async function wait(check) {
  for(let i=0;i<200;i++){
    const value=await check()
    if (value) return value
    await delay(20)
  }
  throw Error('Fixture timed out')
}
async function fixture(t,withGroups=false) {
  const path=await mkdtemp(join(tmpdir(),'companion-channels-'))
  const workspace={id:'demo',path,sessionIds:[]}
  const native=withGroups?await qqSessionHost(name=>import('@deepseek-ai/'+name),workspace):undefined
  const vault=new Map()
  const prompts=[]
  const services={
    credentials:{
      readRecord:async k=>vault.get(k),
      async modifyRecord(k,f){assert.match(k,/^dsh-companions\/link-/);vault.set(k,await f(vault.get(k)))},
      async deleteRecord(k){vault.delete(k)},
    },
    connection:{admit:req=>({peer:{signal:new AbortController().signal,principal:{kind:req.role}}})},
    agentDefaultModel:{currentSelection:()=>({provider:'local',model:'test'})},
    llm:{async *stream(options){
      prompts.push(options)
      assert.deepEqual(options.tools,[])
      if(options.messages.at(-1).content[0].text==='等一下')await once(options.signal,'abort')
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text:'好呀。'}
      yield {type:'block-end',index:0,block:{type:'text',text:'好呀。'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }},
  }
  let handle,release
  async function mount(){
    release?.()
    const tasks=[]
    const ctx={get:k=>services[k],workspaceRegistry:{create:async()=>workspace,get:()=>workspace,archivedSessionIds:[]},
      effect:fn=>tasks.push(fn()),on:()=>()=>{},inject:(_,fn)=>fn(ctx),
      ...(native && {sessionController:native.controller,on:native.ctx.on.bind(native.ctx)}),
      systemPrompt:{section:()=>()=>{}}}
    services.webServer={register(route){handle=route.handler;return ()=>{}}}
    apply(ctx,{workspacePath:path})
    const result=await Promise.all(tasks)
    const stop=native?.ctx.on('llm/stream',options=>services.llm.stream(options))
    release=()=>{stop?.();result.reverse().forEach(fn=>fn())}
  }
  await mount()
  t.after(async()=>{release();await native?.close();await rm(path,{recursive:true,force:true})})
  async function call(action,data,status=200,role='owner'){
    const req=Object.assign(Readable.from(data?[JSON.stringify(data)]:[]),{
      url:'/api/companions/v1/'+action,method:data?'POST':'GET',headers:{'x-dsh-companions-request':'1'},role,
    })
    let code,payload
    await handle(req,{writeHead(s){code=s},end(text){payload=JSON.parse(text)}})
    assert.equal(code,status,action+' '+JSON.stringify(payload))
    return payload
  }
  await call('save',{creating:true,entry:{id,name,group:'female'},identity:{initialRelation:'私人约定',address:'测试称呼'}})
  const list=async()=> (await call('channels',{id,op:'list'})).channels
  const mind=()=>call('mind/'+id)
  const edit=async change=>call('mind',{...change,id,version:(await mind()).summary.version})
  return {call,list,edit,mind,mount,vault,prompts,path,native}
}

test('live loopback OneBot, reviewed memories, auth, group isolation, stop, restart and de-duplication',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const sends=[]
  let socket
  const actions={get_login_info:{user_id:+account},get_status:{online:true,good:true},get_friend_list:[{user_id:+owner}],
    get_group_list:[{group_id:+group}],get_group_member_info:{group_id:+group,user_id:+owner},
    send_private_msg:{message_id:5},send_group_msg:{message_id:6}}
  server.on('connection',(client,req)=>{
    assert.equal(new URL(req.url,'http://localhost').searchParams.get('access_token'),'mock-not-stored-in-sql')
    socket=client
    client.on('message',data=>{
      const {action,params,echo}=JSON.parse(data.toString())
      assert.ok(Object.hasOwn(actions,action))
      if(action.startsWith('send_'))sends.push({action,params})
      client.send(JSON.stringify({status:'ok',retcode:0,echo,data:actions[action]}))
    })
  })
  t.after(()=>{for(const client of server.clients)client.terminate();server.close()})
  const {call,list,edit,mind,mount,vault,prompts,path,native}=await fixture(t,true)
  const config={id,channel:'qq',baseUrl:'ws://127.0.0.1:'+server.address().port,token:'mock-not-stored-in-sql',
    senderId:owner,allowDirect:true,groups:[group],version:0}
  const op=(op,data={},status=200)=>call('channels',{...config,op,...data},status)
  await call('channels',{id,op:'list'},403,'share-viewer')
  assert.deepEqual(await list(),[])
  await op('save',{baseUrl:config.baseUrl+'?token=not-ok'},400)
  assert.deepEqual(await op('test'),{accountId:account})
  assert.equal(vault.size,0)
  const saved=await op('save')
  assert.equal(saved.channels[0].enabled,false)
  assert.equal(saved.channels[0].status,'stopped')
  const {version}=saved.channels[0]
  assert.equal(vault.size,1)
  assert.doesNotMatch(JSON.stringify(saved),/mock-not-stored-in-sql|link-/)
  assert.doesNotMatch(JSON.stringify(await call('state')),/mock-not-stored-in-sql|127\.0\.0\.1/)
  await op('enable',{version:0},409)
  await op('enable',{version,occupied:[account]},409)
  await call('save',{creating:true,entry:{id:'new-other',name:'第二位',group:'male'}})
  await op('save',{id:'new-other'},409)
  assert.equal(vault.size,1)
  await op('enable',{version})
  const running=()=>wait(async()=>(await list())[0]?.status==='running')
  await running()
  function receive(message_id,text,room=false,sender=owner,mentioned=true){
    socket.send(JSON.stringify({post_type:'message',self_id:+account,user_id:+sender,sender:{user_id:+sender},
      message_id,message_type:room?'group':'private',sub_type:room?'normal':'friend',time:Math.floor(Date.now()/1000),
      ...(room && {group_id:+group}),message:[...(room&&mentioned?[{type:'at',data:{qq:account}}]:[]),{type:'text',data:{text}}]}))
  }
  receive(1,'我喜欢蓝莓。')
  receive(1,'我喜欢蓝莓。')
  await wait(async()=>(await mind()).notes.length)
  assert.equal(prompts.length,1)
  assert.match(prompts[0].system,/私人约定/)
  assert.equal(sends[0].action,'send_private_msg')
  const note=(await mind()).notes[0]
  assert.equal(note.source,'direct')
  assert.equal(note.status,'pending')
  await edit({op:'confirm',noteId:note.id})
  await edit({op:'group',noteId:note.id,enabled:true})
  await edit({op:'add',kind:'fact',text:'绝不共享的记录'})
  receive(2,'无效发言',true,'423456')
  receive(3,'@机器人',true,owner,false)
  receive(4,'记住我喜欢酸奶。',true)
  await wait(async()=>(await mind()).notes.some(n=>n.source==='group'))
  assert.equal(native.submitted.length,1)
  assert.equal(prompts[1].model,'group')
  assert.equal(prompts.length,2)
  assert.equal(prompts[1].messages.length,1)
  assert.match(prompts[1].system,/我喜欢蓝莓/)
  assert.doesNotMatch(prompts[1].system,/私人约定|绝不共享|测试称呼/)
  assert.equal(sends[1].params.group_id,+group)
  await mount()
  await running()
  receive(1,'重复投递')
  receive(5,'等一下')
  await wait(()=>prompts.length===3)
  assert.equal(prompts[2].messages[0].content[0].text,'等一下')
  await op('disable',{version:(await list())[0].version})
  await wait(()=>prompts[2].signal.aborted)
  assert.equal(sends.length,2)
  assert.equal((await list())[0].status,'stopped')
  const data=await readFile(join(path,'.companions','roster.sqlite-wal'))
  assert.ok(!data.includes(Buffer.from(config.token)))
  await op('remove',{version:(await list())[0].version})
  assert.equal(vault.size,0)
  assert.deepEqual(await list(),[])
})

test('WeChat scan stays private, no messages before manual sender confirmation, deletion removes credentials',async t=>{
  const {call,list,vault,prompts}=await fixture(t)
  const op=(op,fields={},status=200)=>call('channels',{id,channel:'wechat',op,version:0,...fields},status)
  let read=0,sent=0
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const path=new URL(url).pathname.split('/').pop()
    if(path==='get_bot_qrcode')return Response.json({qrcode:'private-ticket',qrcode_img_content:'https://example.org/login'})
    if(path==='get_qrcode_status')return Response.json({status:'confirmed',ilink_bot_id:'bot',bot_token:'secret-wechat'})
    assert.equal(options.headers.authorization,'Bearer secret-wechat')
    if(path==='getupdates'){
      if(++read>2){await once(options.signal,'abort');throw Error()}
      return Response.json({get_updates_buf:'watermark',msgs:[{from_user_id:'verified-peer',message_id:String(read),
        to_user_id:'bot',context_token:'valid',message_type:1,message_state:2,create_time_ms:Date.now(),
        item_list:[{type:1,text_item:{text:'你好'}}]}]})
    }
    assert.equal(path,'sendmessage')
    assert.equal(JSON.parse(options.body).msg.to_user_id,'verified-peer')
    sent++
    return Response.json({ret:0})
  })
  const qr=await op('qr')
  assert.ok(qr.loginId)
  assert.equal(qr.qrContent,'https://example.org/login')
  assert.doesNotMatch(JSON.stringify(qr),/private-ticket/)
  assert.equal((await op('scan',{loginId:'wrong'})).phase,'expired')
  const result=await op('scan',{loginId:qr.loginId})
  assert.equal(result.phase,'confirmed')
  assert.doesNotMatch(JSON.stringify(result),/secret-wechat/)
  await op('enable',{version:result.channels[0].version})
  await wait(async()=>(await list())[0].candidate==='verified-peer')
  assert.equal(sent,0)
  assert.equal(prompts.length,0)
  const {version}= (await list())[0]
  await op('bind',{senderId:'other',version},409)
  await op('bind',{senderId:'verified-peer',version})
  await wait(()=>sent===1)
  await call('remove',{id})
  assert.equal(vault.size,0)
  assert.equal(prompts.length,1)
})
