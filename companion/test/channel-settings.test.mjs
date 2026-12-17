import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {ChannelStore} from './channel-store.ts';export {Channels} from './channels.ts';export {configure,directSettings,endpoint} from './channel-adapters/settings.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {ChannelStore,Channels,configure,directSettings,endpoint}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const id='new-settings'
const group='432100'
const qq={partner:id,channel:'qq',version:3,key:'link-01234567-1234-1234-1234-123456789012',
  enabled:true,accountId:'111111',senderId:'222222',baseUrl:'ws://chat.invalid',targetId:'',
  allowDirect:true,groups:[group],attentionGroups:[group],communityGroups:[group],mentionSender:false,
  replyVoiceEnabled:true,voiceCharacter:'voice-1',replyVoiceGroupId:group,
  autonomousActions:true,enabledActions:['get_qzone_feeds'],qzoneVisibility:4}
const access={native:true,running:true,memory:true}
function storage(t) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  return {db,channels:new ChannelStore(db),writes:()=>db.prepare('SELECT total_changes() AS n').get().n}
}

test('empty channel reads leave the schema untouched and do not query a missing table',t=>{
  const {db,channels,writes}=storage(t)
  const queries=t.mock.method(db,'prepare')
  assert.equal(channels.get(id,'qq'),undefined)
  assert.deepEqual(channels.notificationRows(id),[])
  assert.deepEqual(channels.list(),[])
  assert.equal(queries.mock.callCount(),0)
  assert.equal(writes(),0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n,0)
})

test('single-platform lookup reads only the selected binding and returns an isolated snapshot',t=>{
  const {db,channels,writes}=storage(t)
  channels.save(qq)
  // Simulate unrelated legacy rows that cannot be decoded by this build.
  const insert=db.prepare("INSERT INTO companion_channels(partner,platform,config) VALUES(?,?,'unreadable')")
  insert.run(id,'wechat')
  insert.run('new-other','qq')
  const before=writes()
  const statements=t.mock.method(db,'prepare')
  const snapshot=channels.get(id,'qq')
  assert.deepEqual(snapshot,qq)
  assert.equal(statements.mock.callCount(),1)
  snapshot.groups.length=0
  assert.deepEqual(channels.get(id,'qq'),qq)
  assert.equal(channels.get(id,'matrix'),undefined)
  assert.equal(writes(),before)
})

test('legacy QQ form retains same-owner grants, while another sender or endpoint must opt in again',()=>{
  const old=structuredClone(qq)
  const base={baseUrl:qq.baseUrl+'/',senderId:qq.senderId,groups:[group],allowDirect:true}
  const updated=configure('qq',base,old)
  for (const key of ['attentionGroups','communityGroups','mentionSender','replyVoiceEnabled','voiceCharacter',
    'replyVoiceGroupId','autonomousActions','enabledActions','qzoneVisibility','accountId','baseUrl'])
    assert.deepEqual(updated[key],old[key])
  updated.enabledActions.length=0
  updated.groups.length=0
  for (const change of [{senderId:'333333'},{baseUrl:'wss://other.invalid'}]) {
    const moved=configure('qq',{...base,...change},old)
    assert.equal(moved.accountId,old.accountId)
    for (const key of ['voiceCharacter','communityGroups','enabledActions','autonomousActions'])assert.equal(moved[key],undefined)
    assert.throws(()=>configure('qq',{...base,...change,autonomousActions:true,enabledActions:qq.enabledActions,qzoneVisibility:4},old),{status:400})
  }
  assert.deepEqual(old,qq)
})

test('route changes preserve unrelated settings, reject invalid switches and do not revive old sharing',()=>{
  const old={...qq,shareDirect:true,lastDirectMode:'share'}
  const enable={op:'native',nativeDirect:true}
  const native=directSettings(old,enable,access)
  assert.deepEqual(native,{...qq,nativeDirect:true,version:4})
  assert.strictEqual(directSettings(native,enable,access),native)
  const share={op:'share',shareDirect:true}
  assert.throws(()=>directSettings(native,share,access),{status:409})
  assert.throws(()=>directSettings(old,{...enable,senderId:'333333'},access),{status:400})
  assert.throws(()=>directSettings(old,enable,{...access,native:false}),{status:503})
  assert.throws(()=>directSettings(old,enable,{...access,running:false}),{status:409})
  const disabled=directSettings(native,{op:'native',nativeDirect:false},{...access,running:false})
  assert.deepEqual(disabled,{...qq,version:5})
  assert.throws(()=>directSettings(disabled,share,{...access,memory:false}),{status:409})
  assert.deepEqual(old,{...qq,shareDirect:true,lastDirectMode:'share'})
})

