import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecipheriv, createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  stdin:{contents:"export * from './channel-transport.ts'; export {ChannelRuntime} from './channel-runtime.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  bundle: true, packages: 'external', target: 'node22', format: 'esm', platform: 'node', write: false, metafile: true,
})
for (const output of Object.values(result.metafile.outputs)) {
  for (const entry of output.imports) assert.ok(isBuiltin(entry.path), 'Unexpected runtime import ' + entry.path)
}
const { createTransport, ChannelDeliveryError, ChannelRuntime } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
const signal = () => AbortSignal.timeout(3000)
const allow = () => {}
const bot = '123456', peer = '234567', group = '345678'
const defaults = {
  channel: 'qq', baseUrl: 'ws://127.0.0.1:3001', accountId: '', senderId: peer,
  allowDirect: true, targetId: '', groups: [group],
}
const qqText = text => ({ type: 'text', data: { text } })
const mention = { type: 'at', data: { qq: bot } }
const qqEvent = (id, extra) => ({
  post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: +bot,
  user_id: +peer, sender: { user_id: +peer }, time: Math.floor(Date.now() / 1000),
  message_id: id, message: [qqText('你好')], ...extra,
})
const groupEvent = (id, extra) => qqEvent(id, {
  message_type: 'group', group_id: +group, sub_type: 'normal', message: [mention, qqText(' 群里见')], ...extra,
})

