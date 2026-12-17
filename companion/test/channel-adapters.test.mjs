import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const js=await build({
  stdin:{contents:"export {createTransport} from './channel-transport.ts';export {adapterFor} from './channel-adapters/registry.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {createTransport,adapterFor}=await import('data:text/javascript;base64,'+Buffer.from(js.outputFiles[0].contents).toString('base64'))
const allow=()=>{}
const signal=()=>AbortSignal.timeout(1000)
const incoming=(id,fields)=>({id:String(id),senderId:'owner',text:'hello',...fields})

// The network ends at the protocol factory. Exercise the real shared
// transport with identical incoming messages from every registered driver.
function fixture(t,channel,overrides={}) {
  const sent=[],inbox=[]
  let account='bot'
  const protocol={
    async validate(){return account},
    async poll(){return {cursor:'next',messages:inbox.splice(0)}},
    async send(event,text,_signal,guard){guard();sent.push([event.id,text])},
    close(){},
    ...overrides,
  }
  const adapter=adapterFor(channel)
  t.mock.method(adapter,'create',()=>protocol)
  const baseUrl=adapter.scheme==='websocket'?'ws://fixture.invalid':'https://fixture.invalid'
  const link=createTransport({channel,baseUrl,senderId:'owner',accountId:account,groups:['room'],allowDirect:true,targetId:''},'fixture')
  t.after(()=>link.close())
  const receive=async(...messages)=>{
    inbox.push(...messages)
    return (await link.poll('',signal())).messages
  }
  return {link,receive,sent,changeBot:()=>{account='replacement'}}
}

test('an explicit stop followed by poll cleanup disposes a protocol only once',t=>{
  let closed=0
  const {link}=fixture(t,'qq',{close(){closed++}})
  link.close()
  link.close()
  assert.equal(closed,1)
})

for(const channel of ['qq','wechat','matrix','mattermost']) {
  test(channel+' uses single-use reply and completion permissions, and rechecks the pinned identity',async t=>{
    const {link,receive,sent,changeBot}=fixture(t,channel)
    const [original,stale]=await receive(incoming(1),incoming(1),incoming(2,{senderId:'visitor'}),incoming(3))
    assert.equal(original.id,'1')
    assert.equal(stale.id,'3')
    assert.ok(Object.isFrozen(original))
    const completion=link.reserveCompletion(original)
    assert.throws(()=>link.reserveCompletion(original))
    await assert.rejects(link.send({...original},'copy',signal(),allow))
    await link.send(original,'one\ntwo',signal(),allow,undefined,true)
    await link.send(completion,'done',signal(),allow)
    await assert.rejects(link.send(completion,'again',signal(),allow))
    changeBot()
    await assert.rejects(link.send(stale,'late',signal(),allow),/账号/)
    assert.deepEqual(sent,[['1','one'],['1','two'],['1','done']])
  })
}

test('an adapter cannot grant undeclared groups, notifications or attachments',async t=>{
  const {link,receive,sent}=fixture(t,'matrix',{
    admitGuest:()=>true,notice:()=>({valid:()=>true}),
    async sendAudio(){assert.fail('unsupported audio')},
    attachments:{prepare:()=>assert.fail('unexpected preparation')},
  })
  assert.equal(link.notify,undefined)
  assert.equal(link.sendAudio,undefined)
  assert.deepEqual(await receive(incoming(1,{groupId:'room'}),incoming(2,{senderId:'other',groupId:'room'})),[])
  const [event]=await receive(incoming(3))
  await assert.rejects(link.send(event,'hello',signal(),allow,undefined,false,[{}]),/不支持/)
  assert.deepEqual(sent,[])
})

test('a notice is bound to one live contact and cannot follow a change during verification',async t=>{
  let epoch=1,replace=false
  const {link,sent}=fixture(t,'wechat',{
    notice(){const at=epoch;return {valid:()=>at===epoch,context:String(at)}},
    async validate(){if(replace)epoch++;return 'bot'},
  })
  let attempts=0
  await link.validate(signal())
  replace=true
  await assert.rejects(link.notify('changed',signal(),()=>attempts++),/授权/)
  assert.equal(attempts,0)
  replace=false
  await link.notify('current',signal(),()=>attempts++)
  assert.equal(attempts,1)
  assert.deepEqual(sent,[['','current']])
})

test('voice replaces text only on accepted original messages and never replaces attachments or completions',async t=>{
  const calls=[]
  const {link,receive,sent}=fixture(t,'wechat',{
    async sendVoice(_event,text){calls.push('voice:'+text);return text==='speak'},
    attachments:{
      async prepare(files){calls.push('prepare');return files},
      async send(_event,file,_signal,guard){guard();calls.push(file.name)},
    },
  })
  const [first,next,withFile,declined]=await receive(incoming(1),incoming(2),incoming(3),incoming(4))
  const done=link.reserveCompletion(first)
  await link.send(first,'ack',signal(),allow)
  await link.send(done,'done',signal(),allow)
  await link.send(next,'speak',signal(),allow)
  await link.send(withFile,'attached',signal(),allow,undefined,false,[{name:'file'}])
  await link.send(declined,'text',signal(),allow)
  assert.deepEqual(calls,['voice:speak','prepare','file','voice:text'])
  assert.deepEqual(sent,[['1','ack'],['1','done'],['3','attached'],['4','text']])
})