test('account settings retain endpoint restrictions, fixed DM IDs and QR-only WeChat binding',()=>{
  assert.equal(endpoint('https://ilinkai.weixin.qq.com/','wechat'),'https://ilinkai.weixin.qq.com')
  for (const url of ['http://wechat.com','https://wechat.com.invalid','https://wechat.com:9001'])
    assert.throws(()=>endpoint(url,'wechat'),{status:400})
  assert.throws(()=>configure('wechat',{}),{status:400})
  for(const url of ['https://chat.invalid','ws://user@chat.invalid','ws://chat.invalid?value=x','ws://chat.invalid#x'])
    assert.throws(()=>endpoint(url,'qq'),{status:400})
  for (const channel of ['matrix','mattermost']) {
    const body={senderId:'owner',targetId:'dm',baseUrl:'https://chat.invalid'}
    assert.deepEqual(configure(channel,body),{...body,channel,groups:[],allowDirect:true,accountId:''})
    assert.throws(()=>configure(channel,{...body,targetId:''}),{status:400})
  }
})

function service(t) {
  const {db,channels,writes}=storage(t)
  db.exec('CREATE TABLE retired(id TEXT PRIMARY KEY)')
  const calls={read:0,erase:0,open:0,poll:0,close:0,modelClose:0}
  let record={kind:'grant',payload:{partner:id,channel:'qq',baseUrl:qq.baseUrl,accountId:qq.accountId,token:'fixture'}}
  const vault={readRecord(){calls.read++;return record},async deleteRecord(){calls.erase++},
    async modifyRecord(_,update){record=await update(record)}}
  const ctx={get:name=>name==='credentials'?vault:{}}
  const roster={channels,channelProfile:()=>({memory:true,identity:{}}),linkedSession:()=>undefined}
  const model={enable(){},close(){calls.modelClose++}}
  const services={createTransport(){
    calls.open++
    return {
      async validate(){return qq.accountId},
      async poll(_,signal){calls.poll++;await once(signal,'abort');throw signal.reason},
      close(){calls.close++},
    }
  }}
  const api=new Channels(ctx,roster,{model,services})
  t.after(()=>api.close())
  return {db,channels,writes,api,calls,record:()=>record}
}

test('unknown channel settings are rejected before any connection, storage write or credential lookup',async t=>{
  const {api,calls,channels,writes}=service(t)
  const reads=t.mock.method(channels,'get')
  for (const channel of ['constructor','__proto__','unsupported',null,42]) {
    await assert.rejects(api.manage({id,channel,op:'save',version:0},AbortSignal.timeout(1000)),{status:400})
  }
  assert.equal(reads.mock.callCount(),0)
  assert.equal(calls.read+calls.open+writes(),0)
})

test('a failed replacement keeps the saved account, advanced settings and previous grant together',async t=>{
  const {db,channels,api,calls,record}=service(t)
  const previous=structuredClone(record())
  const saved={...qq,enabled:false}
  channels.save(saved)
  db.exec("CREATE TRIGGER reject_save BEFORE UPDATE ON companion_channels BEGIN SELECT RAISE(ABORT,'save interrupted'); END")
  const request={op:'save',id,channel:'qq',version:qq.version,baseUrl:qq.baseUrl,
    senderId:qq.senderId,token:'fixture-replacement',allowDirect:true,groups:qq.groups}
  await assert.rejects(api.manage({...request,version:1},AbortSignal.timeout(1000)),{status:409})
  assert.equal(calls.read+calls.open,0)
  await assert.rejects(api.manage(request,AbortSignal.timeout(1000)),/save interrupted/)
  assert.equal(calls.open,1)
  assert.equal(calls.close,1)
  assert.deepEqual(record(),previous)
  assert.deepEqual(channels.get(id,'qq'),saved)
})

test('starting or closing twice opens one listener and closes it exactly once, without changing saved settings',async t=>{
  const {api,calls,channels,writes}=service(t)
  channels.save(qq)
  const before=writes()
  const list=t.mock.method(channels,'list')
  api.start()
  api.start()
  await tick()
  assert.equal(calls.poll,1)
  api.close()
  api.close()
  api.start()
  await tick()
  assert.deepEqual(calls,{read:1,erase:0,open:1,poll:1,close:1,modelClose:1})
  assert.equal(list.mock.callCount(),1)
  assert.equal(writes(),before)
  assert.deepEqual(channels.get(id,'qq'),qq)
})

test('a repeated start while retiring a binding never schedules a second removal',async t=>{
  const {api,db,channels,calls}=service(t)
  channels.save(qq)
  db.prepare('INSERT INTO retired VALUES(?)').run(id)
  api.start()
  api.start()
  await tick()
  assert.equal(calls.erase,1)
  assert.equal(calls.open+calls.read,0)
  assert.equal(channels.get(id,'qq'),undefined)
})