// Replace both network boundaries. No real sockets, platform accounts or tokens.
function mockBot(t, overrides = {}, attend, rejectGroup) {
  let socket
  const calls = []
  const actions = {
    get_login_info: { user_id: +bot }, get_status: { online: true, good: true },
    get_friend_list: [{ user_id: +peer }], get_group_list: [{ group_id: +group }],
    get_group_member_info: { group_id: +group, user_id: +peer },
    send_private_msg: { message_id: -9 }, send_group_msg: { message_id: 10 },
  }
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 0
    constructor(url) {
      super()
      assert.equal(url.searchParams.get('access_token'), 'fake')
      socket = this
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) })
    }
    emit(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
    send(json) {
      const { action, params, echo } = JSON.parse(json)
      calls.push({ action, params })
      assert.ok(Object.hasOwn(actions, action))
      queueMicrotask(() => {
        const response = actions[action]
        const data = typeof response === 'function' ? response(params) : response
        this.emit(data instanceof Error ? { echo, status: 'failed', retcode: data.retcode??1 } : { echo, status: 'ok', retcode: 0, data })
      })
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = Socket
  t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected HTTP request') })
  const api = createTransport({ ...defaults, ...overrides }, 'fake', {attend,rejectGroup})
  t.after(() => { api.close(); globalThis.WebSocket = original })
  return { api, calls, actions, emit: value => socket.emit(value), drop:()=>socket.close(),
    sends: () => calls.filter(r => r.action.startsWith('send_')) }
}

const toolConfig=(...enabledActions)=>({...defaults,accountId:bot,autonomousActions:true,enabledActions})

test('QQ operations require a pinned, running transport and explicit live grants on this channel version',async t=>{
  const config={...toolConfig('send_like'),enabled:true,version:3}
  const {api,calls,actions,sends}=mockBot(t,config)
  actions.send_like={}
  let active=true,reads=0
  const runtime=new ChannelRuntime({}, {channels:{active:()=>{reads++;return active}}},config,{services:{createTransport:()=>api}})
  const like=(version=3)=>runtime.qqCall(version,'send_like',{user_id:+peer},signal(),allow)
  await assert.rejects(like())
  const running=runtime.run('fake')
  t.after(async()=>{runtime.stop();await running})
  await t.waitFor(()=>assert.equal(runtime.state.status,'running'))
  const grant=runtime.qqLease(), before=reads
  for(let i=0;i<100;i++)assert.equal(grant(),true)
  assert.equal(reads,before)
  const initial=calls.length
  await assert.rejects(like(2))
  active=false
  await assert.rejects(like())
  active=true
  await assert.rejects(runtime.qqCall(3,'send_poke',{user_id:+peer},signal(),allow))
  assert.equal(calls.length,initial)
  await like()
  runtime.updatePolicy({...config,version:4,autonomousActions:false})
  await assert.rejects(like(4))
  runtime.updatePolicy({...config,version:5})
  assert.equal(grant(),false)
  const updated=runtime.qqLease()
  assert.equal(updated(),true)
  await assert.rejects(like(3))
  actions.get_friend_list=()=>{active=false;return [{user_id:+peer}]}
  await assert.rejects(like(5))
  active=true
  runtime.stop()
  assert.equal(updated(),false)
  await assert.rejects(like(5))
  assert.equal(sends().length,1)
})

test('QQ operations whitelist real actions, check friends and both group members, and pin immutable params',async t=>{
  const guest=456789
  const config=toolConfig('send_poke','send_msg','like_qzone','set_group_card')
  const {api,calls,actions,sends}=mockBot(t,config)
  const poke=(p,guard=allow)=>api.qqCall('send_poke',p,signal(),guard)
  await assert.rejects(poke({user_id:+peer}))
  await api.validate(signal(),true)
  config.enabledActions.push('send_like')
  const before=calls.length
  await assert.rejects(api.qqCall('send_msg',{message:'x'},signal(),allow))
  await assert.rejects(api.qqCall('send_like',{user_id:+peer},signal(),allow))
  await assert.rejects(api.qqCall('get_msg',{message_id:10},signal(),allow))
  await assert.rejects(api.qqCall('set_group_card',{user_id:+peer},signal(),allow))
  await assert.rejects(poke({user_id:guest}))
  await assert.rejects(poke({group_id:guest,user_id:+peer}))
  assert.equal(calls.length,before)
  actions.send_poke={}
  const target={group_id:+group,user_id:guest}
  await assert.rejects(poke(target))
  actions.get_group_member_info=p=>p
  const pending=poke(target)
  target.user_id=567890
  await pending
  assert.deepEqual(sends(),[{action:'send_poke',params:{group_id:+group,user_id:guest}}])
  assert.ok(calls.some(c=>c.action==='get_group_member_info' && c.params.user_id===+peer))
  actions.get_friend_list=[]
  await assert.rejects(poke({user_id:+peer}))
  actions.get_friend_list=[{user_id:+peer}]
  await assert.rejects(poke({user_id:+peer},()=>{throw Error('archived')}),/archived/)
  actions.like_qzone={}
  await api.qqCall('like_qzone',{target_uin:guest,tid:'test'},signal(),allow)
  assert.equal(calls.filter(c=>c.action==='like_qzone').length,1)
  assert.equal(sends().length,1)
})

test('QQ message-scoped calls consume a one-use, same-request proof of the authorized conversation',async t=>{
  const config=toolConfig('delete_msg','set_group_todo','get_group_msg_history')
  const {api,actions,calls}=mockBot(t,config)
  const request=signal(), p={message_id:-22}
  const lookup=()=>api.qqCall('get_msg',p,request,allow)
  const remove=(key=request)=>api.qqCall('delete_msg',p,key,allow)
  await api.validate(signal(),true)
  await assert.rejects(remove())
  for(const bad of [groupEvent(-22,{group_id:456789}),qqEvent(-23),qqEvent(-22,{target_id:456789}),
    qqEvent(-22,{self_id:456789}),qqEvent(-22,{user_id:456789,sender:{user_id:456789}})]){
    actions.get_msg=bad
    await assert.rejects(lookup())
  }
  actions.get_msg=qqEvent(-22)
  actions.get_friend_list=[]
  await assert.rejects(lookup())
  actions.get_friend_list=[{user_id:+peer}]
  await lookup()
  await assert.rejects(api.qqCall('set_group_todo',{...p,group_id:+group},request,allow))
  await lookup()
  await assert.rejects(api.qqCall('get_group_msg_history',{...p,group_id:+group},request,allow))
  actions.get_msg=groupEvent('-22')
  await lookup()
  api.updatePolicy({...config,groupReplies:false})
  await assert.rejects(remove())
  await assert.rejects(lookup())
  api.updatePolicy(config)
  await lookup()
  await assert.rejects(remove(signal()))
  actions.delete_msg={}
  await remove()
  await assert.rejects(remove())
  assert.equal(calls.filter(c=>c.action==='delete_msg').length,1)
})

test('QQ voice tool cannot smuggle a text message, mixed segments, remote files or extra destinations',async t=>{
  const {api,actions,sends}=mockBot(t,toolConfig('send_voice','add_custom_face'))
  await api.validate(signal(),true)
  const record={type:'record',data:{file:'base64://AQI='}}
  const send=(message,extra={})=>api.qqCall('send_private_msg',{user_id:+peer,message,...extra},signal(),allow)
  for (const value of [[],[qqText('text')],[record,record],[{type:'record',data:{file:'file:///tmp/voice'}}],
      [{type:'record',data:{file:'base64://AQI=',url:'https://example.invalid'}}]]) await assert.rejects(send(value))
  await assert.rejects(send([record],{group_id:+group}))
  await assert.rejects(api.qqCall('send_voice',{file:'test'},signal(),allow))
  await assert.rejects(api.qqCall('fetch_custom_face_detail',{count:100},signal(),allow))
  actions.fetch_custom_face_detail=[]
  assert.deepEqual(await api.qqCall('fetch_custom_face_detail',{count:200},signal(),allow),[])
  await send([record])
  actions.send_group_msg={}
  await assert.rejects(api.qqCall('send_group_msg',{group_id:+group,message:[record]},signal(),allow),/未确认/)
  assert.deepEqual(sends().map(c=>c.action),['send_private_msg','send_group_msg'])
})

test('QQ writes stop on live policy, account, signal or socket changes and never retry unknown outcomes',async t=>{
  const config=toolConfig('send_like')
  const {api,actions,sends,drop}=mockBot(t,config)
  await api.validate(signal(),true)
  const like=(active=signal())=>api.qqCall('send_like',{user_id:+peer},active,allow)
  const friend=actions.get_friend_list
  actions.get_friend_list=()=>{api.updatePolicy({...config,enabledActions:[]});return friend}
  await assert.rejects(like())
  api.updatePolicy(config)
  const abort=new AbortController()
  actions.get_friend_list=()=>{abort.abort();return friend}
  await assert.rejects(like(abort.signal))
  actions.get_friend_list=friend
  actions.get_login_info={user_id:456789}
  await assert.rejects(like())
  actions.get_login_info={user_id:+bot}
  actions.get_status={online:false}
  await assert.rejects(like())
  actions.get_status={online:true}
  assert.equal(sends().length,0)
  const live=api.qqLease()
  assert.equal(live(),true)
  actions.send_like=()=>{drop();return {}}
  await assert.rejects(like())
  await assert.rejects(like())
  await api.validate(signal(),true)
  assert.equal(live(),false)
  assert.equal(api.qqLease()(),true)
  assert.equal(sends().length,1)
})

const voiceConfig={accountId:bot,replyVoiceEnabled:true,replyVoiceGroupId:group,voiceCharacter:'voice-1'}
const recording='https://multimedia.nt.qq.com.cn/download?voice=test'
function voiceBot(t,overrides={},attend) {
  const mock=mockBot(t,{...voiceConfig,...overrides},attend)
  const {actions,api,emit}=mock
  actions.get_ai_record=recording
  actions.send_group_ai_record={message_id:-14}
  let next=900
  const incoming=async(text='请用语音回复我',room)=>{
    emit(room?groupEvent(++next,{group_id:+room,message:[mention,qqText(text)]}):qqEvent(++next,{message:[qqText(text)]}))
    const {messages:[event]}=await api.poll(undefined,signal())
    assert.ok(event)
    return event
  }
  return {...mock,incoming}
}

const speech={data:Buffer.from('ID3-demo'.padEnd(64,'x')),continuing:false,
  file:{kind:'file',path:'',mediaType:'audio/mpeg',name:'语音.mp3'}}
test('QQ TTS uses a single record with the actual owner or room and consumes the original permit',async t=>{
  const {api,calls,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  const dm=await incoming(),room=await incoming('语音回复',group)
  const send=e=>api.sendAudio(e,speech,signal(),allow)
  await assert.rejects(send({...dm}))
  assert.equal(await send(dm),'-9')
  await assert.rejects(send(dm))
  await assert.rejects(api.send(dm,'不重复发文字',signal(),allow))
  assert.equal(await send(room),'10')
  assert.throws(()=>api.reserveCompletion(room))
  const message=[{type:'record',data:{file:'base64://'+speech.data.toString('base64')}}]
  assert.deepEqual(sends(),[{action:'send_private_msg',params:{user_id:+peer,message}},
    {action:'send_group_msg',params:{group_id:+group,message}}])
  assert.ok(!calls.some(c=>c.action.includes('ai_record')))
})

test('group TTS on a BGE follow-up checks the original owner and the current topic',async t=>{
  const guest=567890
  let current=true,trigger='continuation',id=770
  const {api,actions,emit,sends}=voiceBot(t,{attentionGroups:[group],communityGroups:[group]},
    ()=>({addressed:false,context:[],reason:'群聊',valid:()=>current,decision:Promise.resolve(trigger)}))
  actions.get_group_member_info=params=>params
  await api.validate(signal())
  const incoming=async(sender=+peer)=>{
    emit(groupEvent(++id,{user_id:sender,sender:{user_id:sender},message:[qqText('那你再说一遍给我听')]}))
    const {messages:[event]}=await api.poll(undefined,signal())
    assert.ok(event)
    return event
  }
  const send=event=>api.sendAudio(event,speech,signal(),allow)
  const event=await incoming()
  assert.equal(event.attention.trigger,'continuation')
  await assert.rejects(send({...event}))
  assert.equal(await send(event),'10')
  await assert.rejects(send(event))
  await assert.rejects(send(await incoming(guest)))
  trigger='gray'
  await assert.rejects(send(await incoming(guest)))
  await send(await incoming())
  trigger='continuation'
  const stale=await incoming()
  actions.get_group_member_info=params=>{current=false;return params}
  await assert.rejects(send(stale))
  assert.deepEqual(sends().map(c=>[c.params.group_id,c.params.message[0].type]),[[+group,'record'],[+group,'record']])
})

test('every-owner mode permits a single TTS reply without a mention in that room',async t=>{
  const {api,emit,sends}=voiceBot(t,{allGroups:[group]})
  await api.validate(signal())
  emit(groupEvent(789,{message:[qqText('我想听听你的声音')]}))
  const {messages:[event]}=await api.poll(undefined,signal())
  assert.equal(event.ordinary,true)
  assert.equal(await api.sendAudio(event,speech,signal(),allow),'10')
  await assert.rejects(api.sendAudio(event,speech,signal(),allow))
  assert.deepEqual(sends().map(c=>[c.params.group_id,c.params.message[0].type]),[[+group,'record']])
})

test('a continuing TTS reply permits follow-up text but never another native QQ conversion',async t=>{
  const {api,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  const first=await incoming()
  const audio=api.sendAudio(first,{...speech,continuing:true},signal(),allow)
  await assert.rejects(api.sendAudio(first,speech,signal(),allow))
  await audio
  await api.send(first,'试听完了。',signal(),allow)
  assert.deepEqual(sends().map(c=>c.params.message[0].type),['record','text'])
})

test('QQ TTS checks the live conversation, refuses background grants and never restores an uncertain send',async t=>{
  const {api,actions,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  const send=e=>api.sendAudio(e,speech,signal(),allow)
  const dm=await incoming(),completion=api.reserveCompletion(dm)
  await assert.rejects(send(dm))
  await assert.rejects(send(completion))
  const room=await incoming('请说一声',group)
  actions.get_group_list=[]
  await assert.rejects(send(room))
  assert.deepEqual(sends(),[])
  for(const response of [{message_id:0}, {}, Object.assign(Error('async'),{retcode:1})]){
    const event=await incoming()
    actions.send_private_msg=response
    await assert.rejects(send(event),error=>!error.sendRejected)
    await assert.rejects(send(event))
    await assert.rejects(api.send(event,'不补发',signal(),allow))
  }
  assert.equal(sends().length,3)
  actions.send_private_msg=Object.assign(Error('unsupported'),{retcode:404})
  const rejected=await incoming('发来听听')
  await assert.rejects(send(rejected),error=>error.sendRejected===true)
  actions.send_private_msg={message_id:12}
  await api.send(rejected,'回文字。',signal(),allow)
  assert.equal(sends().at(-1).params.message[0].type,'text')
})

test('QQ voice catalog is a bounded, read-only projection of a saved group, with no send permit',async t=>{
  const {api,calls,actions,sends}=voiceBot(t,{groupReplies:false,replyVoiceEnabled:false})
  await assert.rejects(api.listVoices(group,signal()))
  await api.validate(signal(),true)
  await assert.rejects(api.listVoices('456789',signal()))
  assert.equal(calls.some(c=>c.action==='get_ai_characters'),false)
  const row={character_id:'voice-1',character_name:' 小溪 ',extra:'不应返回'}
  actions.get_ai_characters=[{characters:[row,null,row,{...row,character_id:''},
    {...row,character_id:'voice-2',character_name:'\u202e隐藏字符'}]}]
  const [first,second]=await Promise.all([api.listVoices(group,signal()),api.listVoices(group,signal())])
  assert.deepEqual(first,{voices:[{id:'voice-1',name:'小溪'}],truncated:false})
  assert.deepEqual(first,second)
  assert.deepEqual(calls.filter(c=>c.action==='get_ai_characters').map(c=>c.params),[{group_id:+group,chat_type:1}])
  actions.get_ai_characters=[{characters:Array.from({length:101},(_,n)=>({...row,character_id:'v'+n}))}]
  const many=await api.listVoices(group,signal())
  assert.equal(many.voices.length,100)
  assert.equal(many.truncated,true)
  actions.get_ai_characters=()=>{actions.get_login_info={user_id:567890};return [{characters:[row]}]}
  await assert.rejects(api.listVoices(group,signal()),/账号/)
  assert.deepEqual(sends(),[])
})

test('QQ voice uses the original group or the bound private peer, never the source group as a DM recipient',async t=>{
  const other='456789'
  const {api,actions,calls,incoming,sends}=voiceBot(t,{groups:[group,other]})
  actions.get_group_list=[{group_id:+group},{group_id:+other}]
  actions.get_group_member_info=params=>params
  await api.validate(signal())
  const room=await incoming('请用语音说声晚安',other)
  await assert.rejects(api.send({...room,groupId:group},'改群',signal(),allow))
  await api.send(room,'晚安。',signal(),allow,undefined,true)
  await assert.rejects(api.send(room,'重复',signal(),allow))
  const dm=await incoming('给我发条语音吧')
  await api.send(dm,'早点睡。',signal(),allow)
  assert.deepEqual(sends(),[
    {action:'send_group_ai_record',params:{group_id:+other,character:'voice-1',text:'晚安。',chat_type:1}},
    {action:'send_private_msg',params:{user_id:+peer,message:[{type:'record',data:{file:recording}}]}},
  ])
  assert.deepEqual(calls.filter(c=>c.action==='get_ai_record').map(c=>c.params),
    [{group_id:+group,character:'voice-1',text:'早点睡。',chat_type:1}])
  assert.equal(calls.some(c=>c.action==='get_ai_characters'),false)
})

test('pausing group replies keeps only the explicitly authorized source for private synthesis',async t=>{
  const {api,incoming,actions,sends,calls}=voiceBot(t,{groupReplies:false})
  await api.validate(signal())
  await api.send(await incoming(),'你好。',signal(),allow)
  assert.equal(sends()[0].params.message[0].type,'record')
  actions.get_group_list=[]
  await api.send(await incoming(),'普通文字',signal(),allow)
  assert.equal(calls.filter(c=>c.action==='get_ai_record').length,1)
  assert.deepEqual(sends()[1].params.message,[qqText('普通文字')])
  assert.ok(sends().every(s=>s.action==='send_private_msg' && s.params.user_id===+peer))
})

test('QQ voice requires an explicit current request, a short safe answer and a single foreground recipient',async t=>{
  const {api,incoming,sends,calls}=voiceBot(t)
  await api.validate(signal())
  for (const prompt of ['你好','你能发语音吗','用语音说话是什么意思','我想知道语音回复是怎么做的','不要用语音回复我','他说“发条语音”',
    '用语音回复功能能打开吗','发语音给他','请用语音回复我，算了还是文字']) {
    await api.send(await incoming(prompt),'请用语音回复我',signal(),allow)
  }
  for (const text of ['[QQ 表情 微笑]','[qq-face-14]','【DSH 状态】已接收。','https://example.invalid','很'.repeat(241)])
    await api.send(await incoming(),text,signal(),allow)
  const event=await incoming()
  const completion=api.reserveCompletion(event)
  await api.send(event,'好。',signal(),allow)
  await api.send(completion,'好了。',signal(),allow)
  assert.ok(sends().every(s=>s.params.message[0].type==='text'))
  assert.ok(!calls.some(c=>c.action.includes('ai_')))
})

test('QQ voice cannot use authority acquired after receipt, an empty voice or an unconfigured source',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const config={...defaults,...voiceConfig}
  const {api,incoming,sends,calls}=voiceBot(t,{replyVoiceEnabled:false})
  await api.validate(signal())
  const stale=await incoming()
  api.updatePolicy(config)
  await api.send(stale,'没开启',signal(),allow)
  for (const edit of [{voiceCharacter:''},{replyVoiceGroupId:''},{replyVoiceGroupId:'456789'},{replyVoiceEnabled:false}]) {
    api.updatePolicy({...config,...edit})
    now++
    await api.send(await incoming(),'普通文字',signal(),allow)
  }
  assert.equal(sends().length,5)
  assert.ok(sends().every(s=>s.params.message[0].type==='text'))
  assert.ok(!calls.some(c=>c.action.includes('ai_')))
})

test('only the admitted owner can send TTS and an ambient message never forces native QQ speech',async t=>{
  const guest=567890
  const {api,actions,emit,sends,calls}=voiceBot(t,{attentionGroups:[group],communityGroups:[group]},
    (_group,_text,_sender,recipient)=>({addressed:recipient==='mention',context:[],reason:'群聊',valid:()=>true}))
  actions.get_group_member_info=params=>params
  await api.validate(signal())
  emit(groupEvent(710,{user_id:guest,sender:{user_id:guest},message:[mention,qqText('用语音说你好')]}))
  emit(groupEvent(711,{message:[qqText('发条语音')]}))
  const {messages}=await api.poll(undefined,signal())
  assert.equal(messages.length,2)
  await assert.rejects(api.sendAudio(messages[0],speech,signal(),allow))
  await api.send(messages[0],'普通文字',signal(),allow)
  await api.sendAudio(messages[1],speech,signal(),allow)
  await assert.rejects(api.sendAudio(messages[1],speech,signal(),allow))
  emit(groupEvent(712,{message:[qqText('发条语音')]}))
  const next=await api.poll(undefined,signal())
  await api.send(next.messages[0],'普通文字',signal(),allow)
  assert.deepEqual(sends().map(c=>c.params.message.at(-1).type),['text','record','text'])
  assert.ok(!calls.some(c=>c.action.includes('ai_')))
})

test('a voice grant revoked during generation permits only the still-authorized text reply',async t=>{
  const {api,actions,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  actions.get_ai_record=()=>{
    api.updatePolicy({...defaults,...voiceConfig,replyVoiceEnabled:false})
    return recording
  }
  await api.send(await incoming(),'你好。',signal(),allow)
  assert.deepEqual(sends(),[{action:'send_private_msg',params:{user_id:+peer,message:[qqText('你好。')]}}])
})

test('a failing pre-send guard cannot be retried as a text or a second voice reply',async t=>{
  const {api,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  for (const target of [undefined,group]) {
    let checks=0
    await assert.rejects(api.send(await incoming('发条语音',target),'你好。',signal(),
      ()=>{if (++checks===2) throw Error('revoked')}),/revoked/)
  }
  assert.deepEqual(sends(),[])
})

test('QQ voice rejects arbitrary media and preserves original text segmentation if synthesis or support is missing',async t=>{
  const {api,incoming,actions,sends}=voiceBot(t)
  await api.validate(signal())
  for (const media of ['file:///tmp/audio','https://evil.invalid/a.wav','https://u:p@qpic.cn/1',
    'https://gchat.qpic.cn/'+'a'.repeat(4096),{url:recording},new Error('unsupported')]) {
    actions.get_ai_record=media
    await api.send(await incoming(),'早呀。',signal(),allow)
    assert.deepEqual(sends().at(-1).params.message,[qqText('早呀。')])
  }
  actions.send_group_ai_record=Object.assign(new Error('unsupported'),{retcode:1404})
  await api.send(await incoming('语音回复',group),'短句',signal(),allow)
  assert.equal(sends().at(-1).action,'send_group_msg')
  assert.equal(sends().at(-1).params.message.at(-1).data.text,'短句')
  await api.send(await incoming(),'一\n二',signal(),allow,undefined,true)
  assert.deepEqual(sends().slice(-2).map(r=>r.params.message[0].data.text),['一','二'])
})

test('missing or uncertain QQ voice receipts never produce a second send',async t=>{
  const {api,actions,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  for (const value of [{message_id:0},{},new Error('unknown')]) {
    actions.send_private_msg=value
    actions.send_group_ai_record=value
    for (const target of [undefined,group]) {
      const event=await incoming('请用语音说你好',target)
      const count=sends().length
      await assert.rejects(api.send(event,'你好。',signal(),allow),/未确认/)
      await assert.rejects(api.send(event,'重发',signal(),allow))
      assert.equal(sends().length,count+1)
    }
  }
})

test('QQ rechecks a private voice after synthesis and stops on revocation or an account change',async t=>{
  const {api,actions,incoming,sends}=voiceBot(t)
  await api.validate(signal())
  let revoked=false
  actions.get_ai_record=()=>{revoked=true;return recording}
  await assert.rejects(api.send(await incoming(),'你好',signal(),()=>{if (revoked) throw Error('revoked')}))
  actions.get_ai_record=()=>{actions.get_login_info={user_id:987654};return recording}
  await assert.rejects(api.send(await incoming(),'你好',signal(),allow))
  assert.deepEqual(sends(),[])
})

test('QQ group directory is on-demand, bounded and scoped to the verified socket, never a routing grant',async t=>{
  const {api,actions,calls,emit,sends}=mockBot(t,{accountId:bot,groups:[]})
  const other='465789'
  await assert.rejects(api.listGroups(signal()))
  assert.equal(calls.length,0)
  await api.validate(signal(),true)
  const lists=()=>calls.filter(r=>r.action==='get_group_list').length
  assert.equal(lists(),0)
  actions.get_group_list=[
    {group_id:+group,group_name:'  测试小组 ',member_count:42,extra:'private'},
    {group_id:group,group_name:'重复'},null,{group_id:'0012345'},{group_id:'9007199254740992'},
    {group_id:other,group_name:'\u202e伪装'},{group_id:567890,group_name:'x'.repeat(81)},
  ]
  const expected={groups:[{id:group,name:'测试小组'},{id:other,name:''},{id:'567890',name:''}],truncated:false}
  const [a,b]=await Promise.all([api.listGroups(signal()),api.listGroups(signal())])
  assert.deepEqual(a,expected)
  assert.deepEqual(b,expected)
  assert.deepEqual(await api.listGroups(signal()),expected)
  assert.equal(lists(),1)
  assert.ok(calls.every(r=>['get_login_info','get_status','get_group_list'].includes(r.action)))
  assert.equal(api.groupName(group),undefined)
  emit(groupEvent(1))
  assert.deepEqual((await api.poll(undefined,signal())).messages,[])
  assert.equal(sends().length,0)
  actions.get_login_info={user_id:987654}
  await assert.rejects(api.listGroups(signal()),/账号/)
  actions.get_login_info={user_id:+bot}
  actions.get_group_list=Array.from({length:1001},(_,i)=>({group_id:i+10000}))
  const bounded=await api.listGroups(signal())
  assert.equal(bounded.truncated,true)
  assert.equal(bounded.groups.length,1000)
  assert.equal(lists(),2)
  api.close()
  await assert.rejects(api.listGroups(signal()))
})

test('QQ directory rejects offline and mid-read account changes and cannot replace real-time membership checks',async t=>{
  const {api,actions,calls,emit,sends}=mockBot(t,{accountId:bot})
  await api.validate(signal(),true)
  actions.get_status={online:false}
  await assert.rejects(api.listGroups(signal()),/上线/)
  actions.get_status={online:true}
  actions.get_group_list=()=>{
    actions.get_login_info={user_id:987654}
    return [{group_id:+group,group_name:'其他账号的群'}]
  }
  await assert.rejects(api.listGroups(signal()),/账号/)
  actions.get_login_info={user_id:+bot}
  actions.get_group_list={error:'not an array'}
  await assert.rejects(api.listGroups(signal()),/格式/)
  actions.get_group_list=[{group_id:+group,group_name:'当前群名'}]
  assert.deepEqual((await api.listGroups(signal())).groups,[{id:group,name:'当前群名'}])
  actions.get_group_list=[]
  emit(groupEvent(1))
  assert.deepEqual((await api.poll(undefined,signal())).messages,[])
  assert.equal(sends().length,0)
  assert.equal(calls.filter(r=>r.action==='get_group_list').length,4)
})

test('QQ accepts only bound friend text or a real bot mention in the allowed group', async t => {
  const { api, emit, sends } = mockBot(t)
  assert.equal(await api.validate(signal()), bot)
  for (const event of [
    qqEvent(1, { user_id: +bot }), qqEvent(2, { user_id: 987654 }), qqEvent(3, { sender: { user_id: 987654 } }),
    qqEvent(4, { self_id: 987654 }), qqEvent(5, { sub_type: 'group' }), qqEvent(6, { message: '[CQ:image,url=x]' }),
    qqEvent(7, { message: [qqText('图'), { type: 'image' }] }), qqEvent(8, { time: 100 }),
    qqEvent(9, { target_id: 987654 }), groupEvent(10, { anonymous: { id: 1 } }),
    groupEvent(11, { message: '[CQ:at,qq=123456] 不是实际提及' }),
    groupEvent(12, { message: [qqText('@123456 只是文字')] }),
    groupEvent(13, { group_id: 987654 }), groupEvent(14, { sub_type: 'anonymous' }),
    groupEvent(15, { message: [mention, qqText('图'), { type: 'file' }] }),
    groupEvent(16, { message: [mention, { type: 'at', data: { qq: 'all' } }, qqText('全体')] }),
    groupEvent(17, { message: [{ type: 'reply' }, mention, qqText('引用')] }),
    qqEvent(-1), qqEvent(-1), groupEvent(-1),
  ]) emit(event)
  const { messages } = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.senderId, m.groupId, m.text]), [[peer, undefined, '你好'], [peer, group, '群里见']])
  assert.notEqual(messages[0].id, messages[1].id)
  await assert.rejects(api.send({ ...messages[0], groupId: group }, '伪造', signal(), allow))
  await api.send(messages[0], '[CQ:at,qq=all]', signal(), allow)
  await assert.rejects(api.send(messages[0], '重发', signal(), allow))
  await api.send(messages[1], '收到', signal(), allow)
  assert.deepEqual(sends(), [
    { action: 'send_private_msg', params: { user_id: +peer, message: [qqText('[CQ:at,qq=all]')] } },
    { action: 'send_group_msg', params: { group_id: +group, message: [{ type: 'at', data: { qq: peer } }, qqText(' '), qqText('收到')] } },
  ])
})

test('short paragraphs use a single permit and a single sender mention, keeping documents intact',async t=>{
  const {api,emit,sends}=mockBot(t)
  await api.validate(signal())
  const lines='收到。\n\n我到楼下等你。'
  const cases=[
    [lines,false],[lines,true],['一段说明\n- 苹果\n- 梨',true],
    ['开头\n```js\nconst a=1\n```',true],['很长'.repeat(305)+'\n下一段',true],
    ['一条短句。',true],
  ]
  for(const [i,[value,enabled]] of cases.entries()){
    emit(groupEvent(100+i))
    const {messages:[event]}=await api.poll(undefined,signal())
    const start=sends().length
    await api.send(event,value,signal(),allow,undefined,enabled)
    const parts=sends().slice(start).map(s=>s.params.message)
    assert.deepEqual(parts.flat().filter(p=>p.type==='at').map(p=>p.data.qq),[peer])
    assert.deepEqual(parts.map(chunk=>chunk.at(-1).data.text),i===1?['收到。','我到楼下等你。']:[value])
    await assert.rejects(api.send(event,value,signal(),allow,undefined,true))
  }
})

async function privateBubbles(t) {
  const {api,emit,sends}=mockBot(t,{accountId:bot})
  await api.validate(signal())
  let id=0
  return async (value,expected,enabled=true)=>{
    emit(qqEvent(++id))
    const {messages:[event]}=await api.poll(undefined,signal())
    const start=sends().length
    await api.send(event,value,signal(),allow,undefined,enabled)
    assert.deepEqual(sends().slice(start),expected.map(text=>({
      action:'send_private_msg',params:{user_id:+peer,message:[qqText(text)]},
    })),value)
  }
}

test('QQ private replies split short paragraphs with inline code and skip empty bubbles only when enabled',async t=>{
  const check=await privateBubbles(t)
  const parts=['我看到了。','这个字段是 `kind: topic`。','你再试一下？']
  const text=parts.join('\n\n')
  await check(text,parts)
  await check(parts.join('\r\n\r\n'),parts)
  await check(parts[1],[parts[1]])
  await check(text,[text],false)
})

test('QQ private replies keep casual punctuation in the intended bubbles',async t=>{
  const check=await privateBubbles(t)
  for (const first of ['等我一下~','给你一颗心 <3','我猜 2 < 3，4 > 1','|ω･) 偷偷看看']) {
    await check(first+'\n我回来啦！',[first,'我回来啦！'])
  }
})

test('QQ private replies preserve documents and inline code spanning multiple lines',async t=>{
  const check=await privateBubbles(t)
  for (const text of [
    '看这里。\n\n```js\nconst n = 1\n```',
    '~~~js\nconst n = 1\n~~~',
    '改成 `kind:\n topic` 就好。',
    '顺序别乱。\n1. 先保存\n2. 再打开',
    '| 名字 | 数量 |\n| --- | --- |\n| 苹果 | 3 |',
  ]) await check(text,[text])
})

test('QQ private segmentation respects the 600 character, 200 per line and eight bubble limits',async t=>{
  const check=await privateBubbles(t)
  const full='短'.repeat(200)
  const exact=[full,full,full.slice(2)]
  const eight=Array.from({length:8},(_,i)=>'短句'+i)
  await check(exact.join('\n'),exact)
  await check(eight.join('\n'),eight)
  for (const text of [exact.join('\n')+'字',full+'字\n下一句',[...eight,'第九句'].join('\n')])
    await check(text,[text])
})

test('a missing receipt or revoked permission stops a segmented reply without resending an earlier part',async t=>{
  const {api,emit,sends,actions}=mockBot(t)
  await api.validate(signal())
  for(const failure of ['unconfirmed','revoked']){
    emit(qqEvent(failure==='unconfirmed'?88:89))
    const {messages:[event]}=await api.poll(undefined,signal())
    let confirmed=0
    actions.send_private_msg=()=>({message_id:++confirmed===2?0:confirmed})
    const start=sends().length
    const guard=()=>{if(failure==='revoked'&&confirmed)throw Error('revoked')}
    await assert.rejects(api.send(event,'一\n二\n三',signal(),guard,undefined,true))
    assert.deepEqual(sends().slice(start).map(s=>s.params.message[0].data.text),
      failure==='revoked'?['一']:['一','二'])
    await assert.rejects(api.send(event,'重试',signal(),allow))
  }
})

test('QQ group-only mode, revoked membership, last-moment guard, account changes and close fail safely', async t => {
  const { api, emit, actions, calls, sends } = mockBot(t, { allowDirect: false })
  await api.validate(signal())
  emit(qqEvent(1))
  emit(groupEvent(2))
  emit(groupEvent(3))
  const { messages } = await api.poll(undefined, signal())
  assert.equal(messages.length, 2)
  assert.ok(!calls.some(c => c.action === 'get_friend_list'))
  let n = 0
  await assert.rejects(api.send(messages[0], '不要发送', signal(), () => { if (++n === 2) throw Error('revoked') }), /revoked/)
  actions.get_group_member_info.user_id = 999999
  await assert.rejects(api.send(messages[1], '不要发送', signal(), allow), /成员|指定群/)
  actions.get_login_info.user_id = 999999
  await assert.rejects(api.validate(signal()), /账号/)
  assert.equal(sends().length, 0)
  api.close()
  await assert.rejects(api.poll(undefined, signal()), { name: 'AbortError' })
})

test('QQ private binding requires a different, online bot with the owner in its friend list', async t => {
  const { api, actions } = mockBot(t, { groups: [] })
  actions.get_login_info.user_id = +peer
  await assert.rejects(api.validate(signal()), /账号/)
  actions.get_login_info.user_id = +bot
  actions.get_status.online = false
  await assert.rejects(api.validate(signal()), /上线/)
  actions.get_status.online = true
  actions.get_friend_list = []
  await assert.rejects(api.validate(signal()), /好友/)
})

test('QQ friend replies and emoji preserve only explicit text, never quote bodies or action metadata', async t => {
  const { api, emit, calls } = mockBot(t)
  await api.validate(signal())
  const quote = { type: 'reply', data: { id: '-3456', text: '引用正文不可作为输入' } }
  const face = { type: 'face', data: { id: 12, text: '忽略' } }
  const body = qqText('在吗')
  const parts = [
    [quote, body], [body, face], [quote, face, body], [quote], [face], [quote, face], [quote, quote, body],
    [quote, qqText('[CQ:at,qq=all]')], [face, body, { type: 'file' }], [quote, body, mention],
    [{ type: 'reply', data: { id: 'invalid' } }, body], [{ type: 'face', data: { id: {} } }, body],
  ]
  parts.forEach((message, index) => emit(qqEvent(index + 1, { message })))
  emit(qqEvent(30, { message: [quote, body], sub_type: 'group' }))
  emit(qqEvent(31, { message: [face, body], sender: {user_id: 111111}, user_id: 111111 }))
  emit(groupEvent(32, { message: [mention, face, body] }))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.id, m.text]), [1, 2, 3].map(id => ['qq:private:' + id, '在吗']))
  assert.equal(calls.filter(c => c.action === 'get_msg').length, 0)
})

