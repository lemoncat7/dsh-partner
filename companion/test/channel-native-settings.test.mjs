import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {Roster} from './roster.ts'; export {Channels} from './channels.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,Channels}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-native-settings'
const policy={allowDirect:true,groups:['331122'],mentionSender:false,groupReplies:true,
  attentionGroups:['331122'],communityGroups:['331122'],respondGroups:[],followGroups:[],relayGroups:[]}

// Isolated transport and inbox. Toggling a grant never sends a message.
function fixture(t,channel,{mirror=false,bound=true,host=true}={}) {
  const roster=new Roster(':memory:')
  roster.change('save',{entry:{id,name:'测试',group:'male'},creating:true},'test')
  const c={partner:id,channel,key:'link-00000000-0000-0000-0000-000000000001',
    enabled:true,version:1,allowDirect:true,senderId:bound?'222222':'',accountId:'111111',
    groups:[],targetId:'room',baseUrl:channel==='qq'?'ws://localhost:3001':'https://example.org',
    ...(channel==='qq' && {...policy,targetId:'',mirrorDirect:mirror})}
  roster.channels.save(c)
  const credentials={readRecord:async()=>({kind:'grant',payload:{...c,token:'mock'}})}
  let launches=0,started=false
  const adapters={createTransport() {
    launches++
    let first=true
    return {
      async validate(){return c.accountId},
      async poll(_,signal){
        started=true
        if (channel==='wechat' && first) {first=false;return {cursor:'test',messages:[]}}
        await once(signal,'abort')
        throw Error('closed')
      },
      close(){},
    }
  }}
  const native=host?()=>assert.fail('No message was sent'):undefined
  const service=new Channels({get:k=>k==='credentials'?credentials:{}},roster,{services:adapters,native})
  t.after(()=>{service.close();roster.close()})
  const read=()=>roster.channels.list(id)[0]
  const call=(op,fields={})=>service.manage({id,channel,op,version:read().version,...fields},
    new AbortController().signal).then(result=>result.channels[0])
  const start=async()=>{
    service.start()
    await t.waitFor(async()=>{assert.ok(started);assert.equal((await call('list')).status,'running')})
  }
  return {call,start,read,roster,launches:()=>launches}
}

for (const channel of ['qq','wechat','matrix','mattermost']) {
  test(channel+' native private access is explicit, replaces continuity and expires on disable',async t=>{
    const {call,start,read,launches,roster}=fixture(t,channel)
    const grant={nativeDirect:true}
    assert.equal(read().nativeDirect,undefined)
    await assert.rejects(call('native',grant),{status:409})
    await start()
    const previous=await call('share',{shareDirect:true})
    await assert.rejects(call('native',{...grant,senderId:'333333'}),{status:400})
    await assert.rejects(call('native',{nativeDirect:'yes'}),{status:409})
    const granted=await call('native',grant)
    assert.equal(granted.shareDirect,undefined)
    assert.equal(granted.nativeDirect,true)
    assert.equal((await call('native',grant)).version,granted.version)
    await assert.rejects(call('native',{nativeDirect:false,version:previous.version}),{status:409})
    await assert.rejects(call('share',{shareDirect:true}),{status:409})
    const off=await call('native',{nativeDirect:false})
    assert.equal(off.nativeDirect,undefined)
    assert.equal(off.shareDirect,undefined)
    roster.change('mind',{id,version:roster.mindVersion(id),op:'policy',policy:'paused'},'test')
    assert.equal((await call('native',grant)).nativeDirect,true)
    assert.equal(launches(),1)
    assert.equal((await call('disable')).nativeDirect,undefined)
    await assert.rejects(call('native',grant),{status:409})
    assert.equal((await call('enable')).nativeDirect,undefined)
  })
}

test('QQ sticker exclusions stay private and survive online edits, stopping and restarting',async t=>{
  const {call,start,read,roster}=fixture(t,'qq')
  const excludedStickerIds=['b'.repeat(32)]
  roster.channels.save({...read(),excludedStickerIds})
  await start()
  const rules={...policy,mirrorDirect:false}
  await assert.rejects(call('policy',{...rules,excludedStickerIds:[]}),{status:400})
  for (const [op,fields] of [['list'],['policy',rules],['disable'],['policy',{...rules,offline:true}],['enable']]) {
    assert.equal((await call(op,fields)).excludedStickerIds,undefined)
    assert.deepEqual(read().excludedStickerIds,excludedStickerIds)
  }
})

