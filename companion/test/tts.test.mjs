import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:`export { Roster } from './roster.ts'
    export { TtsService } from './tts/index.ts'
    export { TtsStore } from './tts/store.ts'
    export { ChannelOutbox } from './channel-runtime/outbox.ts'`,
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,TtsService,TtsStore,ChannelOutbox}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-first',other='new-other',legacyId='companion-default'
const signal=()=>AbortSignal.timeout(5000)
const audio=Buffer.concat([Buffer.from('ID3'),Buffer.alloc(64,42)])
const binary=()=>new Response(audio,{headers:{'Content-Type':'audio/mpeg'}})
const profile={name:'BreezeBlue',provider:'breezeblue',endpoint:'https://voice.invalid',voice:'yue',
  model:'breeze-tts-2',format:'mp3',speed:1.15,instructions:'轻声',apiKey:'mock-service-key'}
const connection=(channel='qq',patch={})=>({partner:id,key:'connection-'+channel,channel,version:1,enabled:true,
  senderId:'111111',accountId:'222222',baseUrl:'https://test.invalid',targetId:'',groups:[],allowDirect:true,...patch})

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'companions-tts-test-'))
  const workspace=join(root,'dsh-companions')
  const roster=new Roster(':memory:')
  const controller=new AbortController()
  t.after(async()=>{controller.abort();roster.close();await rm(root,{recursive:true,force:true})})
  roster.change('save',{entry:{id,name:'星星',group:'female'},creating:true},'')
  roster.change('save',{entry:{id:other,name:'晨风',group:'male'},creating:true},'')
  const records=new Map(),requests=[],sent=[]
  const credentials={
    readRecord:key=>records.get(key),
    async modifyRecord(key,edit){records.set(key,await edit(records.get(key)))},
    async deleteRecord(key){records.delete(key)},
  }
  const ctx={get:key=>key==='credentials'?credentials:undefined}
  const f={root,workspace,roster,records,requests,sent,credentials,controller,respond:binary}
  const create=(store=roster.tts)=>new TtsService(ctx,store,workspace,controller.signal,()=>false,async(url,options)=>{
    requests.push({url,...options,json:JSON.parse(options.body)})
    return f.respond()
  })
  const tts=create()
  const manage=(op,body={})=>tts.manage({op,id,...body},signal())
  const save=(patch={})=>manage('save',{profile:{...profile,...patch}})
  const configure=async(profileId,channel='qq',patch={})=>{
    const row=(await manage('list')).channels.find(c=>c.channel===channel)
    return manage('configure',{...row,channel,enabled:true,profileId,...patch})
  }
  const enable=async(channel='qq',patch={})=>{
    const {savedId}=await save()
    roster.channels.save(connection(channel))
    return configure(savedId,channel,patch)
  }
  const message=(patch={})=>({partner:id,channel:'qq',text:'今晚一起去看星星',routeId:'group-1',inputId:'incoming-42',
    signal:signal(),guard(){},async send(data,s,guard,file){
      s.throwIfAborted()
      guard()
      sent.push({data,file})
      return '1221'
    },...patch})
  return Object.assign(f,{create,tts,manage,save,configure,enable,message})
}

