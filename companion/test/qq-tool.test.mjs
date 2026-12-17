import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {WebSocketServer} from 'ws'
import {build} from 'esbuild'

const bundle=await build({stdin:{resolveDir:fileURLToPath(new URL('../src',import.meta.url)),contents:
  "export {Roster} from './roster.ts';export {Channels} from './channels.ts';export {invokeQQ} from './qq-tool.ts'"},
  format:'esm',bundle:true,platform:'node',packages:'external',write:false})
const {Roster,Channels,invokeQQ}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-snow-test',group='333333',sender='222222',bot='111111'
const signal=new AbortController().signal
const base={allowDirect:true,mirrorDirect:false,groups:[group],relayGroups:[],attentionGroups:[],communityGroups:[],followGroups:[],respondGroups:[]}
const grants={autonomousActions:true,qzoneVisibility:64,enabledActions:['send_qzone_msg','get_group_info','send_group_ai_record']}
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'qq-snow-')), db=join(root,'roster.sqlite')
  const roster=new Roster(db)
  roster.change('save',{entry:{id,name:'小满',group:'male'},creating:true},'')
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const requests=[],vault=new Map(),clients=[]
  const creds={readRecord:async k=>vault.get(k),modifyRecord:async(k,fn)=>vault.set(k,await fn(vault.get(k))),deleteRecord:async k=>vault.delete(k)}
  server.on('connection',socket=>{
    clients.push(socket)
    socket.on('message',raw=>{
      const {action,params,echo}=JSON.parse(String(raw))
      requests.push({action,params})
      const results={get_login_info:{user_id:+bot},get_status:{online:true,good:true},get_group_list:[{group_id:+group}],
        get_group_member_info:{group_id:+group,user_id:+sender},get_friend_list:[{user_id:+sender}],
        send_qzone_msg:{tid:'simulated',token:'internal-only'},get_group_info:{group_id:+group},send_group_ai_record:{message_id:8654}}
      assert.ok(Object.hasOwn(results,action),action)
      if (params.content==='lost'){socket.close();return}
      const fail=params.content==='refused'
      socket.send(JSON.stringify({status:fail?'failed':'ok',retcode:fail?403:0,data:results[action],echo}))
    })
  })
  const channels=new Channels({get:k=>k==='credentials'?creds:{}},roster,{workspace:root})
  t.after(async()=>{
    channels.close()
    for(const client of server.clients)client.terminate()
    server.close()
    roster.close()
    await rm(root,{recursive:true,force:true})
  })
  const read=()=>roster.channels.list(id)[0]
  const call=(op,fields={})=>channels.manage({id,op,channel:'qq',version:read()?.version??0,...fields},signal)
  const connect={baseUrl:'ws://127.0.0.1:'+server.address().port,token:'fake',senderId:sender,...base}
  await call('save',connect)
  const start=async()=>{
    await call('enable')
    await t.waitFor(async()=>assert.equal((await call('list')).channels[0].status,'running'))
  }
  const invoke=(firstId='original')=>{
    const work={agent:{session:{id:'test-session'}},firstId,partner:id,valid:()=>true,signal,qq:channels.snowluma(id)}
    return (args,callId='call-1')=>invokeQQ(work,args,callId,signal)
  }
  return {call,start,invoke,root,db,channels,read,connect,clients,requests}
}
const post=content=>({action:'call',operation:'send_qzone_msg',params:{content}})
test('QQ grants are offline settings, preserve old clients and disallow undeclared operations or inherited permissions',async t=>{
  const {call,start,channels,connect,read,clients,requests}=await fixture(t)
  const {qqCatalog}=await call('list')
  assert.equal(qqCatalog.categories.length,11)
  assert.equal(qqCatalog.actions.length,94)
  assert.equal(qqCatalog.actions.some(a=>a.schema),false)
  const offline={...base,...grants,offline:true}
  const n=requests.length
  await assert.rejects(call('qq-history',{params:{}}),{status:400})
  await assert.rejects(call('qq-legacy'))
  for (const invalid of [{enabledActions:['send_private_msg']},{enabledActions:['unknown']},{enabledActions:'get_msg'},
    {autonomousActions:'yes'},{qzoneVisibility:32},{qzoneVisibility:undefined}])
    await assert.rejects(call('policy',{...offline,...invalid}),{status:400})
  await call('policy',offline)
  assert.deepEqual((await call('qq-history')).items,[])
  assert.equal(channels.snowluma(id),undefined)
  await call('policy',{...base,offline:true,facesEnabled:true})
  assert.deepEqual(read().enabledActions,grants.enabledActions)
  assert.equal(read().qzoneVisibility,64)
  assert.equal(requests.length,n)
  await assert.rejects(call('save',{...connect,...grants,senderId:'777777'}),{status:400})
  await start()
  const active=channels.snowluma(id)
  assert.ok(active?.current())
  await call('policy',{...base,...grants,autonomousActions:false})
  assert.ok(!active.current())
  assert.equal(channels.snowluma(id),undefined)
  assert.deepEqual(read().enabledActions,grants.enabledActions)
  await call('policy',{...base,...grants})
  const renewed=channels.snowluma(id)
  assert.ok(renewed.current())
  assert.ok(!active.current())
  assert.equal(clients.length,3)
  const run={agent:{session:{id:'one'}},partner:id,signal,valid:()=>true,qq:renewed,firstId:'new-call'}
  assert.equal((await invokeQQ(run,post('模拟重新授权'),'send',signal)).status,'confirmed')
  assert.equal(clients.length,3)
})
test('local OneBot connection runs authorized group, space and voice operations and stores only compact write receipts',async t=>{
  const {call,start,invoke,requests,channels,db}=await fixture(t)
  await call('policy',{...base,...grants,offline:true,voiceCharacter:'voice-a'})
  await start()
  const run=invoke()
  const count=requests.length
  assert.equal((await run({action:'list'})).actions.length,3)
  assert.equal((await run({action:'describe',operation:'send_qzone_msg'})).parameters.properties.ugc_right.default,64)
  assert.equal((await run({action:'describe',operation:'send_group_ai_record'})).parameters.properties.character.default,'voice-a')
  await assert.rejects(run({action:'call',operation:'get_login_info'}),/未授权/)
  await assert.rejects(run({action:'call',operation:'get_group_info',params:{group_id:555555}}),/未授权/)
  assert.equal(requests.length,count)
  const groupInfo=await run({action:'call',operation:'get_group_info',params:{group_id:+group}})
  assert.equal(groupInfo.result.group_id,+group)
  assert.deepEqual((await call('qq-history')).items,[])
  assert.deepEqual((await run(post('模拟动态'))).result,{tid:'simulated'})
  assert.deepEqual(requests.find(r=>r.action==='send_qzone_msg').params,{content:'模拟动态',ugc_right:64})
  assert.equal((await run(post('模拟动态'),'new-call')).duplicate,true)
  assert.equal((await run(post('another body'))).duplicate,true)
  assert.equal(requests.filter(r=>r.action==='send_qzone_msg').length,1)
  await run({action:'call',operation:'send_group_ai_record',params:{group_id:+group,text:'语音'}},'call-2')
  assert.equal(requests.find(r=>r.action==='send_group_ai_record').params.character,'voice-a')
  await assert.rejects(run(post('refused'),'call-3'),/失败/)
  const {items}=await call('qq-history')
  assert.deepEqual(items.map(r=>r.status),['failed','confirmed','confirmed'])
  assert.deepEqual(Object.keys(items[0]).sort(),['action','at','status'])
  const again=new Roster(db)
  try {
    assert.deepEqual(again.channels.qqHistory(again.channels.list(id)[0]),items)
  } finally {again.close()}
  await call('policy',{...base,...grants,enabledActions:[]})
  await assert.rejects(run(post('stale'),'call-4'),/授权/)
  assert.equal(channels.snowluma(id),undefined)
  assert.equal(requests.filter(r=>r.action==='send_qzone_msg').length,2)
  await call('disable')
  await call('remove')
  assert.equal(channels.snowluma(id),undefined)
})
test('missing SnowLuma write confirmation is recorded once without replay',async t=>{
  const {call,start,invoke,requests}=await fixture(t)
  await call('policy',{...base,...grants,offline:true})
  await start()
  await assert.rejects(invoke()(post('lost')),/未确认/)
  assert.deepEqual((await call('qq-history')).items.map(r=>r.status),['unknown'])
  assert.equal(requests.filter(r=>r.action==='send_qzone_msg').length,1)
})