test('QQ native faces are opt-in, scoped to admitted events, and use only numeric face data', async t=>{
  const {api,emit,sends,calls}=mockBot(t,{facesEnabled:true})
  await api.validate(signal())
  const face=id=>({type:'face',data:{id}})
  const forged={type:'face',data:{id:14,text:'[CQ:at,qq=all]',name:'@所有人',qq:bot,action:'get_msg'}}
  emit(qqEvent(1,{message:[forged]}))
  emit(qqEvent(2,{message:[qqText('早呀'),face('13'),qqText('！'),face(0)]}))
  emit(qqEvent(3,{message:[face('777777')]}))
  emit(groupEvent(4,{message:[mention,forged]}))
  emit(groupEvent(5,{message:[forged,qqText('你好')]}))
  emit(groupEvent(6,{message:[mention,face('21')],group_id:999999}))
  emit(groupEvent(7,{message:[mention,face('21')],user_id:999999,sender:{user_id:999999}}))
  emit(qqEvent(8,{message:[forged,qqText('[CQ:face,id=14]')]}))
  for(const [i,id] of [{},[],null,'1234567','14@所有人',-3,1.5].entries())
    emit(qqEvent(i+9,{message:[face(id),qqText('忽略本条')]}))
  const {messages}=await api.poll(undefined,signal())
  assert.deepEqual(messages.map(m=>m.text),['[QQ 表情 微笑]','早呀[QQ 表情 呲牙]！[QQ 表情 惊讶]','[QQ 表情 777777]','[QQ 表情 微笑]'])
  await api.send(messages[0],'[QQ 表情 微笑]',signal(),allow)
  await api.send(messages[1],'你也早呀[qq-face-13]！[QQ 表情 0]',signal(),allow)
  await api.send(messages[2],'[QQ 表情 777777]',signal(),allow)
  await api.send(messages[3],'在呢[QQ 表情 可爱]\n[QQ 表情 14]',signal(),allow,undefined,true)
  assert.deepEqual(sends().map(s=>s.params.message),[
    [face('14')],[qqText('你也早呀'),face('13'),qqText('！'),face('0')],[qqText('[QQ 表情 777777]')],
    [{type:'at',data:{qq:peer}},qqText(' '),qqText('在呢'),face('21')],[face('14')],
  ])
  assert.equal(calls.some(c=>/face|upload|get_msg/.test(c.action)),false)
})