test('disabled discovery makes no SQLite or credential reads even with several saved profiles',async t=>{
  const {roster,tts,manage,save,credentials}=await fixture(t)
  assert.equal(roster.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'companion_tts_%'").get().n,0)
  assert.deepEqual((await manage('list')).profiles,[])
  assert.deepEqual(tts.status(id,'qq'),{enabled:false})
  const saved=await save()
  await save({name:'手动试听'})
  await manage('configure',{...saved.channels[0],profileId:saved.savedId,enabled:false})
  const before=roster.db.prepare
  roster.db.prepare=()=>assert.fail('discovery touched SQLite')
  credentials.readRecord=()=>assert.fail('discovery touched credentials')
  for(let i=0;i<100;i++)for(const channel of ['qq','wechat','matrix'])assert.deepEqual(tts.status(id,channel),{enabled:false})
  roster.db.prepare=before
})

test('offering TTS to an active group uses no SQL, vault or network and forgets revoked bindings',async t=>{
  const {roster,enable,tts,configure,credentials,requests,create}=await fixture(t)
  const {profiles:[p]}=await enable()
  const config=roster.channels.get(id,'qq')
  const reloaded=create(new TtsStore(roster.db,roster.channels))
  const outbox=new ChannelOutbox({},roster,()=>config)
  const event={senderId:config.senderId,id:'event',groupId:'room-1',text:'早上好'}
  const route={config,event,digest:'digest',safe:()=>true,link:{sendAudio:()=>assert.fail('unexpected send')}}
  const before=roster.db.prepare
  try {
    roster.db.prepare=()=>assert.fail('discovery touched SQLite')
    credentials.readRecord=()=>assert.fail('discovery touched credentials')
    for(let i=0;i<100;i++)assert.ok(outbox.voice(route,i%2?tts:reloaded))
    assert.equal(tts.offered({...config,senderId:'333333'}),false)
    assert.equal(tts.offered({...config,enabled:false}),false)
  } finally {roster.db.prepare=before}
  roster.channels.save(connection('qq',{version:2,groups:['123456']}))
  assert.equal(tts.offered(config),true)
  roster.channels.save(connection('qq',{version:3,senderId:'333333'}))
  roster.channels.save(connection('qq',{version:4}))
  assert.equal(tts.offered(config),false)
  await configure(p.id)
  assert.equal(tts.offered(config),true)
  roster.channels.remove(id,'qq')
  assert.equal(tts.offered(config),false)
  assert.equal(requests.length,0)
})

test('save, update and deletion keep provider secrets in the vault and block stale edits or key forwarding',async t=>{
  const {manage,save,configure,records,roster}=await fixture(t)
  const view=await save({credentialId:'untrusted-id'})
  const [p]=view.profiles
  assert.equal(p.credentialConfigured,true)
  assert.doesNotMatch(JSON.stringify([view,roster.snapshot(),roster.tts.profiles(id)]),/mock-service-key|untrusted-id/)
  assert.doesNotMatch(JSON.stringify(view),/credentialId/)
  assert.match([...records.keys()][0],/^dsh-companions-tts\//)
  await assert.rejects(manage('save',{profile:p}),/变化/)
  const edit={...p,expectedUpdatedAt:p.updatedAt}
  await assert.rejects(manage('save',{profile:{...edit,endpoint:'https://different.invalid'}}),/重新填写密钥/)
  await assert.rejects(manage('save',{profile:{...edit,provider:'openai'}}),/重新填写密钥/)
  await assert.rejects(manage('save',{id:other,profile:edit}),/找不到/)
  await assert.rejects(configure(p.id),/绑定渠道/)
  await assert.rejects(manage('configure',{channel:'matrix',enabled:true}),/暂不支持/)
  const saved=await manage('save',{profile:{...edit,apiKey:'mock-new-key',voice:'xiao'}})
  assert.equal(saved.profiles[0].voice,'xiao')
  assert.equal(records.size,1)
  assert.equal([...records.values()][0].payload.key,'mock-new-key')
  await assert.rejects(manage('remove',{profileId:p.id,expectedUpdatedAt:p.updatedAt}),/变化/)
  await manage('remove',{profileId:p.id,expectedUpdatedAt:saved.profiles[0].updatedAt})
  assert.equal(records.size,0)
})

test('QQ and WeChat assignments are independent, versioned and revoked on a rebind or removal',async t=>{
  const {enable,manage,configure,tts,roster}=await fixture(t)
  const result=await enable('qq',{voice:'小风'})
  const [saved]=result.profiles
  assert.deepEqual(tts.status(id,'qq'),{enabled:true,provider:'breezeblue',name:'BreezeBlue',voice:'小风'})
  assert.equal(tts.status(other,'qq').enabled,false)
  assert.equal(tts.status(id,'wechat').enabled,false)
  await assert.rejects(manage('remove',{profileId:saved.id,expectedUpdatedAt:saved.updatedAt}),/停用/)
  const old=result.channels[0]
  await configure(saved.id,'qq',{voice:'清晨'})
  await assert.rejects(manage('configure',old),/变化/)
  roster.channels.save(connection('wechat'))
  await configure(saved.id,'wechat')
  roster.channels.save(connection('qq',{senderId:'333333',version:2}))
  roster.channels.save(connection('qq',{version:3}))
  assert.equal(tts.status(id,'qq').enabled,false)
  assert.equal(tts.status(id,'wechat').voice,'yue')
  roster.channels.remove(id,'wechat')
  roster.channels.save(connection('wechat'))
  assert.equal(tts.status(id,'wechat').enabled,false)
  await manage('remove',{profileId:saved.id,expectedUpdatedAt:saved.updatedAt})
  assert.equal((await manage('list')).channels.every(c=>!c.profileId),true)
})

test('voice settings distinguish saved assignments from usable direct and group routes without external reads',async t=>{
  const {enable,manage,roster,requests}=await fixture(t)
  await enable('qq')
  const read=async()=>{
    const {enabled,channelEnabled,direct,group}= (await manage('list')).channels.find(c=>c.channel==='qq')
    return {enabled,channelEnabled,direct,group}
  }
  assert.deepEqual(await read(),{enabled:true,channelEnabled:true,direct:false,group:false})
  roster.channels.save(connection('qq',{version:2,groups:['room-1']}))
  assert.deepEqual(await read(),{enabled:true,channelEnabled:true,direct:false,group:true})
  roster.channels.save(connection('qq',{version:3,groups:['room-1'],groupReplies:false,nativeDirect:true}))
  assert.deepEqual(await read(),{enabled:true,channelEnabled:true,direct:true,group:false})
  roster.channels.save(connection('qq',{version:4,groups:['room-1'],nativeDirect:true,enabled:false}))
  assert.deepEqual(await read(),{enabled:true,channelEnabled:false,direct:false,group:false})
  assert.equal(requests.length,0)
})

test('BreezeBlue and OpenAI previews do not touch the transport',async t=>{
  const {save,requests,sent,manage}=await fixture(t)
  const preview=async patch=>{
    const {savedId}=await save(patch)
    const result=await manage('preview',{profileId:savedId,text:'一个"测试"'})
    assert.deepEqual(result,{mediaType:'audio/mpeg',base64:audio.toString('base64')})
    return requests.at(-1)
  }
  const breeze=await preview({})
  assert.equal(breeze.url,'https://voice.invalid/v1/text-to-speech/yue?output_format=mp3&delivery=sync')
  assert.equal(breeze.headers['xi-api-key'],'mock-service-key')
  assert.equal(breeze.redirect,'error')
  assert.equal(breeze.json.voice_settings.speed,1.15)
  const openai=await preview({provider:'openai',endpoint:'https://voice.invalid/v1/'})
  assert.equal(openai.url,'https://voice.invalid/v1/audio/speech')
  assert.equal(openai.headers.Authorization,'Bearer mock-service-key')
  assert.equal(openai.json.input,'一个"测试"')
  assert.equal(sent.length,0)
})

test('custom HTTP templates preserve typed speed, use nested base64 fields and reject non-audio',async t=>{
  const f=await fixture(t)
  f.respond=()=>Response.json({value:{data:audio.toString('base64')}})
  const {savedId}=await f.save({provider:'http',apiKey:'',authHeader:'X-API',authPrefix:'',
    bodyTemplate:'{"input":{"script":"{{text}}","speed":"{{speed}}"}}',responseMode:'base64',responsePath:'value.data'})
  const preview=text=>f.manage('preview',{profileId:savedId,text})
  const output=await preview('hello "world"')
  assert.equal(output.base64,audio.toString('base64'))
  assert.deepEqual(f.requests[0].json,{input:{script:'hello "world"',speed:1.15}})
  assert.deepEqual(f.requests[0].headers,{'Content-Type':'application/json'})
  f.respond=()=>Response.json({value:{data:'ZW1wdHk='}})
  await assert.rejects(preview('失败'),/WAV/)
  f.respond=()=>new Response('bad',{status:401})
  await assert.rejects(preview('拒绝'),/401/)
  await assert.rejects(preview('x'.repeat(201)),/200/)
  assert.equal(f.requests.length,3)
})

test('import copies only selected service credentials and default voices, keeps them disabled and never mutates old storage',async t=>{
  const {root,records,requests,sent,manage,roster,tts}=await fixture(t)
  const {apiKey,...row}=profile
  records.set('dsh-partner-tts/service-1',{kind:'grant',payload:{key:apiKey}})
  const original={schemaVersion:14,companions:[
    {id:legacyId,ttsProfiles:[{...row,id:'voice-1',credentialId:'service-1'},
      {...row,id:'voice-2',credentialId:'missing-key',name:'另一个'}]},
    {id:'private',ttsProfiles:[{...row,id:'private',credentialId:'different'}]}],
    channels:[
      {platform:'qq',accountId:'222222',companionId:legacyId,tts:{enabled:true,profileId:'voice-1',voice:'原 QQ 音色'}},
      {platform:'qq',accountId:'someone-else',companionId:legacyId,tts:{enabled:true,profileId:'voice-1',voice:'其他账号'}},
      {companionId:legacyId,tts:{enabled:true,profileId:'voice-1',voice:'原微信音色'}},
      {platform:'qq',companionId:'private',tts:{enabled:true,profileId:'voice-1',voice:'其他伙伴'}}]}
  const file=join(root,'partner/state.json')
  await mkdir(join(root,'partner'))
  await writeFile(file,JSON.stringify(original))
  roster.channels.save(connection())
  const imported=await manage('import',{legacyId,endpoint:'https://changed.invalid',enabled:true})
  assert.equal(imported.imported,2)
  assert.equal(imported.missingKeys,1)
  assert.equal(imported.profiles[0].credentialConfigured,true)
  assert.equal(imported.profiles[1].missingKey,true)
  assert.equal(imported.profiles[0].endpoint,profile.endpoint)
  assert.equal(imported.channels[0].voice,'原 QQ 音色')
  assert.equal(imported.channels[1].voice,'原微信音色')
  assert.equal(imported.channels.every(c=>!c.enabled && c.profileId===imported.profiles[0].id),true)
  assert.equal(tts.status(id,'qq').enabled,false)
  assert.equal((await manage('import',{legacyId})).imported,0)
  assert.equal((await manage('list',{id:other})).profiles.length,0)
  assert.equal(await readFile(file,'utf8'),JSON.stringify(original))
  assert.equal(records.size,2)
  assert.equal(records.get('dsh-partner-tts/service-1').payload.key,apiKey)
  assert.doesNotMatch(JSON.stringify(imported),/service-1|mock-service-key|missing-key|credentialId|其他伙伴|其他账号/)
  await assert.rejects(manage('configure',{...imported.channels[0],enabled:true,profileId:imported.profiles[1].id}),/补填/)
  await assert.rejects(manage('import',{legacyId:'../bad'}))
  assert.equal(requests.length+sent.length,0)
  records.delete('dsh-partner-tts/service-1')
  await manage('preview',{profileId:imported.profiles[0].id,text:'检查迁入后的独立凭据'})
  assert.equal(requests[0].headers['xi-api-key'],apiKey)
})

test('verified storage-v1 manifest for companion-default copies profiles atomically and rolls back a failed migration',async t=>{
  const {root,manage,requests,records,credentials}=await fixture(t)
  const cwd=process.cwd()
  process.chdir(root)
  try {
    const folder=join(root,'partner/storage-v1'),source=join(root,'partners',legacyId,'.partner/state')
    await mkdir(folder,{recursive:true})
    await mkdir(source,{recursive:true})
    const put=(file,value)=>writeFile(file,JSON.stringify(value))
    await put(join(root,'partner/storage-config.json'),{storageVersion:1,workspaceRoot:root,transactionId:'migrate'})
    await put(join(folder,'migration-owner.json'),{transactionId:'migrate'})
    const {apiKey,...row}=profile
    const profiles=['one','two'].map(id=>({...row,id,credentialId:id,updatedAt:1}))
    const state={companions:[{id:legacyId,ttsProfiles:profiles}],channels:[]}
    const hash=createHash('sha256').update(JSON.stringify(state)).digest('hex')
    const path=join(source,hash+'.json')
    await put(path,state)
    await put(join(folder,'state.json'),{version:1,privateRefs:[{id:legacyId,hash}]})
    for(const p of profiles)records.set('dsh-partner-tts/'+p.id,{kind:'grant',payload:{key:apiKey}})
    const original=credentials.modifyRecord
    let writes=0
    credentials.modifyRecord=async(...args)=>{
      if(++writes===2)throw Error('simulated vault failure')
      return original(...args)
    }
    await assert.rejects(manage('import',{legacyId}),/凭据库/)
    assert.equal(records.size,2)
    assert.equal((await manage('list')).profiles.length,0)
    credentials.modifyRecord=original
    const imported=await manage('import',{legacyId})
    assert.equal(imported.imported,2)
    assert.equal(records.size,4)
    assert.equal(requests.length,0)
    await put(path,{...state,channels:[{unexpected:true}]})
    await assert.rejects(manage('import',{legacyId}),/无法核对/)
  } finally {process.chdir(cwd)}
})

test('concurrent speech, replay and hot reload send once, store only receipt metadata and allow distinct short replies',async t=>{
  const {enable,tts,message,sent,requests,create,roster}=await fixture(t)
  await enable('qq',{voice:'风'})
  const input=message()
  const ack={status:'confirmed',messageId:'1221',spokenText:input.text}
  assert.deepEqual(await Promise.all([tts.deliver(input),tts.deliver(input)]),[ack,ack])
  const again=create(new TtsStore(roster.db,roster.channels))
  assert.deepEqual(await again.deliver(input),ack)
  assert.equal(requests.length,1)
  assert.equal(sent.length,1)
  assert.equal(sent[0].file.kind,'file')
  assert.equal(sent[0].file.path,'')
  assert.equal(sent[0].file.contentHash,createHash('sha256').update(audio).digest('hex'))
  assert.equal(requests[0].json.text,input.text)
  assert.match(requests[0].url,new RegExp(encodeURIComponent('风')))
  await tts.deliver(message({text:'记得带外套',voice:'chosen'}))
  assert.match(requests[1].url,/chosen/)
  await tts.deliver(message({routeId:'private-1'}))
  assert.equal(sent.length,3)
  assert.doesNotMatch(JSON.stringify(roster.db.prepare('SELECT * FROM companion_tts_receipts').all()),
    /今晚|外套|group-1|incoming-42|voice.invalid|private-1/)
})

test('an unknown delivery does not retry even after restart, explicit refusal or synthesis failure permits text fallback',async t=>{
  const f=await fixture(t)
  await f.enable()
  const send=async()=>{throw Error('lost response')}
  const input=f.message({send})
  await assert.rejects(f.tts.deliver(input),{unknown:true})
  await assert.rejects(f.create().deliver(input),{unknown:true})
  assert.equal(f.requests.length,1)
  const reject=async()=>{throw Object.assign(Error('rejected'),{sendRejected:true})}
  await assert.rejects(f.tts.deliver(f.message({inputId:'reject',send:reject})),error=>!error.unknown)
  await assert.rejects(f.tts.deliver(f.message({inputId:'empty',send:async()=>''})),{unknown:true})
  await assert.rejects(f.tts.deliver(f.message({inputId:'zero',send:async()=>'0'})),{unknown:true})
  f.respond=()=>new Response('unavailable',{status:503})
  const failed=f.message({inputId:'provider failed'})
  await assert.rejects(f.tts.deliver(failed),error=>!error.unknown && error.message.includes('503'))
  await assert.rejects(f.tts.deliver(failed),/未自动重试/)
  assert.equal(f.requests.length,5)
  assert.equal(f.sent.length,0)
})

test('changing the channel during credential lookup cancels synthesis, changing a voice during synthesis cancels dispatch',async t=>{
  const f=await fixture(t)
  const {profiles:[p]}=await f.enable()
  const start=Promise.withResolvers(),release=Promise.withResolvers()
  const old=f.credentials.readRecord
  f.credentials.readRecord=async key=>{start.resolve();await release.promise;return old(key)}
  const one=assert.rejects(f.tts.deliver(f.message()),/已变化/)
  await start.promise
  await f.configure(p.id,'qq',{voice:'new'})
  release.resolve()
  await one
  assert.equal(f.requests.length,0)
  const fetching=Promise.withResolvers(),finish=Promise.withResolvers()
  f.respond=async()=>{fetching.resolve();await finish.promise;return binary()}
  const two=assert.rejects(f.tts.deliver(f.message({inputId:'new'})),/已变化/)
  await fetching.promise
  await f.manage('save',{profile:{...p,voice:'changed',expectedUpdatedAt:p.updatedAt}})
  finish.resolve()
  await two
  assert.equal(f.requests.length,1)
  assert.equal(f.sent.length,0)
})

test('WeChat uses a private temporary audio attachment only during the authenticated send',async t=>{
  const f=await fixture(t)
  await f.enable('wechat')
  let path
  const receipt=await f.tts.deliver(f.message({channel:'wechat',send:async(data,signal,guard,file)=>{
    guard()
    assert.equal(signal.aborted,false)
    path=file.path
    assert.equal((await stat(path)).mode&0o777,0o600)
    assert.deepEqual(await readFile(path),data)
    return {confirmed:true}
  }}))
  assert.equal(receipt.status,'confirmed')
  await assert.rejects(stat(path),{code:'ENOENT'})
})

test('send_file scopes WAV and MP3 to this companion and rejects traversal, symlinks and invalid data without synthesis',async t=>{
  const {roster,workspace,tts,message,sent,requests}=await fixture(t)
  roster.channels.save(connection())
  const dir=join(workspace,id)
  await mkdir(dir,{recursive:true})
  await mkdir(join(workspace,other))
  await writeFile(join(dir,'clip.mp3'),audio)
  const foreign=join(workspace,other,'clip.mp3')
  await writeFile(foreign,audio)
  await symlink(foreign,join(dir,'outside.mp3'))
  await writeFile(join(dir,'invalid.mp3'),'oops')
  const send=path=>tts.deliverFile(message({path,text:''}))
  assert.deepEqual(await send('clip.mp3'),{status:'confirmed',messageId:'1221',spokenText:''})
  await send(id+'/clip.mp3')
  assert.equal(sent.length,1)
  for(const path of ['../'+other+'/clip.mp3',foreign,'outside.mp3','invalid.mp3'])await assert.rejects(send(path))
  assert.equal(sent.length,1)
  assert.equal(requests.length,0)
})

test('real roster cascades TTS rows on removal and retries retired credentials after a vault outage',async t=>{
  const f=await fixture(t)
  await f.enable()
  await f.tts.deliver(f.message())
  const {db}=f.roster
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1)
  const tables=['profiles','channels','receipts'].map(table=>'companion_tts_'+table)
  const counts=()=>tables.map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n)
  assert.deepEqual(counts(),[1,1,1])
  await assert.rejects(f.tts.deleting(id,async()=>{throw Error('remove failed')}))
  assert.equal(f.records.size,1)
  assert.deepEqual(counts(),[1,1,1])
  const remove=f.credentials.deleteRecord
  f.credentials.deleteRecord=async()=>{throw Error('offline')}
  await f.tts.deleting(id,async()=>f.roster.change('remove',{id},''))
  assert.deepEqual(counts(),[0,0,0])
  assert.equal(f.roster.tts.retired().length,1)
  f.credentials.deleteRecord=remove
  f.create()
  await tick()
  assert.equal(f.records.size,0)
  assert.deepEqual(f.roster.tts.retired(),[])
})

