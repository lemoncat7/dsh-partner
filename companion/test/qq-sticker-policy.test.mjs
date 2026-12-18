import assert from 'node:assert/strict'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/qq-policy.ts',import.meta.url))],
  bundle:true,platform:'node',format:'esm',packages:'external',write:false,
})
const {qqRules,updateQQRules}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const baseUrl='ws://fixture.invalid',accountId='900001',senderId='800001'
const body={allowDirect:true,mirrorDirect:false,groups:['700001'],relayGroups:[],followGroups:[],
  respondGroups:[],attentionGroups:[],communityGroups:[]}
const grants={autonomousActions:true,enabledActions:['get_login_info','fetch_custom_face_detail'],qzoneVisibility:4}
const prior={...body,...grants,baseUrl,senderId,accountId,groupStickersEnabled:true,facesEnabled:false,replyVoiceEnabled:true,
  channel:'qq',partner:'new-test',version:1,key:'link-test',enabled:true}

test('QQ group stickers require separate opt-in and both grants',()=>{
  const create=overrides=>qqRules({...body,senderId,...grants,...overrides},baseUrl,accountId)
  assert.equal(create({facesEnabled:true}).groupStickersEnabled,undefined)
  assert.equal(create({groupStickersEnabled:true}).groupStickersEnabled,true)
  for (const bad of [0,1,'true',null]) assert.throws(()=>create({groupStickersEnabled:bad}),/开关/)
  for (const change of [{autonomousActions:false},{enabledActions:['get_login_info']}])
    assert.throws(()=>create({...change,groupStickersEnabled:true}),/获取自定义表情详情/)
})

test('QQ group sticker edits are independent of system faces, voice and other permissions',()=>{
  const offline=updateQQRules({...prior,enabled:false},{...body,offline:true,groupStickersEnabled:false})
  assert.equal(offline.groupStickersEnabled,false)
  assert.deepEqual(offline.enabledActions,grants.enabledActions)
  const next=updateQQRules(offline,{...body,offline:true,groupStickersEnabled:true})
  assert.equal(next.enabled,false)
  assert.equal(next.groupStickersEnabled,true)
  assert.equal(next.facesEnabled,false)
  assert.equal(next.replyVoiceEnabled,true)
  assert.deepEqual(next.enabledActions,grants.enabledActions)
  assert.equal(next.version,3)
})

test('older QQ panels preserve the preference unless they revoke a dependency',()=>{
  assert.equal(updateQQRules(prior,{...body,facesEnabled:true}).groupStickersEnabled,true)
  for (const change of [{autonomousActions:false},{enabledActions:['get_login_info']}]) {
    const revoked=updateQQRules(prior,{...body,...grants,...change})
    assert.equal(revoked.groupStickersEnabled,false)
    assert.equal(updateQQRules(revoked,{...body,...grants}).groupStickersEnabled,false)
  }
})

test('a settings save carries forward only the current binding’s server-side exclusions',()=>{
  const excludedStickerIds=['a'.repeat(32)]
  const saved={...prior,excludedStickerIds}
  const configure=(sender=senderId,url=baseUrl,bot=accountId)=>
    qqRules({...body,senderId:sender,excludedStickerIds:[]},url,bot,saved)
  assert.deepEqual(configure().excludedStickerIds,excludedStickerIds)
  assert.equal(configure('800002').excludedStickerIds,undefined)
  assert.equal(configure(senderId,'ws://other.invalid').excludedStickerIds,undefined)
  assert.equal(configure(senderId,baseUrl,'900002').excludedStickerIds,undefined)
})

test('QQ group sticker grants cannot transfer to another owner, endpoint or bot',()=>{
  for (const [sender,url,bot] of [['800002',baseUrl,accountId],[senderId,'ws://changed.invalid',accountId],[senderId,baseUrl,'900002']]) {
    const rebind=extra=>qqRules({...body,senderId:sender,...extra},url,bot,prior)
    assert.equal(rebind({}).groupStickersEnabled,undefined)
    assert.throws(()=>rebind({groupStickersEnabled:true}),/获取自定义表情详情/)
    assert.throws(()=>rebind({...grants,groupStickersEnabled:true}),/重新授权/)
  }
})

test('one collection preference, independent of sending, is cleared on grant or owner change',()=>{
  const enabledActions=['fetch_custom_face_detail','add_custom_face','modify_custom_face']
  const change={...body,...grants,enabledActions,collectStickers:true,groupStickersEnabled:false}
  const next=updateQQRules(prior,change)
  assert.equal(next.collectStickers,true)
  assert.equal(next.groupStickersEnabled,false)
  assert.equal(updateQQRules(next,body).collectStickers,true)
  assert.equal(qqRules({...body,senderId:'800002'},baseUrl,accountId,next).collectStickers,undefined)
  for(const op of enabledActions){
    const reduced=enabledActions.filter(id=>id!==op)
    assert.throws(()=>updateQQRules(prior,{...change,enabledActions:reduced}),/授权/)
    assert.equal(updateQQRules(next,{...body,...grants,enabledActions:reduced}).collectStickers,false)
  }
  assert.throws(()=>updateQQRules(next,{...body,collectStickers:'yes'}),/开关/)
})