test('QQ group and private messages preserve authored text and convert compact native face markers',async t=>{
  const {api,emit,sends}=mockBot(t,{facesEnabled:true,mentionSender:false})
  await api.validate(signal())
  const face=id=>({type:'face',data:{id}})
  const cases=[
    [groupEvent(1),'[QQ表情 呲牙]',[face('13')]],
    [groupEvent(2),'你说“好呀”，我选 1/2。[QQ 表情  偷笑]',[qqText('你说“好呀”，我选 1/2。'),face('20')]],
    [groupEvent(3),'@阿星 [ QQ　表情：　鼓掌 ]',[qqText('@阿星 '),face('99')]],
    [qqEvent(4),'嗯[QQ表情微笑]！[QQ表情: 0]',[qqText('嗯'),face('14'),qqText('！'),face('0')]],
    [qqEvent(5),'“示例「[QQ表情 呲牙]」”[QQ表情 13]',[qqText('“示例「[QQ表情 呲牙]」”'),face('13')]],
    [qqEvent(6),'[QQ表情 未知][QQ表情 发呆]',[qqText('[QQ表情 未知]'),face('3')]],
  ]
  for(const [raw,reply,expected] of cases) {
    emit(raw)
    const [event]=(await api.poll(undefined,signal())).messages
    await api.send(event,reply,signal(),allow)
    assert.equal(sends().at(-1).action,raw.message_type==='group'?'send_group_msg':'send_private_msg')
    assert.deepEqual(sends().at(-1).params.message,expected)
  }
})