test('follow-up and every-owner TTS require authorized group input and keep the public privacy check',async t=>{
  const f=await fixture(t)
  const {roster,tts,requests}=f
  const {savedId}=await f.save({format:'wav'})
  roster.channels.save(connection('qq',{groups:['room-1'],nativeDirect:true}))
  await f.configure(savedId)
  // A one-sample 24 kHz mono PCM response, in the format used by BreezeBlue.
  const wav=Buffer.from('524946462600000057415645666d74201000000001000100c05d000080bb0000020010006461746102000000ff7f','hex')
  f.respond=()=>new Response(wav,{headers:{'content-type':'audio/wav'}})
  const config=roster.channels.get(id,'qq')
  const outbox=new ChannelOutbox({},roster,()=>config)
  const event={senderId:config.senderId,id:'follow',groupId:'room-1',text:'再说一遍给我听',
    attention:{addressed:true,trigger:'continuation',valid:()=>true}}
  let sent=0
  const route={config,event,digest:'follow-up',spontaneous:false,safe:text=>text==='早上好',link:{
    async sendAudio(target,payload,signal,guard) {
      assert.equal(target,event)
      assert.equal(payload.file.mediaType,'audio/wav')
      assert.equal(payload.data.readInt16LE(44),32767)
      assert.ok(payload.data.length>=wav.length+24000)
      assert.equal(payload.data.readUInt32LE(4)+8,payload.data.length)
      guard()
      sent++
      return '2333'
    },
  }}
  assert.ok(outbox.voice({...route,spontaneous:true,event:{...event,attention:{...event.attention,addressed:false,trigger:'ambient'}}},tts))
  const ordinary={...route,event:{...event,attention:undefined,ordinary:true}}
  assert.equal(outbox.voice(ordinary,tts),undefined)
  ordinary.config={...config,allGroups:[event.groupId]}
  assert.ok(outbox.voice(ordinary,tts))
  assert.equal(outbox.voice({...ordinary,member:true},tts),undefined)
  for (const patch of [{senderId:'987654'},{wakeOnly:true},{mentions:['12345']}]) {
    assert.equal(outbox.voice({...route,event:{...event,...patch}},tts),undefined)
  }
  const turn=outbox.voice(route,tts)
  const invoke=args=>turn.invoke(args,signal(),()=>{})
  await assert.rejects(invoke({action:'send_file',path:'clip.wav'}),/私聊/)
  await assert.rejects(invoke({action:'speak',text:'私人信息'}),/语音正文/)
  await assert.rejects(invoke({action:'speak',text:'早上好',groupId:'other'}),/参数/)
  assert.equal(requests.length,0)
  await invoke({action:'speak',text:'早上好'})
  assert.equal(requests.length,1)
  assert.match(requests[0].url,/output_format=wav&delivery=sync/)
  assert.equal(sent,1)
  assert.equal(turn.transcript,'早上好')
})