test('QQ online edits preserve dormant mirror choice and never restore revoked native access',async t=>{
  const {call,start}=fixture(t,'qq',{mirror:true})
  await start()
  await call('native',{nativeDirect:true})
  for (const fields of [{},{mirrorDirect:false}]) {
    const row=await call('policy',{...policy,...fields,mentionSender:true})
    assert.equal(row.mentionSender,true)
    assert.equal(row.nativeDirect,true)
    assert.equal(row.mirrorDirect,true)
  }
  const restored=await call('native',{nativeDirect:false})
  assert.equal(restored.mirrorDirect,true)
  await call('native',{nativeDirect:true})
  const stopped=await call('policy',{...policy,allowDirect:false})
  assert.equal(stopped.nativeDirect,undefined)
  assert.equal(stopped.mirrorDirect,undefined)
  await assert.rejects(call('native',{nativeDirect:true}),{status:409})
  const running=await call('policy',{...policy,mirrorDirect:false})
  assert.equal(running.nativeDirect,undefined)
  await assert.rejects(call('policy',{...policy,mirrorDirect:false,nativeDirect:true}),{status:400})
})

test('an unbound WeChat client or host without a native handler cannot grant direct access',async t=>{
  const wechat=fixture(t,'wechat',{bound:false})
  const matrix=fixture(t,'matrix',{host:false})
  await wechat.start()
  await matrix.start()
  await assert.rejects(wechat.call('native',{nativeDirect:true}),{status:409})
  await assert.rejects(matrix.call('native',{nativeDirect:true}),{status:503})
})

test('QQ offline drafts keep voice, faces and route preference, without granting access or launching a socket',async t=>{
  const {call,start,read,launches}=fixture(t,'qq',{mirror:true})
  await start()
  await call('native',{nativeDirect:true})
  const off=await call('disable')
  assert.equal(off.lastDirectMode,'native')
  const choices={facesEnabled:true,replyVoiceEnabled:true,replyVoiceGroupId:'331122',voiceCharacter:'id-1'}
  const rules={...policy,offline:true,mirrorDirect:true}
  await assert.rejects(call('policy',{...policy,mirrorDirect:true}),{status:400})
  for (const mismatch of [{accountId:'123456'},{nativeDirect:true},{voiceCharacter:'x <y>'},{replyVoiceEnabled:'1'},
    {replyVoiceGroupId:'123456'},{allGroups:['331122']},{allGroups:['111111']}]) {
    await assert.rejects(call('policy',{...rules,...mismatch}),{status:400})
  }
  assert.equal(read().version,off.version)
  const draft=await call('policy',{...rules,...choices})
  assert.equal(draft.enabled,false)
  assert.equal(draft.nativeDirect,undefined)
  assert.equal(draft.lastDirectMode,'native')
  await assert.rejects(call('policy',{...rules,version:off.version}),{status:409})
  await assert.rejects(call('voices',{groupId:'331122'}),{status:409})
  const retained=await call('policy',{...rules,mentionSender:true})
  for(const key in choices)assert.equal(retained[key],choices[key])
  assert.equal(launches(),1)
  const online=await call('enable')
  assert.equal(online.lastDirectMode,'native')
  assert.equal(online.nativeDirect,undefined)
  assert.equal(online.shareDirect,undefined)
  await assert.rejects(call('policy',rules),{status:400})
  const cleared=await call('policy',{...policy,mirrorDirect:true,replyVoiceGroupId:'',voiceCharacter:'',facesEnabled:false})
  assert.equal(cleared.replyVoiceGroupId,undefined)
  assert.equal(cleared.voiceCharacter,undefined)
  assert.equal(cleared.facesEnabled,false)
})

test('stopping a QQ private continuity grant leaves a reminder only',async t=>{
  const {call,start}=fixture(t,'qq')
  await start()
  await call('share',{shareDirect:true})
  const off=await call('disable')
  assert.equal(off.lastDirectMode,'share')
  assert.equal(off.shareDirect,undefined)
  assert.equal((await call('enable')).shareDirect,undefined)
})