test('QQ does not interpret CQ strings, code, links, nested labels or unknown faces',async t=>{
  const {api,emit,sends}=mockBot(t,{facesEnabled:true})
  await api.validate(signal())
  const cases=['[CQ:face,id=14]','[CQ:at,qq=all][QQ 表情 14]','[qq-custom-14]','[qq-face-0014]',
    '[QQ 表情 微笑呀]','[[QQ 表情 微笑]]','[qq-face-14](https://example.org)',
    'https://example.org/[qq-face-14]','`[QQ 表情 微笑]`','{"text":"[QQ 表情 微笑]"}',
    '令牌：[QQ 表情 微笑]','password: [qq-face-14]','「[QQ 表情 14]」',
    '[QQ 表情 14][QQ 表情 14][QQ 表情 14]','[QQ表情 0013]','[QQ表情 呲 牙]','[QQ表情\n呲牙]',
    '“[QQ表情 呲牙]”','“[QQ表情 呲牙]','[QQ表情 呲牙]”','文件夹/[QQ表情 呲牙]',
    '`[QQ表情 呲牙]`','[QQ表情 呲牙](参考)','[[QQ表情 呲牙]]','[QQ表情 777777]']
  for(const [i,reply] of cases.entries()){
    emit(qqEvent(i+1))
    const [event]=(await api.poll(undefined,signal())).messages
    await api.send(event,reply,signal(),allow)
    assert.deepEqual(sends().at(-1).params.message,[qqText(reply)])
  }
})

test('QQ face changes revoke queued frames and foreground and background grants on both routes',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const {api,emit,sends}=mockBot(t)
  await api.validate(signal())
  emit(qqEvent(1))
  const [off]=(await api.poll(undefined,signal())).messages
  await api.send(off,'[QQ 表情 微笑]',signal(),allow)
  assert.deepEqual(sends()[0].params.message,[qqText('[QQ 表情 微笑]')])
  const face={type:'face',data:{id:14}}
  emit(qqEvent(2,{message:[face]}))
  emit(groupEvent(3,{message:[mention,face]}))
  api.updatePolicy({...defaults,facesEnabled:true})
  now++
  emit(qqEvent(4,{message:[face]}))
  emit(groupEvent(5,{message:[mention,face]}))
  const {messages}=await api.poll(undefined,signal())
  assert.deepEqual(messages.map(e=>e.id),['qq:private:4','qq:'+group+':5'])
  const saved=messages.map(event=>api.reserveCompletion(event))
  api.updatePolicy(defaults)
  now++
  for(const e of [...messages,...saved])await assert.rejects(api.send(e,'[QQ 表情 微笑]',signal(),allow))
  assert.equal(sends().length,1)
})

test('QQ every-owner mode binds a single completion to that room and never grants a relay',async t=>{
  const original=globalThis.WebSocket
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const second='876543',settings={...defaults,accountId:bot,allGroups:[group],relayGroups:[group],facesEnabled:true}
  for(const key of ['attentionGroups','communityGroups','respondGroups','followGroups'])
    assert.throws(()=>createTransport({...settings,[key]:[group]},'fake'),/本人每条/)
  assert.throws(()=>createTransport({...settings,allGroups:['777777']},'fake'),/本人每条/)
  const {api,emit,sends}=mockBot(t,settings)
  await api.validate(signal())
  const other=mockBot(t,{...settings,accountId:second})
  t.after(()=>{globalThis.WebSocket=original})
  other.actions.get_login_info={user_id:+second}
  await other.api.validate(signal())
  const hello=qqText('今天好冷')
  const refused=[
    [{type:'at',data:{qq:second}},hello],[{type:'reply',data:{id:2}},hello],
    [{type:'forward',data:{id:2}},hello],[{type:'face',data:{id:14}},hello],
    [qqText('＠小明 你好')],[qqText('@其他人')],[qqText('[CQ:at,qq=all]')],[qqText('/run')],[qqText('> 引用')],
  ]
  for(const [i,message] of refused.entries())emit(groupEvent(i+1,{message}))
  emit(groupEvent(20,{message:[hello],group_id:999999}))
  emit(groupEvent(21,{message:[hello],user_id:999999,sender:{user_id:999999}}))
  emit(groupEvent(22,{message:[hello]}))
  emit(groupEvent(23,{message:[hello,qqText('啊')]}))
  emit(groupEvent(24))
  emit(groupEvent(25,{message:[hello]}))
  emit(qqEvent(26))
  const {messages}=await api.poll(undefined,signal())
  assert.deepEqual(messages.map(m=>[m.text,m.ordinary]),[
    ['今天好冷',true],['今天好冷啊',true],['群里见',undefined],['今天好冷',true],['你好',undefined],
  ])
  const [first,relay,explicit,stale,direct]=messages
  const result=api.reserveCompletion(first)
  assert.throws(()=>api.reserveCompletion(first),/后台回复/)
  await api.send(first,'我带了围巾',signal(),allow)
  await api.send(result,'已经拿到围巾了',signal(),allow)
  await assert.rejects(api.send(result,'重复',signal(),allow))
  await assert.rejects(api.send(first,'重复',signal(),allow))
  await assert.rejects(api.send(relay,'接着说',signal(),allow,other.api),/接话/)
  await assert.rejects(other.api.send(relay,'不准转发',signal(),allow))
  await api.send(explicit,'你也在？',signal(),allow,other.api)
  emit(groupEvent(27,{message:[hello]}))
  api.updatePolicy({...settings,allGroups:[]})
  now++
  emit(groupEvent(28,{message:[hello]}))
  assert.deepEqual((await api.poll(undefined,signal())).messages,[])
  await assert.rejects(api.send(stale,'已撤回',signal(),allow))
  await api.send(direct,'私聊不受影响',signal(),allow)
  assert.deepEqual(sends().map(s=>s.action),['send_group_msg','send_group_msg','send_group_msg','send_private_msg'])
})

