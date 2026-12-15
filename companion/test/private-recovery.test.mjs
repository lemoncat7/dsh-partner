import test from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const bundle=await build({stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),
  contents:"export * from './private-recovery.ts';export {Roster} from './roster.ts';export {OneBotConnection} from '../../src/channels/qq/connection.ts'"},
  platform:'node',bundle:true,format:'esm',packages:'external',write:false})
const {Roster,OneBotConnection,receiptHash,restorePrivatePair}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

test('recover one exact, earlier QQ pair from two verified friends, no sends, no model and no replay',async t=>{
  const r=new Roster(':memory:')
  t.after(()=>r.close())
  const partner='new-qq-direct', senderId='123456', accountId='654321'
  r.change('save',{creating:true,entry:{id:partner,name:'清川',group:'male'}},'')
  const {session}=r.reserveChat(partner,'')
  r.finishChat(partner,session,'')
  const c={partner,channel:'qq',accountId,senderId,key:'test',enabled:true,allowDirect:true,
    mirrorDirect:true,version:100000,groups:[],baseUrl:'ws://localhost'}
  r.channels.save(c)
  const messages=[senderId,accountId].map((from,i)=>({
    user_id:Number(from),sender:{user_id:from},message_type:'private',sub_type:'friend',time:45+i,
    target_id:i?senderId:accountId,message_id:70+i,message:[{type:'text',data:{text:i?'我在':'早上好'}}],
  }))
  let reads=0
  t.mock.method(OneBotConnection.prototype,'call',async(action,params)=>{
    if(action==='get_login_info')return {user_id:accountId}
    assert.equal(action,'get_friend_msg_history')
    assert.deepEqual(params,{user_id:Number(senderId),count:2})
    reads++
    return {messages}
  })
  const receipt=receiptHash(accountId,senderId,undefined,'qq:private:70')
  const request={at:45000,repliedAt:46000,receipt}
  const seen=[]
  const recover=()=>restorePrivatePair(r,c,e=>{seen.push(e);return true},'',request,new AbortController().signal)
  await assert.rejects(recover)
  assert.equal(reads,0)
  assert.ok(r.channels.claim(c,receipt))
  messages[0].message_id=69
  await assert.rejects(recover)
  messages[0].message_id=70
  messages[1].target_id='111111'
  await assert.rejects(recover)
  messages[1].target_id=senderId
  messages[1].message[0].data.text='不要保存'
  await assert.rejects(recover)
  messages[1].message[0].data.text='我在'
  await recover()
  assert.equal(seen.length,1)
  assert.equal(seen[0].session,session)
  assert.equal(seen[0].prompt,'早上好')
  assert.equal(seen[0].reply,'我在')
  assert.equal(seen[0].valid(),true)
  await assert.rejects(recover)
  assert.equal(seen.length,1)
  assert.equal(reads,4)
})