test('authenticated group voice travels through the real outbox, tool turn, TTS service and back to the pinned recipient',async t=>{
  const {roster,tts,enable,requests}=await fixture(t)
  await enable('qq')
  const config=roster.channels.get(id,'qq')
  const outbox=new ChannelOutbox({},roster,()=>config)
  const event={senderId:config.senderId,id:'event',groupId:'room-1',text:'讲个笑话'}
  const sent=[]
  const route={config,event,digest:'digest',safe:()=>true,link:{
    async sendAudio(target,payload,signal,guard) {
      guard()
      signal.throwIfAborted()
      sent.push({target,payload})
      return '2222'
    },
  }}
  assert.equal(outbox.voice(route,{offered:()=>false}),undefined)
  const turn=outbox.voice(route,tts)
  const invoke=args=>turn.invoke(args,signal(),()=>{})
  assert.deepEqual(await invoke({action:'status'}),{enabled:true,nativeQqVoice:false,sendFile:false,delivery:'voice'})
  await assert.rejects(invoke({action:'send_file',path:'a.mp3'}),/私聊/)
  const text='等一下，我想到了。'
  await invoke({action:'speak',text,continueTurn:true})
  assert.equal(turn.closed,false)
  await invoke({action:'speak',text:'你看窗外。'})
  assert.equal(turn.transcript,'你看窗外。')
  assert.equal(turn.delivered(text),true)
  assert.equal(turn.closed,true)
  assert.equal(requests.length,2)
  assert.equal(sent.length,2)
  assert.equal(sent.every(item=>item.target===event && item.payload.data.equals(audio)),true)
  await assert.rejects(invoke({action:'speak',text:'再来一次'}))
  const lost=outbox.voice({...route,digest:'next',link:{sendAudio:async()=>{throw Error('lost')}}},tts)
  await assert.rejects(lost.invoke({action:'speak',text},signal(),()=>{}),{unknown:true})
  assert.equal(lost.unknown,true)
  assert.equal(lost.closed,true)
})