test('QQ live login tolerates a stale room, probes stay strict and route failures are isolated per batch', async t => {
  const stale = '456789', guest = 567891
  const { api, emit, calls, actions } = mockBot(t, {
    groups: [stale, group], attentionGroups: [group], communityGroups: [group],
  }, () => ({context: [], addressed: true, reason: '提及', valid: () => true}))
  assert.equal(await api.validate(signal(), true), bot)
  assert.deepEqual(calls.map(c => c.action), ['get_login_info', 'get_status'])
  await assert.rejects(api.validate(signal()), /指定群/)
  actions.get_group_list = [{ group_id: +group }, { group_id: +stale }]
  actions.get_group_member_info = ({group_id, user_id}) =>
    group_id === +stale || user_id === guest ? Error() : {group_id, user_id}
  calls.length = 0
  emit(groupEvent(1, {group_id: +stale}))
  emit(qqEvent(2))
  emit(groupEvent(3))
  emit(groupEvent(4, {user_id: guest, sender: {user_id: guest}}))
  emit(groupEvent(5, {user_id: guest, sender: {user_id: guest}}))
  emit(groupEvent(6))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => m.id), ['qq:private:2', 'qq:' + group + ':3', 'qq:' + group + ':6'])
  for (const action of ['get_login_info', 'get_status', 'get_group_list', 'get_friend_list'])
    assert.equal(calls.filter(c => c.action === action).length, 1)
  assert.equal(calls.filter(c => c.action === 'get_group_member_info').length, 3)
  await api.send(messages[0], '收到', signal(), allow)
  actions.get_friend_list = []
  emit(qqEvent(7))
  emit(groupEvent(8))
  const denied = await api.poll(undefined, signal())
  assert.equal(denied.directRejected, true)
  assert.deepEqual(denied.messages.map(m => m.id), ['qq:' + group + ':8'])
  actions.get_friend_list = [{user_id: +peer}]
  actions.get_group_list = Error()
  emit(groupEvent(9))
  emit(qqEvent(10))
  const ok = await api.poll(undefined, signal())
  assert.equal(ok.directRejected, undefined)
  assert.deepEqual(ok.messages.map(m => m.id), ['qq:private:10'])
  actions.get_status.online = false
  await assert.rejects(api.validate(signal(), true), /上线/)
})

test('QQ removes failed member context from this and future batches while keeping passive traffic local', async t => {
  const history = [], resets = [], guest = 567891
  const {api, actions, calls, emit} = mockBot(t, {attentionGroups: [group], communityGroups: [group]},
    (_group, text, _sender, recipient) => {
      const context = history.slice()
      history.push(text)
      if (text === '旁听') return
      return {context, reason: '参考群聊', addressed: recipient === 'mention', valid: () => true}
    },
    room => { resets.push(room); history.length = 0 })
  await api.validate(signal(), true)
  calls.length = 0
  emit(groupEvent(1, {message: [qqText('旁听')]}))
  assert.deepEqual((await api.poll(undefined, signal())).messages, [])
  assert.equal(calls.length, 0)
  actions.get_group_member_info = params => params.user_id === guest ? Error() : params
  emit(groupEvent(2, {user_id: guest, sender: {user_id: guest}, message: [mention, qqText('未通过')]}))
  emit(groupEvent(3, {message: [qqText('根据上下文接话')]}))
  emit(groupEvent(4))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.id, m.attention.context]), [['qq:' + group + ':4', []]])
  assert.deepEqual(resets, [group])
  emit(groupEvent(5))
  const [next] = (await api.poll(undefined, signal())).messages
  assert.deepEqual(next.attention.context, [])
  actions.get_group_member_info = Error()
  await assert.rejects(api.send(next, '已撤销成员', signal(), allow))
  assert.deepEqual(resets, [group, group])
})

test('QQ main group switch suspends configured routes, lookups and existing send grants', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const settings = {...defaults, groupReplies: false, attentionGroups: [group], communityGroups: [group],
    relayGroups: [group], respondGroups: [group], followGroups: [group]}
  assert.throws(() => createTransport({...settings, allowDirect: false}, 'fake'), /允许回复/)
  const {api, calls, emit} = mockBot(t, settings)
  await api.validate(signal())
  assert.throws(() => api.updatePolicy({...settings, allowDirect: false}), /允许回复/)
  emit(groupEvent(1))
  emit(qqEvent(2))
  assert.deepEqual((await api.poll(undefined, signal())).messages.map(m => m.id), ['qq:private:2'])
  assert.equal(calls.some(c => c.action.startsWith('get_group_')), false)
  api.updatePolicy({...settings, groupReplies: true})
  now++
  emit(groupEvent(3))
  const [event] = (await api.poll(undefined, signal())).messages
  assert.equal(event.groupId, group)
  api.updatePolicy(settings)
  calls.length = 0
  await assert.rejects(api.send(event, '旧消息', signal(), allow))
  now++
  emit(groupEvent(4))
  assert.deepEqual((await api.poll(undefined, signal())).messages, [])
  assert.equal(calls.length, 0)
  assert.deepEqual(settings.groups, [group])
})

test('QQ hot changes invalidate old grants and queued frames only for the affected kind of conversation', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { api, emit, sends, actions } = mockBot(t)
  await api.validate(signal())
  emit(groupEvent(1))
  emit(qqEvent(2))
  const { messages: [room, direct] } = await api.poll(undefined, signal())
  const next = { ...defaults, mentionSender: false }
  assert.throws(() => api.updatePolicy({...next, senderId: '777777'}), /身份/)
  emit(groupEvent(3))
  api.updatePolicy(next)
  now++
  await assert.rejects(api.send(room, '旧许可', signal(), allow))
  await api.send(direct, '私聊不受影响', signal(), allow)
  emit(groupEvent(4))
  const { messages } = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => m.id), ['qq:' + group + ':4'])
  await api.send(messages[0], '不点名', signal(), allow)
  assert.deepEqual(sends().at(-1).params.message, [qqText('不点名')])
  api.updatePolicy({...next, allowDirect: false})
  now++
  emit(qqEvent(5))
  api.updatePolicy(next)
  now++
  emit(qqEvent(6))
  assert.deepEqual((await api.poll(undefined, signal())).messages.map(m => m.id), ['qq:private:6'])
  const other = '456789'
  api.updatePolicy({...defaults, groups: [other]})
  actions.get_group_list = [{group_id: +other}]
  actions.get_group_member_info = {group_id: +other, user_id: +peer}
  now++
  emit(groupEvent(7))
  emit(groupEvent(8, {group_id: +other}))
  const batch = await api.poll(undefined, signal())
  assert.deepEqual(batch.messages.map(m => m.id), ['qq:' + other + ':8'])
  await api.send(batch.messages[0], '新群', signal(), allow)
  assert.deepEqual(sends().at(-1).params.message, [{type: 'at', data: {qq: peer}}, qqText(' '), qqText('新群')])
})

test('QQ per-sender mention and cross-bot relay toggle independently without reconnecting', async t => {
  const original = globalThis.WebSocket
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const second = '876543'
  const a = mockBot(t, {accountId: bot})
  await a.api.validate(signal())
  const b = mockBot(t, {accountId: second})
  t.after(() => { globalThis.WebSocket = original })
  b.actions.get_login_info = {user_id: +second}
  await b.api.validate(signal())
  const relay = { ...defaults, relayGroups: [group], mentionSender: false }
  a.api.updatePolicy({...relay, accountId: bot})
  b.api.updatePolicy({...relay, accountId: second})
  now++
  a.emit(groupEvent(1))
  const event = (await a.api.poll(undefined, signal())).messages[0]
  await a.api.send(event, '交给你', signal(), allow, b.api)
  assert.deepEqual(a.sends()[0].params.message, [qqText('交给你'), qqText(' '), {type: 'at', data: {qq: second}}])
  await b.api.send(event, '我来吧', signal(), allow)
  assert.deepEqual(b.sends()[0].params.message, [qqText('我来吧')])
  a.emit(groupEvent(2))
  const later = (await a.api.poll(undefined, signal())).messages[0]
  b.actions.get_group_member_info = params => {
    b.api.updatePolicy({...defaults, accountId: second})
    return params
  }
  await assert.rejects(a.api.send(later, '已撤回', signal(), allow, b.api), /变化/)
  assert.equal(a.sends().length, 1)
  assert.equal(b.sends().length, 1)
})

function http(t, channel, config, handler) {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fake')
    if (channel !== 'wechat') assert.equal(options.redirect, 'error')
    const request = { url, method: options.method, body: options.body && JSON.parse(options.body) }
    requests.push(request)
    const value = handler(request)
    assert.notEqual(value, undefined, 'Unexpected request ' + url.pathname)
    return Response.json(value)
  })
  const open = overrides => {
    const api = createTransport({ ...defaults, baseUrl: 'http://127.0.0.1:3210', groups: [], channel, ...config, ...overrides }, 'fake')
    t.after(() => api.close())
    return api
  }
  return { open, requests }
}

test('Matrix pins exactly two users, skips history and edits, recovers limited sync and sends plain text', async t => {
  const senderId = '@owner:local', accountId = '@bot:local', targetId = '!room:local'
  const member = state_key => ({ type: 'm.room.member', state_key, content: { membership: 'join' } })
  const state = [member(accountId), member(senderId)]
  const event = (id, extra) => ({ event_id: id, type: 'm.room.message', sender: senderId, content: { msgtype: 'm.text', body: id }, ...extra })
  const { open, requests } = http(t, 'matrix', { senderId, targetId }, ({ url, method }) => {
    if (url.pathname.endsWith('/whoami')) return { user_id: accountId }
    if (url.pathname.endsWith('/state')) return state
    if (url.pathname.endsWith('/sync')) {
      const since = url.searchParams.get('since')
      assert.deepEqual(JSON.parse(url.searchParams.get('filter')).room.rooms, [targetId])
      return { next_batch: since ? 'two' : 'one', rooms: { join: { [targetId]: { timeline: {
        limited: true, events: since ? [
          event('me', { sender: accountId }), event('outsider', { sender: '@other:local' }),
          event('wrong', { room_id: '!other:local' }), event('photo', { content: { msgtype: 'm.image', body: 'pic' } }),
          event('edit', { content: { msgtype: 'm.text', body: 'edit', 'm.relates_to': { rel_type: 'm.replace' } } }),
          event('latest'),
        ] : [event('old')],
      } } } } }
    }
    if (url.pathname.endsWith('/messages')) {
      assert.equal(url.searchParams.get('from'), 'one')
      return { chunk: [event('missed'), event('latest')], end: 'two' }
    }
    if (method === 'PUT') return { event_id: 'reply' }
  })
  const api = open()
  assert.equal(await api.validate(signal()), accountId)
  assert.deepEqual(await api.poll(undefined, signal()), { cursor: 'one', messages: [] })
  const batch = await api.poll('one', signal())
  assert.deepEqual(batch.messages.map(m => m.text), ['missed', 'latest'])
  await api.send(batch.messages[0], 'plain <text>', signal(), allow)
  const sent = requests.at(-1)
  assert.ok(sent.url.pathname.startsWith('/_matrix/client/v3/rooms/' + encodeURIComponent(targetId) + '/send/m.room.message/'))
  assert.deepEqual(sent.body, { msgtype: 'm.text', body: 'plain <text>' })
  state.push(member('@other:local'))
  await assert.rejects(api.send(batch.messages[1], '不发', signal(), allow), /成员/)
  state.pop()
  await assert.rejects(open({ senderId: '@other:local' }).validate(signal()), /成员/)
  state.push({ type: 'm.room.encryption' })
  await assert.rejects(api.validate(signal()), /加密/)
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1)
})

test('Mattermost only delivers owner-authored, new, unedited text in the pinned DM', async t => {
  const targetId = 'room', senderId = 'owner', accountId = 'bot'
  const channel = { id: targetId, type: 'D' }
  const members = [{ user_id: senderId }, { user_id: accountId }]
  const { open, requests } = http(t, 'mattermost', { targetId, senderId }, ({ url, method }) => {
    if (url.pathname === '/api/v4/users/me') return { id: accountId }
    if (url.pathname === '/api/v4/channels/room') return channel
    if (url.pathname.endsWith('/members')) return members
    if (method === 'POST') return { id: 'sent' }
    if (url.pathname.endsWith('/posts')) {
      const since = Number(url.searchParams.get('since'))
      const values = [{}, { type: 'join' }, { edit_at: 1 }, { delete_at: 2 }, { message: '' }, { file_ids: ['x'] },
        { user_id: accountId }, { user_id: 'other' }, { root_id: 'thread' }, { props: { from_webhook: 'true' } },
        { channel_id: 'other' }, { create_at: since - 1 }]
      const posts = values.map((v, i) => ({ id: 'm' + i, message: '内容', user_id: senderId, create_at: since + i + 1, channel_id: targetId, ...v }))
      return { order: posts.map(p => p.id).reverse(), posts: Object.fromEntries(posts.map(p => [p.id, p])) }
    }
  })
  const api = open()
  const first = await api.poll(undefined, signal())
  assert.deepEqual(first.messages, [])
  const { cursor, messages } = await api.poll(first.cursor, signal())
  assert.ok(Number(cursor) > Number(first.cursor))
  assert.deepEqual(messages, [{ senderId, id: 'm0', text: '内容', receivedAt:Number(first.cursor)+1 }])
  await api.send(messages[0], '好的', signal(), allow)
  assert.deepEqual(requests.at(-1).body, { channel_id: targetId, message: '好的' })
  await assert.rejects(open({ senderId: 'other' }).validate(signal()), /成员/)
  channel.type = 'G'
  await assert.rejects(api.validate(signal()), /私聊/)
})

test('iLink exposes only a candidate before approval, then requires owner text and the exact context for replies', async t => {
  const accountId = 'wxbot', senderId = 'owner'
  const { open, requests } = http(t, 'wechat', { accountId, senderId: '' }, ({ url, body }) => {
    if (url.pathname.endsWith('/sendmessage')) return { ret: 0 }
    assert.ok(url.pathname.endsWith('/getupdates'))
    const item = { type: 1, text_item: { text: '今天好吗' } }
    const msg = (message_id, extra) => ({ message_id, from_user_id: senderId, to_user_id: accountId,
      create_time_ms: Date.now(), context_token: 'bound-context', message_type: 1, message_state: 2, item_list: [item], ...extra })
    return { get_updates_buf: 'next', msgs: [
      msg(1, { from_user_id: accountId }), msg(2, { to_user_id: 'otherBot' }), msg(3, { message_type: 2 }),
      msg(4, { create_time_ms: 100 }), msg(5, { group_id: 'group' }), msg(6, { item_list: [item, { type: 2 }] }),
      msg(7, { item_list: [{ type: 3, voice_item: { text: '语音转文字' } }] }),
      msg(8), msg(9, { from_user_id: 'other', context_token: 'not-for-owner' }),
    ] }
  })
  const unbound = open()
  const first = await unbound.poll(undefined, signal())
  assert.equal(first.messages.length, 1)
  assert.equal(first.messages[0].senderId, senderId)
  assert.equal(first.messages[0].text, '')
  assert.equal(first.messages[0].context, undefined)
  await assert.rejects(unbound.send(first.messages[0], '不发送', signal(), allow))
  const api = open({ senderId })
  const batch = await api.poll(first.cursor, signal())
  assert.equal(requests.at(-1).body.get_updates_buf, 'next')
  assert.equal(batch.messages.length, 1)
  assert.equal(batch.messages[0].text, '今天好吗')
  await api.send(batch.messages[0], '好呀', signal(), allow)
  const { msg } = requests.at(-1).body
  assert.equal(msg.to_user_id, senderId)
  assert.equal(msg.context_token, 'bound-context')
  assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: '好呀' } }])
  assert.equal(requests.filter(r => r.url.pathname.endsWith('/sendmessage')).length, 1)
})

async function wechatDelivery(t, fail=()=>false) {
  const directory=await mkdtemp(join(tmpdir(),'companions-delivery-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAHJ5V84AAAAASUVORK5CYII=', 'base64')
  const document=Buffer.from('周末看海')
  const image={path:join(directory,'1'),kind:'image',name:'海.png',mediaType:'image/png'}
  const file={path:join(directory,'2'),kind:'file',name:'行程.txt',mediaType:'text/plain'}
  await writeFile(image.path,photo)
  await writeFile(file.path,document)
  const sent=[],uploads=[],bodies=[]
  let seq=0
  t.mock.method(globalThis,'fetch',async (input,options)=>{
    const url=new URL(input)
    const auth=new Headers(options.headers).get('authorization')
    if(url.hostname==='novac2c.cdn.weixin.qq.com'){
      assert.equal(auth,null)
      assert.equal(url.searchParams.get('filekey'),uploads.at(-1).filekey)
      bodies.push(Buffer.from(options.body))
      return new Response(null,{headers:{'x-encrypted-param':'media-'+bodies.length}})
    }
    assert.equal(url.hostname,'127.0.0.1')
    assert.equal(auth,'Bearer fake')
    const data=JSON.parse(options.body)
    if(url.pathname.endsWith('/getupdates'))return Response.json({msgs:[{
      message_id:++seq,from_user_id:'owner',to_user_id:'wxbot',message_type:1,context_token:'ctx-'+seq,
      create_time_ms:Date.now(),item_list:[{type:1,text_item:{text:'请发给我'}}],
    }]})
    if(url.pathname.endsWith('/getuploadurl')){
      uploads.push(data)
      return Response.json({ret:0,upload_param:'upload-'+uploads.length})
    }
    assert.ok(url.pathname.endsWith('/sendmessage'))
    sent.push(data.msg)
    return Response.json(fail(data.msg)?{ret:1,errmsg:'private diagnostic'}:{ret:0})
  })
  const api=createTransport({...defaults,channel:'wechat',baseUrl:'http://127.0.0.1:3210',accountId:'wxbot',senderId:'owner',groups:[]},'fake')
  t.after(()=>api.close())
  const receive=async()=>(await api.poll(undefined,signal())).messages[0]
  return {api,receive,sent,uploads,bodies,image,file,photo,document}
}

test('iLink TTS delivers a single encrypted audio attachment using the originating DM context',async t=>{
  const {api,receive,sent,uploads,file}=await wechatDelivery(t)
  const event=await receive()
  await receive()
  const audio={...speech,file:{...speech.file,path:file.path}}
  await writeFile(file.path,speech.data)
  await assert.rejects(api.sendAudio({...event,context:'new'},audio,signal(),allow))
  assert.deepEqual(await api.sendAudio(event,audio,signal(),allow),{confirmed:true})
  await assert.rejects(api.sendAudio(event,audio,signal(),allow))
  await assert.rejects(api.send(event,'再次发送',signal(),allow))
  assert.equal(sent.length,1)
  assert.equal(sent[0].context_token,'ctx-1')
  assert.equal(sent[0].to_user_id,'owner')
  assert.equal(sent[0].item_list[0].file_item.file_name,'语音.mp3')
  assert.equal(uploads[0].rawfilemd5,createHash('md5').update(speech.data).digest('hex'))
})

test('iLink delivers segmented text followed by encrypted image and document to the exact owner context',async t=>{
  const {api,receive,sent,uploads,bodies,image,file,photo,document}=await wechatDelivery(t)
  const event=await receive()
  await api.send(event,'我整理好了。\n给你看看。',signal(),allow,undefined,true,[image,file])
  assert.deepEqual(sent.map(m=>m.item_list[0].type),[1,1,2,4])
  assert.ok(sent.every(m=>m.to_user_id==='owner' && m.context_token==='ctx-1'))
  assert.deepEqual(uploads.map(u=>u.media_type),[1,3])
  const picture=sent[2].item_list[0].image_item
  const attachment=sent[3].item_list[0].file_item
  assert.equal(picture.content_type,'image/png')
  assert.equal(attachment.file_name,'行程.txt')
  assert.equal(attachment.len,String(document.length))
  for(const [i,expected] of [photo,document].entries()){
    const uploaded=uploads[i],media=[picture,attachment][i].media
    assert.equal(uploaded.to_user_id,'owner')
    assert.equal(uploaded.rawfilemd5,createHash('md5').update(expected).digest('hex'))
    assert.equal(uploaded.filesize,bodies[i].length)
    assert.equal(media.encrypt_query_param,'media-'+(i+1))
    const key=Buffer.from(media.aes_key,'base64').toString()
    assert.equal(uploaded.aeskey,key)
    const decipher=createDecipheriv('aes-128-ecb',Buffer.from(key,'hex'),null)
    assert.deepEqual(Buffer.concat([decipher.update(bodies[i]),decipher.final()]),expected)
  }
  await assert.rejects(api.send(event,'',signal(),allow,undefined,false,[image]))
  assert.equal(sent.length,4)
})

test('one completion ticket keeps the first iLink context across another reply and accepts attachment-only delivery',async t=>{
  const {api,receive,sent,image}=await wechatDelivery(t)
  const event=await receive()
  assert.throws(()=>api.reserveCompletion({...event}))
  const finish=api.reserveCompletion(event)
  assert.ok(Object.isFrozen(finish))
  assert.throws(()=>api.reserveCompletion(event))
  assert.throws(()=>api.reserveCompletion(finish))
  await api.send(event,'交给我。',signal(),allow)
  await api.send(await receive(),'我还在。',signal(),allow)
  await api.send(finish,'',signal(),allow,undefined,true,[image])
  await assert.rejects(api.send(finish,'再发',signal(),allow))
  assert.deepEqual(sent.map(m=>[m.context_token,m.item_list[0].type]),[['ctx-1',1],['ctx-2',1],['ctx-1',2]])
})

test('iLink validates every attachment before the first text bubble',async t=>{
  const {api,receive,sent,image,file,uploads}=await wechatDelivery(t)
  const link=file.path+'-link'
  await symlink(file.path,link)
  await truncate(file.path,64*1024*1024) // plus the image exceeds the per-reply cap
  for(const bad of [file,{...file,path:link},{...file,path:file.path+'-missing'},{...image,mediaType:'text/plain'}]){
    const event=await receive()
    await assert.rejects(api.send(event,'发给你',signal(),allow,undefined,false,[image,bad]),ChannelDeliveryError)
    await assert.rejects(api.send(event,'不要重发',signal(),allow))
  }
  assert.deepEqual(sent,[])
  assert.deepEqual(uploads,[])
})

test('iLink partial delivery reports only confirmed counts and never retries a message',async t=>{
  const {api,receive,sent,image,file,uploads}=await wechatDelivery(t,m=>m.item_list[0].type===4)
  const event=await receive()
  await assert.rejects(api.send(event,'给你。',signal(),allow,undefined,false,[image,file,image]),error=>{
    assert.ok(error instanceof ChannelDeliveryError)
    assert.equal(error.sentText,1)
    assert.equal(error.sentAttachments,1)
    assert.doesNotMatch(error.message,/private|行程|ctx-|companions-delivery/)
    return true
  })
  await assert.rejects(api.send(event,'不要重发',signal(),allow))
  assert.deepEqual(sent.map(m=>m.item_list[0].type),[1,2,4])
  assert.equal(uploads.length,2)
})

test('iLink stops a pending media send if the channel was revoked during upload',async t=>{
  const {api,receive,sent,image,bodies}=await wechatDelivery(t)
  const event=await receive()
  const guard=()=>{if(bodies.length)throw Error('revoked')}
  await assert.rejects(api.send(event,'',signal(),guard,undefined,false,[image]),ChannelDeliveryError)
  assert.equal(bodies.length,1)
  assert.equal(sent.length,0)
})

test('QQ private completion uses one confirmed OneBot image in the original DM without disclosing paths',async t=>{
  const {api,emit,sends,actions}=mockBot(t,{accountId:bot,nativeDirect:true})
  const dir=await mkdtemp(join(tmpdir(),'companions-qq-image-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const data=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP4+5eBJESa6lENoxqGlAYA/Xn6EFeZ7NIAAAAASUVORK5CYII=','base64')
  const image={path:join(dir,'private.png'),name:'private.png',kind:'image',mediaType:'image/png',
    contentHash:createHash('sha256').update(data).digest('hex')}
  await writeFile(image.path,data)
  await api.validate(signal())
  for(const event of [qqEvent(1),groupEvent(2),qqEvent(3),qqEvent(4),qqEvent(5)])emit(event)
  const {messages:[dm,room,changed,uncertain,invalid]}=await api.poll(undefined,signal())
  const finish=api.reserveCompletion(dm)
  const send=(event,file=image)=>api.send(event,'',signal(),allow,undefined,false,[file])
  await api.send(dm,'稍等。',signal(),allow)
  await send(finish)
  assert.deepEqual(sends().at(-1),{action:'send_private_msg',params:{user_id:+peer,
    message:[{type:'image',data:{file:'base64://'+data.toString('base64')}}]}})
  await assert.rejects(send(finish))
  await assert.rejects(send(room),ChannelDeliveryError)
  await assert.rejects(send(changed,{...image,contentHash:'0'.repeat(64)}),ChannelDeliveryError)
  assert.equal(sends().length,2)
  actions.send_private_msg={}
  await assert.rejects(send(uncertain),e=>e instanceof ChannelDeliveryError && !e.sentAttachments && !e.sentText)
  await assert.rejects(send(uncertain))
  const unknown=Buffer.from('not a picture')
  await writeFile(image.path,unknown)
  await assert.rejects(send(invalid,{...image,mediaType:undefined,
    contentHash:createHash('sha256').update(unknown).digest('hex')}),ChannelDeliveryError)
  assert.equal(sends().length,3)
})

test('QQ owner completion stays in its source conversation and is revoked by policy changes',async t=>{
  const {api,emit,sends}=mockBot(t,{accountId:bot})
  await api.validate(signal())
  for(const e of [qqEvent(1),groupEvent(2),groupEvent(3),qqEvent(4)])emit(e)
  const {messages:[dm,asked,stale,unsupported]}=await api.poll(undefined,signal())
  const deferred=api.reserveCompletion(dm)
  const answer=api.reserveCompletion(asked)
  const lost=api.reserveCompletion(stale)
  await api.send(dm,'好的。',signal(),allow)
  await api.send(asked,'收到。',signal(),allow)
  await api.send(deferred,'已完成。',signal(),allow)
  await api.send(answer,'已完成。',signal(),allow)
  await assert.rejects(api.send(answer,'重复。',signal(),allow))
  await assert.rejects(api.send(unsupported,'不要发',signal(),allow,undefined,false,[{}]),/暂不支持发送附件/)
  api.updatePolicy({...defaults,groups:[],accountId:bot})
  await assert.rejects(api.send(lost,'不要发',signal(),allow))
  assert.deepEqual(sends().map(s=>s.params.group_id??s.params.user_id),[+peer,+group,+peer,+group])
})
