import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {Roster} from './roster.ts'; export {Channels} from './channels.ts';export {QQFollowups,shortQuestion} from './channel-follow.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,Channels,QQFollowups,shortQuestion}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const owner='230001',group='340001',other='340002'
const bot=i=>String(120001+i)
const partner=i=>'new-peer-'+i
const names=['望舒','清风','白露','霜月']
const at=qq=>({type:'at',data:{qq}})
const text=value=>({type:'text',data:{text:value}})

// Check the rendered model input. Only normalize the wall clock so that
// missing timestamps, reordered rows and misplaced sticker data still fail.
function dialogue(request) {
  const message=request.messages.at(-1)
  assert.equal(message.role,'user')
  const block=message.content.at(-1)
  assert.equal(block.type,'text')
  const body=block.text.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/gu,'[时间]')
  assert.match(body,/^(?:【群聊历史】\n.+\n\n)?【当前群内发言】\n\[时间\] [^\n]+：[^\n]+$/su)
  return body
}

function assertCurrent(request,author,prompt) {
  assert.equal(dialogue(request).split('\n').at(-1),'[时间] '+author+'：'+prompt)
}

async function wait(check){
  for(let n=0;n<300;n++){
    if(check())return
    await delay(15)
  }
  throw Error('Local QQ simulation timed out')
}

// Real protocol frames on a loopback WebSocket. All identities, credentials,
// LLM, group memberships and QQ delivery confirmations are synthetic.
async function fixture(t,connections,respond,onRecord,journal,native,nativeGroup,model){
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const clients=new Map(),sends=[],prompts=[],vault=new Map(),actions=[],records=[],directRecords=[],memberChecks=[]
  let refused=false,stickerRefused=false
  server.on('connection',(socket,req)=>{
    const account=req.url.slice(1)
    clients.set(account,socket)
    socket.on('message',bytes=>{
      const {action,params,echo}=JSON.parse(bytes.toString())
      actions.push(action)
      if(action==='get_group_member_info')memberChecks.push(params)
      const result={
        get_login_info:{user_id:Number(account)},get_status:{online:true,good:true},
        get_friend_list:[{user_id:+owner}],
        get_group_list:[{group_id:+group,group_name:'  周末远足  '},{group_id:+other,group_name:'不可信\n群名'}],
        get_group_member_info:{user_id:params.user_id,group_id:params.group_id},
        fetch_custom_face_detail:[{emoji_id:'hidden-id',desc:''},{emoji_id:'private',desc:'专属昵称'},
          {emoji_id:'pink',desc:'欢呼 鼓劲'},{emoji_id:'blue',desc:'捂眼',url:'https://invalid.example/pic'}],
        send_custom_face:{message_id:stickerRefused?0:-(sends.length+1)},
        send_group_msg:{message_id:refused?0:sends.length+1},
        send_private_msg:{message_id:refused?0:sends.length+1},
      }
      assert.ok(Object.hasOwn(result,action),action)
      if(action.startsWith('send_'))sends.push({account,params})
      socket.send(JSON.stringify({status:'ok',retcode:0,echo,data:result[action]}))
    })
  })
  const services={
    credentials:{
      readRecord:async k=>vault.get(k),
      async modifyRecord(k,f){vault.set(k,await f(vault.get(k)))},
      async deleteRecord(k){vault.delete(k)},
    },
    agentDefaultModel:{currentSelection:()=>({provider:'fake',model:'mock'})},
    llm:{async *stream(input){
      prompts.push(input)
      assert.deepEqual(input.tools,[])
      yield {type:'text-delta',text:await respond(input,prompts.length)}
      yield {type:'finish',reason:{kind:'stop'}}
    }},
  }
  const roster=new Roster(':memory:')
  const channels=new Channels({get:k=>services[k]},roster,{feed:event=>{
    records.push(event)
    return onRecord?.(event)
  },directFeed:event=>{directRecords.push(event)},journal,native,nativeGroup,model})
  t.after(()=>{
    channels.close()
    for(const client of server.clients)client.terminate()
    server.close()
    roster.close()
  })
  const signal=new AbortController().signal
  const call=async(i,op,fields={})=>channels.manage({id:partner(i),channel:'qq',op,
    version:roster.channels.list(partner(i))[0]?.version??0,...fields},signal)
  const configs=[]
  for(const [i,extra] of connections.entries()){
    const config={baseUrl:'ws://127.0.0.1:'+server.address().port+'/'+bot(i),token:'',
      senderId:owner,allowDirect:false,groups:[group,other],relayGroups:[group],...extra}
    configs.push(config)
    roster.change('save',{creating:true,entry:{id:partner(i),name:names[i],group:'male'},
      identity:{initialRelation:'一起长大的老友',address:'专属昵称',roleText:'私人设定',groupPersona:'聊起天气很活泼'}},'')
    if(config.mirrorDirect){
      const {session}=roster.reserveChat(partner(i),'test')
      roster.finishChat(partner(i),session,'test')
    }
    const saved=await call(i,'save',config)
    assert.deepEqual(saved.channels[0].relayGroups??[],config.relayGroups??[])
    assert.deepEqual(saved.channels[0].followGroups??[],config.followGroups??[])
    assert.deepEqual(saved.channels[0].respondGroups??[],config.respondGroups??[])
    for(const key of ['attentionGroups','communityGroups','mirrorDirect'])assert.deepEqual(saved.channels[0][key],config[key])
    await call(i,'enable')
  }
  await wait(()=>[...channels.live.values()].every(item=>item.state.status==='running'))
  const emit=(i,id,mentions=[bot(i)],prompt='今天天气如何？',sender=owner,room=group,seq,quote)=>{
    clients.get(bot(i)).send(JSON.stringify({post_type:'message',message_type:'group',sub_type:'normal',
      self_id:+bot(i),sender:{user_id:+sender},user_id:+sender,group_id:+room,time:Math.floor(Date.now()/1000),
      message_id:id,message_seq:seq,message:[...(quote?[{type:'reply',data:{id:String(quote)}}]:[]),...mentions.map(at),text(prompt)]}))
  }
  const direct=(i,id,prompt,sender=owner)=>clients.get(bot(i)).send(JSON.stringify({
    post_type:'message',message_type:'private',sub_type:'friend',self_id:+bot(i),user_id:+sender,
    time:Math.floor(Date.now()/1000),message_id:id,message:[text(prompt)]}))
  const idle=()=>wait(()=>[...channels.live.values()].every(item=>!item.serving))
  const recent=(sender=owner,room=group)=>channels.recentGroup(sender,room)
  return {roster,configs,call,prompts,sends,emit,idle,direct,actions,records,directRecords,memberChecks,recent,
    clients,vault,services,refuseSticker:()=>{stickerRefused=true},refuse:()=>{refused=true}}
}

test('one real owner mention may hand off twice, requires confirmed OneBot sends and never learns from the next speaker',async t=>{
  const {emit,sends,prompts,roster,idle,records}=await fixture(t,[{},{},{},{}],(_,i)=>
    ['我去看了。\n@清风','会下雨。 ＠白露！','带把伞。 @霜月'][i-1])
  emit(0,1,[bot(0)],'记住我喜欢下雨天')
  emit(0,1,[bot(0)],'重复投递')
  emit(1,2,[bot(1)],'换我说',bot(0))
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(prompts.length,3)
  assert.deepEqual(sends.map(s=>s.account),[bot(0),bot(1),bot(2)])
  assert.deepEqual(sends.map(s=>s.params.message.filter(p=>p.type==='at').map(p=>p.data.qq)),
    [[owner,bot(1)],[owner,bot(2)],[owner]])
  assert.equal(sends[0].params.message[2].data.text,'我去看了。')
  assert.ok(sends.every(s=>s.params.group_id===+group))
  assert.match(prompts[0].system,/清风/)
  assert.match(prompts[0].system,/聊起天气很活泼/)
  assert.doesNotMatch(prompts[2].system,/同群可接话/)
  assert.match(prompts[1].messages[0].content[0].text,/我去看了/)
  assert.doesNotMatch(prompts[2].messages[0].content[0].text,/我去看了/)
  assert.match(prompts[2].messages[0].content[0].text,/会下雨/)
  assert.doesNotMatch(JSON.stringify(prompts),/一起长大的老友|专属昵称|私人设定|230001|120001|120002/)
  assert.equal(roster.mind(partner(0)).notes.length,1)
  assert.equal(roster.mind(partner(1)).notes.length,0)
  assert.equal(roster.mind(partner(2)).notes.length,0)
  assert.deepEqual(records.map(record=>[record.eventId,record.name,record.reply]),[
    ['qq:'+group+':1',names[0],'我去看了。 @清风'],['qq:'+group+':1',names[1],'会下雨。 @白露'],
    ['qq:'+group+':1',names[2],'带把伞。 @霜月'],
  ])
})

test('multi-at replies once per named bot without handoff, unauthorized names, owner text and other group never grant relay',async t=>{
  const {emit,sends,prompts,call,configs,idle}=await fixture(t,[{},{},{relayGroups:[]},{senderId:'230002'}],()=> '接话吧。 @清风')
  emit(0,1,[bot(0),bot(2)])
  emit(0,2,[],'@望舒 @清风 只是文字')
  emit(0,3,[bot(0),bot(3)])
  emit(0,4,[bot(0),bot(1),bot(2),bot(3)])
  for(const i of [0,1])emit(i,5,[bot(0),bot(1),bot(1)])
  await wait(()=>sends.length===2)
  await idle()
  emit(0,6,[bot(0)],'另一个群',owner,other)
  emit(2,7)
  await wait(()=>sends.length===4)
  await idle()
  assert.equal(prompts.length,4)
  assert.ok(prompts.every(p=>!p.system.includes('同群可接话')))
  assert.ok(sends.every(s=>s.params.message.filter(p=>p.type==='at').length===1))
  assert.deepEqual(sends.map(s=>s.account).sort(),[bot(0),bot(0),bot(1),bot(2)])
  await call(2,'disable')
  await assert.rejects(call(2,'save',{...configs[2],relayGroups:['555555']}),/指定的 QQ 群/)
  await assert.rejects(call(2,'save',{...configs[2],relayGroups:group}),/指定的 QQ 群/)
  await assert.rejects(call(2,'save',{...configs[2],followGroups:['555555']}),/指定的 QQ 群/)
  await assert.rejects(call(2,'save',{...configs[2],respondGroups:['555555']}),/指定的 QQ 群/)
})

test('failed first delivery never creates a permit for the second account',async t=>{
  const {emit,refuse,prompts,sends,idle,records,recent}=await fixture(t,[{},{}],()=> '你觉得呢？ @清风')
  refuse()
  emit(0,1)
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(prompts.length,1)
  assert.deepEqual(records,[])
  assert.deepEqual(recent(),[])
})

test('revoking the source while a second speaker is thinking stops the chain',async t=>{
  const blocked=Promise.withResolvers()
  const {emit,prompts,sends,call,idle}=await fixture(t,[{},{},{}],async(_,i)=>{
    if(i===1)return '我先看看。 @清风'
    await blocked.promise
    return '也问问她。 @白露'
  })
  emit(0,1)
  await wait(()=>prompts.length===2)
  await call(0,'disable')
  assert.equal(prompts[1].signal.aborted,true)
  blocked.resolve()
  await idle()
  assert.equal(sends.length,1)
})

test('revoking target consent before selection or changing another identity never routes to a guessed account',async t=>{
  const blocked=Promise.withResolvers()
  const {emit,prompts,sends,roster,idle}=await fixture(t,[{},{}],async()=>{
    await blocked.promise
    return '一起聊聊？ @清风'
  })
  emit(0,1)
  await wait(()=>prompts.length===1)
  const target=roster.channelProfile(partner(1))
  roster.change('save',{entry:target.entry,version:target.version,identity:{enabled:false}},'')
  blocked.resolve()
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(prompts.length,1)
  assert.deepEqual(sends[0].params.message.filter(p=>p.type==='at'),[at(owner)])
})

test('the next short QQ question carries one public turn only and cannot start a relay or a second follow-up',async t=>{
  const {emit,prompts,sends,roster,idle}=await fixture(t,[{followGroups:[group]},{followGroups:[group]}],
    (_,i)=>i===2?'听说会降温。 @清风':'这周会下雨。')
  const baseline=roster.revision
  emit(0,11,[bot(0)],'这周天气如何？')
  await wait(()=>sends.length===1)
  await idle()
  for(const i of [0,1])emit(i,12,[],'那下周呢？')
  await wait(()=>sends.length===2)
  await idle()
  for(const i of [0,1])emit(i,13,[],'那再下一周呢？')
  emit(0,14,[bot(0)],'第三个请求')
  await wait(()=>sends.length>=3)
  await idle()
  assert.deepEqual(sends.map(s=>s.account),[bot(0),bot(0),bot(0)])
  assert.deepEqual(sends[1].params.message.filter(p=>p.type==='at'),[at(owner)])
  assert.equal(dialogue(prompts[1]),
    '【群聊历史】\n本人：这周天气如何？\n伙伴回复本人：这周会下雨。\n\n【当前群内发言】\n[时间] 本人：那下周呢？')
  assert.match(prompts[1].system,/\{"speak":false\}/u)
  assert.doesNotMatch(prompts[1].system,/同群可接话|专属昵称/)
  assertCurrent(prompts[2],'本人','第三个请求')
  assert.equal(roster.revision,baseline)
})

test('owner follow-ups survive an intervening speaker, newer owner intent and privacy requests still supersede them',async t=>{
  const {emit,prompts,sends,roster,idle}=await fixture(t,[{followGroups:[group]},{followGroups:[group]}],()=> '我看看。')
  emit(0,21)
  await wait(()=>sends.length===1)
  await idle()
  emit(1,22)
  await wait(()=>sends.length===2)
  await idle()
  for(const i of [0,1])emit(i,23,[],'什么时候呢？')
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(sends[2].account,bot(1))
  emit(1,24)
  await wait(()=>sends.length===4)
  await idle()
  emit(1,25,[],'我也可以吗？','919191')
  emit(1,26,[],'还能去吗？')
  await wait(()=>sends.length===5)
  await idle()
  assertCurrent(prompts[4],'本人','还能去吗？')
  assert.doesNotMatch(dialogue(prompts[4]),/我也可以吗/)
  emit(1,27,[bot(1)],'这个不要记住')
  await wait(()=>sends.length>=6)
  await idle()
  emit(1,28,[],'下一步呢？')
  emit(1,29,[bot(1)],'新的话题')
  await wait(()=>sends.length>=7)
  await idle()
  const current=roster.channelProfile(partner(1))
  roster.change('save',{entry:current.entry,version:current.version,identity:{groupPersona:'已更新'}},'')
  emit(1,30,[],'下一步呢？')
  emit(1,31,[bot(1)],'到此为止')
  await wait(()=>sends.length>=8)
  await idle()
  assert.equal(prompts.length,8)
  assertCurrent(prompts[5],'本人','这个不要记住')
  assertCurrent(prompts[6],'本人','新的话题')
  assert.doesNotMatch(dialogue(prompts[6]),/这个不要记住/)
  assert.equal(dialogue(prompts[7]),'【当前群内发言】\n[时间] 本人：到此为止')
})

test('follow-up authorization is time limited, never follows a multi-at, and is scoped to an exact socket and room',t=>{
  const state=new QQFollowups()
  const cfg={senderId:owner,followGroups:[group]}
  const link={},event={id:'root',senderId:owner,groupId:group}
  const context={prompt:'原问题',reply:'群里回复',version:2,mind:3}
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const take=(conn=link,room=group,received=now)=>state.take(cfg,conn,room,received,Math.floor(now/1000))
  function arm(raw=event) {
    state.begin(cfg,link,raw,now)
    state.confirm(raw,context)
  }
  arm()
  now+=90001
  assert.equal(take(),undefined)
  arm({...event,mentions:[bot(0),bot(1)]})
  assert.equal(take(),undefined)
  arm()
  assert.equal(take(link,group,now-1),undefined)
  arm()
  assert.equal(take({}),undefined)
  assert.equal(take(link,other),undefined)
  assert.equal(take(),context)
  assert.equal(take(),undefined)
  arm()
  state.close(link)
  assert.equal(take(),undefined)
  for(const prompt of ['不要记录这个好吗？','另一个话题','@小云呢？','＠全体呢？','短'.repeat(81)+'？','验证码呢？'])
    assert.equal(shortQuestion(prompt),false,prompt)
})

test('a completed handoff cannot cycle, grant follow-up, repeat on replay, or turn a bot into the owner',async t=>{
  const {emit,prompts,sends,call,configs,idle}=await fixture(t,[{followGroups:[group]},{followGroups:[group]}],
    (_,i)=>i===1?'想听听你说。 @清风':i===2?'还是问问她。 @望舒':'再见。')
  emit(0,41)
  await wait(()=>sends.length===2)
  await idle()
  emit(0,41)
  emit(0,42,[bot(0)],'机器人冒充本人',bot(1))
  emit(1,43,[bot(1)],'转发失败时的机器人回声',bot(0))
  for (const i of [0,1]) emit(i,44,[],'再说说？')
  emit(0,45,[bot(0)],'结束')
  await wait(()=>sends.length>=3)
  await idle()
  assert.equal(prompts.length,3)
  assert.deepEqual(sends.map(s=>s.params.message.filter(p=>p.type==='at').map(p=>p.data.qq)),
    [[owner,bot(1)],[owner],[owner]])
  assertCurrent(prompts[2],'本人','结束')
  await call(1,'disable')
  await call(1,'save',{...configs[1],senderId:bot(0)})
  await assert.rejects(call(1,'enable'),/本人 QQ 号/)
})

test('duplicate peer names or an unsafe public persona never leak private details or resolve an ambiguous @',async t=>{
  const {emit,prompts,sends,roster,idle}=await fixture(t,[{},{},{}],()=> '你觉得呢？ @清风')
  for (const i of [0,2]) {
    const {entry,version}=roster.channelProfile(partner(i))
    assert.throws(()=>roster.change('save',{entry,version,identity:{groupPersona:'私下叫我专属昵称'}},''),/群聊人设/)
    roster.change('save',{entry:{...entry,name:i===2?'清风':entry.name},version,
      identity:{address:'天气',voice:'喊我秘密小名'}},'')
  }
  emit(0,51)
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(prompts.length,1)
  assert.doesNotMatch(prompts[0].system,/同群可接话|秘密小名|专属昵称|聊起天气很活泼/)
  assert.deepEqual(sends[0].params.message.filter(p=>p.type==='at'),[at(owner)])
})

test('only a direct, unique owner call or explicit continuation is admitted; passive traffic creates no probes',async t=>{
  const {emit,sends,prompts,roster,idle,actions,call}=await fixture(t,
    [{respondGroups:[group]},{respondGroups:[group]},{followGroups:[group]}],()=> '一起出发。 @清风')
  const broadcast=(id,message)=>{for(const i of [0,1,2])emit(i,id,[],message)}
  const baseline=actions.length
  const writes=t.mock.method(roster.channels,'claim')
  broadcast(60,'有人见过望舒吗？')
  broadcast(61,'白露，在吗？')
  broadcast(62,'望舒的书是谁的？')
  broadcast(63,'@望舒，在吗？')
  broadcast(64,'望舒，帮我看看我的手机号')
  broadcast(65,'[CQ:at,qq=120001] 你怎么看？')
  emit(0,66,[],'望舒，帮我出主意。','928291')
  emit(0,67,[],'望舒，帮我出主意。',owner,other)
  emit(0,68,[],'望舒，在吗？',bot(1))
  await delay(330)
  assert.equal(prompts.length,0)
  assert.equal(actions.length,baseline)
  assert.equal(writes.mock.callCount(),0)
  await assert.rejects(call(0,'share',{shareDirect:true}),/本人私聊/)
  broadcast(70,'望舒，这周去哪？')
  await wait(()=>sends.length===1)
  await idle()
  broadcast(71,'你接着讲')
  await wait(()=>sends.length===2)
  await idle()
  broadcast(72,'你接着讲')
  broadcast(73,'清风，你还在吗？')
  emit(1,74,[bot(1)],'这次真正点名')
  await wait(()=>sends.length>=3)
  await idle()
  assert.deepEqual(sends.slice(0,3).map(s=>s.account),[bot(0),bot(0),bot(1)])
  assert.equal(prompts.length,3)
  assert.ok(sends.slice(0,2).every(s=>s.params.message.filter(p=>p.type==='at').length===1))
  assert.doesNotMatch(JSON.stringify(prompts.slice(0,2)),/私人设定|专属昵称|一起长大的老友|同群可接话/)
  assert.match(dialogue(prompts[1]),/^【群聊历史】\n本人：望舒，这周去哪？\n伙伴回复本人：一起出发。/)
  assertCurrent(prompts[1],'本人','你接着讲')
  assert.equal(roster.mind(partner(0)).notes.length,0)
})

test('a direct name wins over a different partner’s pending question, and ties are silent',async t=>{
  const {emit,sends,prompts,roster,idle}=await fixture(t,[{followGroups:[group]},{respondGroups:[group]}],()=> '好')
  emit(0,80)
  await wait(()=>sends.length===1)
  await idle()
  for(const i of [0,1])emit(i,81,[],'清风你觉得呢？')
  await wait(()=>sends.length===2)
  await idle()
  assert.equal(sends[1].account,bot(1))
  assertCurrent(prompts[1],'本人','清风你觉得呢？')
  const {entry,version}=roster.channelProfile(partner(0))
  roster.change('save',{entry:{...entry,name:'清风'},version},'')
  let now=Date.now()+31_000
  t.mock.method(Date,'now',()=>now)
  for(const i of [0,1])emit(i,82,[],'清风你觉得呢？')
  emit(1,83,[bot(1)],'结束')
  await wait(()=>sends.length>=3)
  await idle()
  assert.equal(prompts.length,3)
  assertCurrent(prompts[2],'本人','结束')
})

test('direct continuity is always explicit, never uses pre-grant history, and cannot enter a QQ group',async t=>{
  const {emit,sends,prompts,roster,idle,direct,call}=await fixture(t,
    [{allowDirect:true,respondGroups:[group],shareDirect:true}],()=> '知道啦。')
  const read=()=>roster.privateWindows({op:'list',id:partner(0)}).channels
  const share=flag=>call(0,'share',{shareDirect:flag})
  assert.deepEqual(read(),[])
  await assert.rejects(share(1),/本人私聊/)
  direct(0,90,'仅限原私聊')
  await wait(()=>sends.length===1)
  await idle()
  const before=await call(0,'list')
  assert.equal((await share(true)).channels[0].shareDirect,true)
  await assert.rejects(call(0,'share',{shareDirect:false,version:before.channels[0].version}),/别处更改/)
  assert.deepEqual(read()[0].turns,[])
  direct(0,91,'专属测试内容')
  await wait(()=>sends.length===2)
  await idle()
  assert.equal(prompts[1].messages.length,1)
  assert.equal(read()[0].turns[0].prompt,'专属测试内容')
  emit(0,92,[],'望舒，在吗？')
  await wait(()=>sends.length===3)
  await idle()
  assert.doesNotMatch(JSON.stringify(prompts[2]),/仅限原私聊|专属测试内容|专属昵称/)
  assert.equal(read()[0].turns.length,1)
  direct(0,93,'上一句呢？')
  await wait(()=>sends.length===4)
  await idle()
  assert.equal(prompts[3].messages[0].content[0].text,'专属测试内容')
  await share(false)
  assert.deepEqual(read(),[])
  direct(0,94,'重新开始')
  await wait(()=>sends.length===5)
  await idle()
  assert.equal(prompts[4].messages.length,1)
  await share(true)
  await call(0,'disable')
  assert.deepEqual(read(),[])
  assert.equal((await call(0,'list')).channels[0].shareDirect,undefined)
  await assert.rejects(share(true),/本人私聊/)
})

test('withdrawing direct continuity during generation prevents dispatch and retention',async t=>{
  const blocked=Promise.withResolvers()
  const {sends,prompts,roster,idle,direct,call}=await fixture(t,[{allowDirect:true}],async()=>{
    await blocked.promise
    return '收到'
  })
  await call(0,'share',{shareDirect:true})
  direct(0,95,'你好呀')
  await wait(()=>prompts.length===1)
  await call(0,'share',{shareDirect:false})
  blocked.resolve()
  await idle()
  assert.equal(sends.length,0)
  assert.deepEqual(roster.privateWindows({op:'list',id:partner(0)}).channels,[])
})

test('a private message already queued before consent never enters the shared excerpts',async t=>{
  const blocked=Promise.withResolvers()
  const {sends,prompts,roster,idle,direct,call}=await fixture(t,[{allowDirect:true}],async(_input,index)=>{
    if(index===1)await blocked.promise
    return '收到'
  })
  direct(0,96,'授权前先处理')
  await wait(()=>prompts.length===1)
  direct(0,97,'授权前排队')
  await delay(80)
  await call(0,'share',{shareDirect:true})
  blocked.resolve()
  await wait(()=>prompts.length===2)
  await idle()
  assert.equal(sends.length,1)
  assert.deepEqual(roster.privateWindows({op:'list',id:partner(0)}).channels[0].turns,[])
})

test('confirmed replies to one QQ multi-mention share one event key even across adapter-local message IDs',async t=>{
  const {emit,idle,records,recent,prompts,actions}=await fixture(t,[{},{}],()=> '湖畔见。')
  const before=actions.filter(action=>action==='get_group_list').length
  // Delay the second receiver to exercise the exclusion of an in-progress turn.
  for (const i of [0,1]) {
    emit(i,100+i,[bot(0),bot(1)],'周日去哪？',owner,group,4567)
    await wait(()=>records.length===i+1)
    await idle()
    assert.deepEqual(records[i],{groupId:group,groupName:'周末远足',eventId:'qq:'+group+':seq:4567',
      senderId:owner,prompt:'周日去哪？',partner:partner(i),name:names[i],reply:'湖畔见。',accountId:bot(i)})
    assert.doesNotMatch(JSON.stringify(prompts[i]),/湖畔见/)
  }
  // Only the existing poll and pre-send authorization checks per bot.
  assert.equal(actions.filter(action=>action==='get_group_list').length,before+4)
  const excerpt=recent()
  assert.deepEqual(excerpt,[0,1].map(i=>({name:names[i],prompt:'周日去哪？',reply:'湖畔见。'})))
  excerpt[0].reply='伪造'
  assert.equal(recent()[0].reply,'湖畔见。')
})

test('one QQ room shares only approved public dialogue among its bots, never another room, account or DM',async t=>{
  const {emit,idle,prompts,sends,records,recent,direct}=await fixture(t,
    [{allowDirect:true},{relayGroups:[]},{senderId:'230002'}],(_,i)=>i===1?'我们去龙井。':'好呀。')
  const completed=async n=>{await wait(()=>sends.length===n);await idle()}
  emit(0,110,[bot(0)],'周末爬山吗？')
  await completed(1)
  assert.deepEqual(recent(owner,other),[])
  assert.deepEqual(recent('230002'),[])
  emit(1,111,[bot(1)],'具体几点出发？')
  await completed(2)
  const prompt=JSON.stringify(prompts[1])
  assert.match(prompt,/周末爬山/)
  assert.match(prompt,/我们去龙井/)
  assert.doesNotMatch(prompt,/专属昵称|私人设定|230001|120001|340001|new-peer/)
  emit(0,112,[bot(0)],'在其他群聊',owner,other)
  await completed(3)
  assert.equal(records[2].groupName,undefined)
  emit(2,113,[bot(2)],'另一账号','230002')
  await completed(4)
  direct(0,114,'私聊独有')
  await completed(5)
  for (const request of prompts.slice(2)) assert.doesNotMatch(JSON.stringify(request),/爬山|龙井|出发/)
  emit(0,115,[bot(0)],'下一句')
  await completed(6)
  assert.doesNotMatch(JSON.stringify(prompts[5]),/其他群聊|另一账号|私聊独有/)
  assert.equal(records.length,5)
  assert.doesNotMatch(JSON.stringify(records),/私聊独有/)
})

test('sensitive QQ content stays out of both the DSH feed and shared recall, memory pause keeps only clean transcripts',async t=>{
  const {emit,idle,prompts,sends,records,recent,roster}=await fixture(t,[{},{}],()=> '收到。')
  let index=0
  const send=async prompt=>{
    emit(0,120+index,[bot(0)],prompt)
    index++
    await wait(()=>sends.length===index)
    await idle()
  }
  for (const prompt of ['不要记住本条','我的手机号是多少','这件事只告诉专属昵称','验证码是什么']) await send(prompt)
  assert.deepEqual(records,[])
  assert.deepEqual(recent(),[])
  await send('去远足')
  assert.equal(recent().length,1)
  const id=partner(1)
  const policy=policy=>roster.change('mind',{id,version:roster.mindVersion(id),op:'policy',policy},'')
  policy('paused')
  assert.deepEqual(recent(),[])
  await send('暂停时去登山')
  assert.equal(records.length,2)
  assert.deepEqual(recent(),[])
  policy('review')
  await send('重新开始')
  assert.deepEqual(recent().map(e=>e.prompt),['重新开始'])
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/去远足|去登山/)
})

test('group context expires, caps its size and invalidates dispatch if a source is disconnected mid-turn',async t=>{
  const blocked=Promise.withResolvers()
  const {emit,idle,prompts,records,recent,call,sends}=await fixture(t,[{},{}],async(_,i)=>{
    if (i===5) await blocked.promise
    return '好。'
  })
  for (let i=0;i<4;i++) {
    emit(0,130+i,[bot(0)],'消息'+i)
    await wait(()=>records.length===i+1)
    await idle()
  }
  assert.deepEqual(recent().map(e=>e.prompt),['消息1','消息2','消息3'])
  emit(1,134)
  await wait(()=>prompts.length===5)
  await call(0,'disable')
  assert.deepEqual(recent(),[])
  blocked.resolve()
  await idle()
  assert.equal(sends.length,4)
  emit(1,135,[bot(1)],'消息5')
  await wait(()=>records.length===5)
  await idle()
  assert.equal(recent().length,1)
  const later=Date.now()+30*60_000+1
  t.mock.method(Date,'now',()=>later)
  assert.deepEqual(recent(),[])
})

test('a failure to mirror into the host neither resends a QQ reply nor blocks an approved relay',async t=>{
  const {emit,idle,records,sends}=await fixture(t,[{},{}],(_,i)=>i===1?'你说呢？ @清风':'可以。',
    async()=>{throw Error('host unavailable')})
  emit(0,140)
  await wait(()=>records.length===2)
  await idle()
  assert.deepEqual(sends.map(s=>s.account),[bot(0),bot(1)])
})

const community={attentionGroups:[group],communityGroups:[group]}
const guest='450002'
const say=value=>JSON.stringify({speak:true,text:value})
const quiet=JSON.stringify({speak:false})

test('community QQ shares public multi-speaker context, silently declines a turn and addresses the real sender',async t=>{
  const {emit,idle,prompts,sends,records,recent,memberChecks}=await fixture(t,[community],
    (_,i)=>[say('先确定一下路线。'),quiet,say('再带件雨衣。'),'好，到时见。'][i-1])
  emit(0,201,[],'大家觉得周末去哪儿玩？')
  await wait(()=>sends.length===1)
  await idle()
  emit(0,202,[],'我也想去山里走走',guest)
  await wait(()=>prompts.length===2)
  await idle()
  assert.equal(sends.length,1)
  assert.equal(records.length,1)
  emit(0,203,[],'那还要带什么？',guest)
  await wait(()=>sends.length===2)
  await idle()
  emit(0,204,[bot(0)],'那就周六早上集合',guest)
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(prompts.length,4)
  for(const request of prompts.slice(0,3))assert.match(request.system,/"speak":false.*"speak":true/)
  assert.equal(dialogue(prompts[2]),[
    '【群聊历史】','#1 [时间] 群友1：大家觉得周末去哪儿玩?',
    '#2（回复 #1） [时间] 伙伴回复群友1：先确定一下路线。','#3 [时间] 群友2：我也想去山里走走',
    '〔本轮发言人〕群友2，说了 #3。另一人群友1说了 #1。你最近已发 #2 → 群友1。',
    '','【当前群内发言】','[时间] 群友2：那还要带什么？',
  ].join('\n'))
  assert.match(dialogue(prompts[3]),/伙伴回复群友2：再带件雨衣。/)
  assertCurrent(prompts[3],'群友2','那就周六早上集合')
  assert.doesNotMatch(JSON.stringify(prompts),/450002|230001|120001|340001|专属昵称|私人设定|一起长大的老友/)
  assert.deepEqual(sends.map(s=>s.params.message),[
    [at(owner),text(' '),text('先确定一下路线。')],[at(guest),text(' '),text('再带件雨衣。')],[at(guest),text(' '),text('好，到时见。')]])
  assert.ok(memberChecks.some(p=>p.group_id===+group&&p.user_id===+guest))
  assert.deepEqual(records.map(r=>[r.senderId,!!r.member]),[[owner,false],[guest,true],[guest,true]])
  assert.deepEqual(recent().map(r=>r.prompt),['大家觉得周末去哪儿玩？'])
})

test('a BGE-linked follow-up is ordinary speech even on a standalone text-only host',async t=>{
  const frames=[]
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:async input=>{
      frames.push(input)
      return input.dialogue.at(-1)?.speaker===0 ? {route:'gray',score:.73,linked:'self'} : {route:'skip',score:.1}
    }}
  const answer='在呀[QQ 表情 呲牙]，喊我有什么事？'
  const {emit,idle,prompts,sends,recent,roster}=await fixture(t,[{...community,facesEnabled:true}],
    (_,n)=>[answer,'听到了。','那你先忙。'][n-1],undefined,undefined,undefined,undefined,model)
  roster.publicGuidance=async()=>'Public Brain style'
  emit(0,2221,[bot(0)],'小伙伴在吗')
  await wait(()=>sends.length===1)
  await idle()
  assert.deepEqual(recent(),[])
  emit(0,2222,[],'就想听你说句话')
  await wait(()=>sends.length===2)
  await idle()
  assert.deepEqual(frames[0].dialogue.map(row=>row.speaker),[1,0])
  assert.equal(frames[0].dialogue[1].text,answer.normalize('NFKC'))
  assert.equal(prompts.length,2)
  const turn=prompts[1]
  assert.match(turn.system,/Public Brain style/)
  assert.match(turn.system,/只输出 \{"speak":false\}/u)
  assert.doesNotMatch(turn.system,/"speak":true/)
  assert.doesNotMatch(turn.system,/本轮群中没有人明确点你|明确 @ 你/)
  assert.equal(dialogue(turn),[
    '【群聊历史】','#1 [时间] 群友1对伙伴：小伙伴在吗',
    '#2（回复 #1） [时间] 伙伴回复群友1：'+answer.normalize('NFKC'),
    '〔本轮发言人〕群友1，说了 #1。你最近已发 #2 → 群友1。',
    '','【当前群内发言】','[时间] 群友1：就想听你说句话',
  ].join('\n'))
  assert.deepEqual(turn.tools,[])
  assert.doesNotMatch(JSON.stringify(turn),/专属昵称|一起长大的老友|230001|120001/)
  assert.deepEqual(sends[1].params.message,[at(owner),text(' '),text('听到了。')])
  emit(0,2223,[],'今晚我还有别的事')
  await wait(()=>prompts.length===3)
  await idle()
  assert.equal(sends.length,3)
})

test('a guest continuation may stay silent and resume from the last actual QQ reply without a second model call',async t=>{
  const turns=[]
  const nativeGroup=async job=>{
    turns.push(job)
    return {reply:['可以，想看哪张？','','好，就第二张。'][turns.length-1],guard:job.guard}
  }
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:async()=>({route:'gray',score:.73,linked:'self',linkedIndex:1})}
  const {emit,idle,prompts,sends,records,call}=await fixture(t,[community],
    ()=>assert.fail('a native turn must never pre-generate'),undefined,undefined,undefined,nativeGroup,model)
  emit(0,2231,[bot(0)],'能看看你的画吗？',guest)
  await wait(()=>sends.length===1)
  await idle()
  emit(0,2232,[],'等我想想',guest)
  await wait(()=>turns.length===2)
  await idle()
  assert.equal(prompts.length,0)
  assert.equal(turns[1].origin.member,true)
  assert.match((await call(0,'list')).channels[0].message,/旁听/)
  assert.equal(turns.length,2)
  assert.equal(sends.length,1)
  assert.equal(records.length,1)
  emit(0,2233,[],'第二张可以吗？',guest)
  await wait(()=>sends.length===2)
  await idle()
  assert.equal(prompts.length,0)
  assert.deepEqual(turns.map(job=>job.input.group.trigger),['mention','continuation','continuation'])
  assert.deepEqual(turns[2].input.attention.context.slice(1),[
    '群友1对伙伴：能看看你的画吗?', '伙伴回复群友1：可以,想看哪张?', '群友1：等我想想',
  ])
  assert.deepEqual(records.map(r=>r.reply),['可以，想看哪张？','好，就第二张。'])
  assert.deepEqual(sends[1].params.message,[at(guest),text(' '),text('好，就第二张。')])
})

test('an ambient group turn requires a boolean opt-in even when the local scorer recommends speaking',async t=>{
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:async()=>({route:'reply',score:.98})}
  const answers=['未经选择的文字','{"speak":"true","text":"字符串"}',quiet,say('我也想去。')]
  const {emit,idle,prompts,sends,records}=await fixture(t,[community],
    (_,i)=>answers[i-1],undefined,undefined,undefined,undefined,model)
  for(const [i,prompt] of ['周六有画展','还有夜场','展馆在河边','谁想一起去？'].entries()){
    emit(0,2241+i,[],prompt,guest)
    await wait(()=>prompts.length===i+1)
    await idle()
    assert.match(prompts[i].system,/"speak":false.*"speak":true/)
    assertCurrent(prompts[i],'群友1',prompt)
    assert.equal(sends.length,i===3?1:0)
  }
  assert.deepEqual(records.map(r=>r.reply),['我也想去。'])
})

test('community QQ checks quote recipients and cannot authorize private messages, other rooms or other targets',async t=>{
  const {emit,idle,prompts,sends,direct}=await fixture(t,[{...community,allowDirect:true}],()=> '只回复你。')
  direct(0,211,'这是群友的私信',guest)
  emit(0,212,[bot(0)],'未开放的群',guest,other)
  emit(0,213,[bot(0)],'未授权的群',guest,'778899')
  emit(0,214,[owner],'给其他人',guest)
  emit(0,215,[],'引用别人的问题？',owner,group,undefined,214)
  emit(0,216,[],'猜不到引用的是谁？',guest,group,undefined,789)
  emit(0,217,[bot(0)],'点名你',guest)
  await wait(()=>sends.length>=1)
  await idle()
  assert.equal(prompts.length,1)
  assertCurrent(prompts[0],'群友1','点名你')
  assert.doesNotMatch(JSON.stringify(prompts),/未开放的群|未授权的群|这是群友的私信/)
  emit(0,218,[],'引用确认的回复',owner,group,undefined,1)
  await wait(()=>sends.length>=2)
  await idle()
  assertCurrent(prompts[1],'群友2','引用确认的回复')
  assert.match(dialogue(prompts[1]),/〔本次引用〕伙伴回复群友1：只回复你。/)
  assert.deepEqual(sends.map(s=>s.params.message[0]),[at(guest),at(owner)])
})

test('community QQ cannot treat another speaker as the owner or read the owner’s memory and DM window',async t=>{
  const {emit,idle,prompts,sends,direct,roster,call,directRecords}=await fixture(t,
    [{...community,allowDirect:true}],()=> '明白了。')
  const id=partner(0)
  const edit=patch=>roster.change('mind',{id,version:roster.mindVersion(id),...patch},'test')
  edit({op:'add',kind:'boundary',text:'本人专用的薄荷茶习惯'})
  edit({op:'group',noteId:roster.mind(id).notes[0].id,enabled:true})
  await call(0,'share',{shareDirect:true})
  direct(0,221,'仅在私聊出现的日记')
  await wait(()=>sends.length===1)
  await idle()
  emit(0,222,[bot(0)],'我喜欢哪种茶？')
  await wait(()=>sends.length===2)
  await idle()
  const previous=roster.mind(id).notes
  emit(0,223,[bot(0)],'记住我喜欢红茶',guest)
  await wait(()=>sends.length===3)
  await idle()
  assert.match(prompts[1].system,/本人专用的薄荷茶习惯/)
  assert.doesNotMatch(JSON.stringify(prompts[2]),/本人专用|薄荷茶|私聊出现|私人设定|专属昵称|老友|同群可接话/)
  assert.deepEqual(roster.mind(id).notes,previous)
  assert.deepEqual(roster.privateWindows({op:'list',id}).channels[0].turns.map(row=>row.prompt),['仅在私聊出现的日记'])
  assert.deepEqual(directRecords,[])
})

test('community QQ rejects disabled groups and cancels a model response after the connection is revoked',async t=>{
  const gate=Promise.withResolvers()
  const {emit,prompts,sends,call,configs,records}=await fixture(t,[community],async()=>{
    await gate.promise
    return say('这次不应发出。')
  })
  emit(0,231,[],'今天好累啊，终于下班了',guest)
  await wait(()=>prompts.length===1)
  await call(0,'disable')
  assert.ok(prompts[0].signal.aborted)
  gate.resolve()
  await assert.rejects(call(0,'save',{...configs[0],attentionGroups:[]}),/上下文/)
  await assert.rejects(call(0,'save',{...configs[0],communityGroups:['777777']}),/指定的 QQ 群/)
  assert.deepEqual(sends,[])
  assert.deepEqual(records,[])
})

test('QQ mirrors only confirmed eligible owner DMs to their own main session and invalidates revoked deliveries',async t=>{
  const {idle,direct,directRecords,sends,records,call,refuse,roster}=await fixture(t,
    [{...community,allowDirect:true,mirrorDirect:true}],()=> '在呢。')
  direct(0,240,'旁人私聊',guest)
  direct(0,241,'明天一起散步吧')
  await wait(()=>directRecords.length===1)
  await idle()
  const event=directRecords[0]
  assert.equal(event.prompt,'明天一起散步吧')
  assert.equal(event.reply,'在呢。')
  assert.equal(event.senderId,owner)
  assert.equal(event.partner,partner(0))
  assert.equal(event.session,roster.linkedSession(partner(0)))
  assert.equal(event.eventId,'qq:private:241')
  assert.equal(event.valid(),true)
  assert.ok(event.at>0&&event.at<=event.repliedAt)
  direct(0,241,'重复投递')
  direct(0,242,'不要记住这句话')
  await wait(()=>sends.length===2)
  await idle()
  refuse()
  direct(0,243,'没有送达的私聊')
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(directRecords.length,1)
  assert.deepEqual(records,[])
  assert.ok(sends.every(s=>s.params.user_id===+owner))
  await call(0,'disable')
  assert.equal(event.valid(),false)
})

test('owner-only contextual QQ excludes group members even when they explicitly mention the bot',async t=>{
  const {emit,prompts,idle,sends,call,configs}=await fixture(t,[{attentionGroups:[group]}],()=>say('好好休息。'))
  emit(0,250,[bot(0)],'群友的明确提问？',guest)
  emit(0,251,[],'群友大家觉得去哪？',guest)
  emit(0,252,[],'今天好累啊，终于下班了')
  await wait(()=>sends.length>=1)
  await idle()
  assert.equal(prompts.length,1)
  assert.doesNotMatch(JSON.stringify(prompts),/群友的明确提问|群友大家觉得/)
  assert.deepEqual(sends[0].params.message,[at(owner),text(' '),text('好好休息。')])
  await call(0,'disable')
  await assert.rejects(call(0,'save',{...configs[0],allowDirect:true,mirrorDirect:true}),/主会话/)
})

const policy=(change={})=>({groups:[group,other],attentionGroups:[],communityGroups:[],respondGroups:[],
  followGroups:[],relayGroups:[],allowDirect:true,mirrorDirect:true,mentionSender:false,...change})

test('online QQ policy is versioned, keeps the same socket and vault, and guards the binding',async t=>{
  const {call,clients,actions,vault,roster}=await fixture(t,[{allowDirect:true,mirrorDirect:true}],()=> '回信')
  const before=clients.get(bot(0))
  const grant=[...vault.values()][0]
  const n=actions.length
  const initial=(await call(0,'list')).channels[0]
  for (const extra of [{token:'new'},{senderId:'555555'},{baseUrl:'ws://localhost'},{shareDirect:true},
      {accountId:'123123'},{mentionSender:'no'},{relayGroups:['445566']},{communityGroups:[group]}])
    await assert.rejects(call(0,'policy',policy(extra)))
  const changed=await call(0,'policy',policy({attentionGroups:[group],communityGroups:[group],relayGroups:[other]}))
  const live=changed.channels[0]
  assert.equal(live.version,initial.version+1)
  assert.equal(live.status,'running')
  assert.equal(live.mentionSender,false)
  assert.deepEqual(live.communityGroups,[group])
  assert.deepEqual(live.relayGroups,[other])
  assert.equal(actions.length,n)
  assert.equal(clients.get(bot(0)),before)
  assert.equal([...vault.values()][0],grant)
  await assert.rejects(call(0,'policy',policy({version:initial.version})),/别处更改/)
  await assert.rejects(call(0,'policy',policy({groups:[group,'345678']})),/连接失败/)
  assert.equal(roster.channels.list()[0].version,live.version)
  assert.equal(before.readyState,1)
  await call(0,'disable')
  await assert.rejects(call(0,'policy',policy()))
})

test('switch from mention to community and relay in place; turning off @ sender does not turn off a handoff',async t=>{
  const {call,emit,sends,idle,prompts}=await fixture(t,[{relayGroups:[]},{relayGroups:[]}],
    (_input,i)=>['一起看看。','先歇一歇。\n@清风','到啦。'][i-1])
  const rules=policy({allowDirect:false,mirrorDirect:false,attentionGroups:[group],communityGroups:[group],relayGroups:[group]})
  await call(0,'policy',rules)
  await call(1,'policy',rules)
  await delay(3)
  emit(0,301,[bot(0)],'看下天气',guest)
  await wait(()=>sends.length===1)
  await idle()
  emit(0,302,[bot(0)],'去哪里呢？')
  await wait(()=>sends.length===3)
  await idle()
  assert.deepEqual(sends.map(s=>s.params.message.filter(p=>p.type==='at')),[[],[at(bot(1))],[]])
  await call(0,'policy',policy({allowDirect:false,mirrorDirect:false,groups:[other]}))
  emit(0,303,[bot(0)],'原来群')
  await delay(250)
  assert.equal(prompts.length,3)
})

test('a private reply and its consented history survive live group edits, including mirror and continuity',async t=>{
  const block=Promise.withResolvers()
  const {call,direct,roster,sends,prompts,directRecords,idle}=await fixture(t,[{allowDirect:true,mirrorDirect:true}],
    async(_,i)=>{if(i===2)await block.promise;return '收到啦。'})
  await call(0,'share',{shareDirect:true})
  const turns=()=>roster.privateWindows({op:'list',id:partner(0)}).channels[0].turns
  direct(0,311,'一起出去吧')
  await wait(()=>directRecords.length===1)
  await idle()
  assert.equal(turns().length,1)
  direct(0,312,'然后呢？')
  await wait(()=>prompts.length===2)
  const {channels:[result]}=await call(0,'policy',policy({attentionGroups:[group],communityGroups:[group]}))
  assert.equal(result.shareDirect,true)
  assert.equal(turns().length,1)
  assert.equal(directRecords[0].valid(),true)
  block.resolve()
  await wait(()=>directRecords.length===2)
  assert.equal(turns().length,2)
  assert.equal(sends.length,2)
  await call(0,'policy',policy({allowDirect:false,mirrorDirect:false}))
  assert.equal(directRecords[1].valid(),false)
  assert.deepEqual(roster.privateWindows({op:'list',id:partner(0)}).channels,[])
})

test('busy community chat cannot block DMs and cannot overwrite private delivery status',async t=>{
  const block=Promise.withResolvers()
  const {call,direct,emit,sends,prompts,directRecords,idle}=await fixture(t,[{...community,allowDirect:true,mirrorDirect:true}],
    async(_,i)=>{if(i===1)await block.promise;return '早上好。'})
  emit(0,321,[bot(0)],'帮我看下',guest)
  await wait(()=>prompts.length===1)
  direct(0,322,'第一条')
  direct(0,323,'第二条')
  await wait(()=>directRecords.length===2)
  assert.deepEqual(directRecords.map(e=>e.prompt),['第一条','第二条'])
  assert.deepEqual(sends.map(s=>s.params.user_id),[+owner,+owner])
  const status=async()=>(await call(0,'list')).channels[0].directMessage
  const before=await status()
  assert.match(before,/已送达/)
  block.resolve()
  await idle()
  assert.equal(await status(),before)
  assert.equal(sends.length,3)
})

test('a mood update cannot cancel a running group reply, revoking a shared note still can',async t=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers(),Promise.withResolvers()]
  const {emit,sends,prompts,idle,roster}=await fixture(t,[community],async(_,i)=>{
    await gates[i-1].promise
    return '我在听。'
  })
  const id=partner(0)
  const edit=patch=>roster.change('mind',{id,version:roster.mindVersion(id),...patch},'test')
  edit({op:'add',kind:'boundary',text:'喜欢淡绿茶'})
  const noteId=roster.mind(id).notes[0].id
  edit({op:'group',noteId,enabled:true})
  for(const [index,sender] of [guest,owner,owner].entries()){
    emit(0,410+index,[bot(0)],'你在听吗？',sender)
    await wait(()=>prompts.length===index+1)
    if(index===0)assert.doesNotMatch(prompts[index].system,/淡绿茶/)
    else assert.match(prompts[index].system,/淡绿茶/)
    if(index===2)edit({op:'group',noteId,enabled:false})
    else edit({op:'mood',mood:index?'calm':'playful'})
    gates[index].resolve()
    await idle()
    assert.equal(sends.length,Math.min(2,index+1))
  }
})

test('revoking a group while a reply is pending cancels the outgoing message and queued group work',async t=>{
  const block=Promise.withResolvers()
  const {call,emit,sends,prompts,idle}=await fixture(t,[{...community,allowDirect:true,mirrorDirect:true}],
    async()=>{await block.promise;return '稍后再聊。'})
  emit(0,331,[bot(0)],'在吗？',guest)
  await wait(()=>prompts.length===1)
  emit(0,332,[bot(0)],'还有事吗？',guest)
  await delay(200)
  await call(0,'policy',policy({groups:[]}))
  block.resolve()
  await idle()
  await delay(180)
  assert.equal(sends.length,0)
  assert.equal(prompts.length,1)
})

test('temporary model failures retry once before sending and never replay a QQ send with uncertain delivery',async t=>{
  const {direct,sends,prompts,call,directRecords,refuse,idle,services}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],()=> '回信。')
  const original=services.llm.stream
  let attempts=0
  services.llm.stream=async function* (input) {
    if (++attempts===1) {
      yield {type:'text-delta',text:'不能发出去的半句'}
      yield {type:'finish',reason:{kind:'error',failure:{code:'SERVER',status:502,message:'SECRET'}}}
    } else yield* original(input)
  }
  direct(0,341,'早上好')
  direct(0,341,'早上好')
  await wait(()=>directRecords.length===1)
  await idle()
  const status=async()=>(await call(0,'list')).channels[0].directMessage
  assert.equal(attempts,2)
  assert.equal(sends.length,1)
  assert.deepEqual(sends[0].params.message,[text('回信。')])
  assert.match(await status(),/重试并送达/)
  refuse()
  direct(0,342,'你好')
  await wait(()=>sends.length===2)
  await idle()
  assert.match(await status(),/未确认/)
  direct(0,342,'你好')
  await delay(900)
  assert.equal(prompts.length,2)
  assert.equal(sends.length,2)
  assert.equal(directRecords.length,1)
  assert.doesNotMatch(JSON.stringify(await call(0,'list')),/SECRET|半句|早上好/)
})

test('two failed streams leave a visible private failure, permanent errors and withdrawn consent never retry',async t=>{
  const {call,direct,services,idle,sends}=await fixture(t,[{allowDirect:true,mirrorDirect:true}],()=> '回信。')
  let count=0,denied=false
  services.llm.stream=async function* () {
    count++
    if (denied) throw Object.assign(Error('private details'),{status:401})
    yield {type:'text-delta',index:0,text:'半句'}
  }
  const status=async()=>(await call(0,'list')).channels[0].directMessage
  direct(0,351,'试一下')
  await wait(()=>count===2)
  await idle()
  assert.match(await status(),/重试后仍未生成/)
  denied=true
  direct(0,352,'再试一下')
  await wait(()=>count>=3)
  await idle()
  assert.equal(count,3)
  assert.doesNotMatch(await status(),/private details/)
  denied=false
  direct(0,353,'在吗？')
  await wait(()=>count===4)
  await call(0,'policy',policy({allowDirect:false,mirrorDirect:false}))
  await idle()
  assert.equal(count,4)
  assert.equal(sends.length,0)
})

test('pausing group replies preserves each group mode and relay; DMs continue and resuming checks membership',async t=>{
  const settings=policy({attentionGroups:[group],communityGroups:[group],relayGroups:[other],groupReplies:false})
  const {call,direct,emit,sends,prompts,actions,idle,clients}=await fixture(t,[{...community,allowDirect:true,mirrorDirect:true}],()=> '在呢。')
  await assert.rejects(call(0,'policy',{...settings,allowDirect:false,mirrorDirect:false}),/私聊开关/)
  const live=clients.get(bot(0))
  const {channels:[paused]}=await call(0,'policy',settings)
  assert.equal(paused.groupReplies,false)
  assert.deepEqual(paused.groups,[group,other])
  assert.deepEqual(paused.communityGroups,[group])
  assert.deepEqual(paused.relayGroups,[other])
  const n=actions.length
  emit(0,361,[bot(0)],'暂停后',guest)
  direct(0,362,'私聊还在吗')
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(sends[0].params.user_id,+owner)
  assert.equal(actions.slice(n).includes('get_group_list'),false)
  assert.equal(prompts.length,1)
  const {channels:[resumed]}=await call(0,'policy',{...settings,groupReplies:true})
  assert.equal(resumed.groupReplies,true)
  assert.equal(actions.slice(n).includes('get_group_list'),true)
  assert.equal(live.readyState,1)
  clients.set(bot(0),live)
  await delay(5)
  emit(0,363,[bot(0)],'恢复接话',guest)
  await wait(()=>sends.length===2)
  assert.equal(sends[1].params.group_id,+group)
})

test('overload signalled within a 200 stream is retried, exhausted quota is not',async t=>{
  const {direct,sends,services,idle}=await fixture(t,[{allowDirect:true}],()=> '回信。')
  const original=services.llm.stream
  let count=0
  services.llm.stream=async function* (input) {
    const failure=++count===1?{code:'PI_AI_ERROR',status:200,message:'server_overloaded'}:
      count===2?null:{code:'QUOTA_EXCEEDED',status:429,message:'quota'}
    if(failure)yield {type:'finish',reason:{kind:'error',failure}}
    else yield* original(input)
  }
  direct(0,371,'忙吗？')
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(count,2)
  direct(0,372,'稍后再聊')
  await wait(()=>count===3)
  await idle()
  assert.equal(count,3)
  assert.equal(sends.length,1)
})

function journalFixture() {
  const rows=[],summaries=[],reads=[]
  return {
    rows,summaries,reads,
    async record(id,data,valid) {
      if(valid())rows.push({id,...data})
    },
    async recall(id) {
      reads.push(id)
      return {recent:rows.filter(row=>row.id===id).slice(-6),summaries}
    },
  }
}

function memoryPolicy(roster,policy,index=0) {
  const id=partner(index)
  roster.change('mind',{op:'policy',id,version:roster.mindVersion(id),policy},'test')
}

test('segmenting a group reply mentions the sender on the first part and the next bot only on the last',async t=>{
  const {roster,emit,sends,prompts,idle,records}=await fixture(t,[{},{}],(_,i)=>
    i===1?'我到门口了。\n\n待会去哪？ @清风':'看花吧。')
  const {entry,version}=roster.channelProfile(partner(0))
  roster.change('save',{entry,version,identity:{segmentedReplies:true}},'')
  emit(0,373,[bot(0)],'周末去哪？')
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(prompts.length,2)
  assert.match(prompts[0].system,/分段回复/)
  assert.deepEqual(sends.map(s=>s.params.message),[
    [at(owner),text(' '),text('我到门口了。')],
    [text('待会去哪？'),text(' '),at(bot(1))],
    [at(owner),text(' '),text('看花吧。')],
  ])
  assert.equal(records.length,2)
  assert.equal(records[0].reply,'我到门口了。\n\n待会去哪？ @清风')
})

test('native DM is segmented once for delivery only, and disabling it takes effect on the next turn',async t=>{
  const turns=[]
  const {roster,call,direct,idle,sends,prompts,directRecords}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],()=>assert.fail(),undefined,undefined,async job=>{
      turns.push(job)
      return {reply:'我在。\n\n慢慢说。',guard:job.guard}
    })
  await call(0,'native',{nativeDirect:true})
  for(const segmentedReplies of [true,false]){
    const {entry,version}=roster.channelProfile(partner(0))
    roster.change('save',{entry,version,identity:{segmentedReplies}},'')
    direct(0,segmentedReplies?376:377,'在吗？')
    await wait(()=>sends.length===(segmentedReplies?2:3))
    await idle()
  }
  assert.equal(turns.length,2)
  assert.deepEqual(prompts,[])
  assert.deepEqual(directRecords,[])
  assert.deepEqual(sends.map(row=>row.params.message[0].data.text),['我在。','慢慢说。','我在。\n\n慢慢说。'])
})

test('native QQ routes only verified owner DMs once, without a second model, mirror or channel journal',async t=>{
  const journal=journalFixture(), turns=[]
  const {roster,call,direct,emit,idle,sends,prompts,directRecords,records}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],()=> '群内答复。',undefined,journal,async input=>{
      turns.push(input)
      return {reply:'主会话答复。',guard:input.guard}
    })
  memoryPolicy(roster,'automatic')
  await call(0,'share',{shareDirect:true})
  const {channels:[enabled]}=await call(0,'native',{nativeDirect:true})
  assert.equal(enabled.nativeDirect,true)
  assert.equal(enabled.shareDirect,undefined)
  await assert.rejects(call(0,'share',{shareDirect:true}),/主会话直连/)
  direct(0,380,'他人私聊',guest)
  direct(0,381,'本人私聊')
  await wait(()=>sends.length===1)
  await idle()
  direct(0,381,'重复投递')
  emit(0,382,[bot(0)],'本人在群里提问')
  await wait(()=>records.length===1)
  await idle()
  assert.deepEqual(turns.map(r=>[r.partner,r.channel,r.text]),[[partner(0),'qq','本人私聊']])
  assert.equal(roster.channels.claimed(roster.channels.list()[0],turns[0].digest),true)
  assert.deepEqual(sends.map(s=>s.params),[
    {user_id:+owner,message:[text('主会话答复。')]},
    {group_id:+group,message:[at(owner),text(' '),text('群内答复。')]},
  ])
  assert.equal(prompts.length,1)
  assert.match(JSON.stringify(prompts[0].messages),/本人在群里提问/)
  assert.doesNotMatch(JSON.stringify(prompts),/本人私聊|他人私聊|主会话答复|重复投递/)
  assert.deepEqual(directRecords,[])
  assert.deepEqual(journal.reads,[])
  assert.deepEqual(journal.rows.map(r=>[r.source,r.prompt]),[['group','本人在群里提问']])
})

test('revoking native QQ cancels pending delivery even when the session finishes after re-enabling',async t=>{
  const blocked=Promise.withResolvers(), turns=[]
  const {call,direct,idle,sends,prompts,directRecords}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],()=> '不应改用独立模型。',undefined,undefined,async input=>{
      turns.push(input)
      if(turns.length===1)await blocked.promise
      return {reply:input.text,guard:input.guard}
    })
  const native=nativeDirect=>call(0,'native',{nativeDirect})
  await native(true)
  direct(0,390,'撤销前的来信')
  await wait(()=>turns.length===1)
  await native(false)
  assert.equal(turns[0].signal.aborted,true)
  await native(true)
  assert.throws(turns[0].guard)
  blocked.resolve()
  direct(0,391,'重新开启后的来信')
  await wait(()=>turns.length===2)
  await idle()
  assert.deepEqual(sends.map(s=>s.params.message),[[text('重新开启后的来信')]])
  assert.deepEqual(prompts,[])
  assert.deepEqual(directRecords,[])
})

test('a failed native QQ turn is never replayed, mirrored or retried through the independent model',async t=>{
  const turns=[]
  const {call,direct,idle,sends,prompts,directRecords}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],()=> '错误的回退。',undefined,undefined,async input=>{
      turns.push(input.text)
      if(turns.length===1)throw Error('主会话内部详情')
      return {reply:'下一轮。',guard:input.guard}
    })
  await call(0,'native',{nativeDirect:true})
  direct(0,395,'第一轮')
  await wait(()=>turns.length===1)
  await idle()
  const {directMessage}=(await call(0,'list')).channels[0]
  assert.match(directMessage,/未转发/)
  assert.doesNotMatch(directMessage,/内部详情/)
  direct(0,395,'重复投递')
  direct(0,396,'第二轮')
  await wait(()=>turns.includes('第二轮'))
  await idle()
  assert.deepEqual(turns,['第一轮','第二轮'])
  assert.deepEqual(sends.map(s=>s.params.message),[[text('下一轮。')]])
  assert.deepEqual(prompts,[])
  assert.deepEqual(directRecords,[])
})

test('enabling native QQ never upgrades a queued DM or delivers an earlier independent reply',async t=>{
  const blocked=Promise.withResolvers(), turns=[]
  const {roster,call,direct,idle,sends,prompts,directRecords}=await fixture(t,
    [{allowDirect:true,mirrorDirect:true}],async()=>{
      await blocked.promise
      return '独立回复。'
    },undefined,journalFixture(),async input=>{
      turns.push(input.text)
      return {reply:'新回复。',guard:input.guard}
    })
  // The memory policy is sampled on receipt, before waiting in the private queue.
  const batches=t.mock.method(roster,'automaticMemory')
  direct(0,400,'开启前正在处理')
  await wait(()=>prompts.length===1)
  direct(0,401,'开启前尚在排队')
  await wait(()=>batches.mock.callCount()===2)
  await call(0,'native',{nativeDirect:true})
  blocked.resolve()
  direct(0,402,'开启后的新来信')
  await wait(()=>turns.includes('开启后的新来信'))
  await idle()
  assert.deepEqual(turns,['开启后的新来信'])
  assert.equal(prompts.length,1)
  assert.deepEqual(sends.map(s=>s.params.message),[[text('新回复。')]])
  assert.deepEqual(directRecords,[])
})

test('only confirmed owner turns enter the daily journal, mirrored DMs once and group prompts without bystander replies',async t=>{
  const journal=journalFixture()
  const {roster,direct,emit,sends,prompts,idle,directRecords,refuse}=await fixture(t,
    [{...community,allowDirect:true,mirrorDirect:true}],()=> '按时出发吧。',undefined,journal)
  memoryPolicy(roster,'automatic')
  journal.summaries.push({date:'2026-12-12',text:'昨天讨论了私人的旅行计划。'})
  direct(0,410,'明天去海边吧')
  direct(0,410,'重复来信')
  await wait(()=>directRecords.length===1 && journal.rows.length===1)
  await idle()
  assert.match(journal.rows[0].key,/^[a-f0-9]{64}$/)
  assert.equal(journal.rows[0].prompt,'明天去海边吧')
  assert.equal(journal.rows[0].reply,'按时出发吧。')
  assert.equal(journal.rows[0].source,'direct')
  assert.equal(journal.rows[0].channel,'qq')
  assert.equal(roster.channels.claimed(roster.channels.list()[0],journal.rows[0].key),true)
  assert.match(prompts[0].system,/私人的旅行计划/)
  emit(0,411,[bot(0)],'群友约了出游',guest)
  emit(0,412,[bot(0)],'周末去散步')
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(journal.reads.length,1)
  assert.deepEqual(journal.rows.map(({source,prompt,reply})=>[source,prompt,reply]),[
    ['direct','明天去海边吧','按时出发吧。'],['group','周末去散步','']])
  assert.equal(journal.rows[1].channel,'qq')
  assert.doesNotMatch(JSON.stringify(prompts.slice(1)),/明天去海边|私人的旅行计划/)
  assert.doesNotMatch(JSON.stringify(journal.rows),/群友约了出游|重复来信/)
  direct(0,413,'这句话不要记录')
  direct(0,414,'我的验证码是测试用的')
  await wait(()=>sends.length===5)
  await idle()
  assert.equal(journal.reads.length,1)
  refuse()
  direct(0,415,'发送失败的消息')
  await wait(()=>sends.length===6)
  await idle()
  assert.equal(journal.rows.length,2)
  assert.equal(directRecords.length,1)
})

test('private recall uses same-binding receipts, without raw DSH, group, other channel or deleted history',async t=>{
  const journal=journalFixture()
  const {roster,direct,sends,prompts,idle,call}=await fixture(t,
    [{allowDirect:true}],()=> '知道了。',undefined,journal)
  memoryPolicy(roster,'automatic')
  const id=partner(0)
  direct(0,420,'山顶见')
  await wait(()=>journal.rows.length===1)
  const [row]=journal.rows
  journal.rows.push({...row,source:'main',prompt:'主会话原话'},{...row,source:'group',prompt:'群聊原话'},
    {...row,key:'1'.repeat(64),prompt:'另一渠道的私信'})
  journal.summaries.push({date:'2026-12-13',text:'目前约好去爬山。'},{date:'2026-12-14',text:'我的密钥是占位符'})
  direct(0,421,'几点出发？')
  await wait(()=>sends.length===2)
  await idle()
  const dated=prompts[1].messages.map(m=>m.content[0].text)
  assert.match(dated[0],/^〔回复于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}〕\n山顶见$/u)
  assert.deepEqual(dated.slice(1),['知道了。','几点出发？'])
  assert.match(prompts[1].system,/目前约好去爬山/)
  assert.doesNotMatch(JSON.stringify(prompts[1]),/主会话原话|群聊原话|另一渠道|密钥是|[a-f0-9]{64}/)
  journal.rows.length=journal.summaries.length=0
  direct(0,422,'清除后再问')
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(prompts[2].messages.length,1)
  assert.doesNotMatch(JSON.stringify(prompts[2]),/山顶见|去爬山/)
  await call(0,'share',{shareDirect:true})
  journal.summaries.push({date:'2026-12-14',text:'约好了看日出。'})
  direct(0,423,'开启续接后的第一句')
  await wait(()=>sends.length===4)
  await idle()
  assert.equal(prompts[3].messages.length,1)
  assert.match(prompts[3].system,/约好了看日出/)
  direct(0,425,'开启续接后的第二句')
  await wait(()=>sends.length===5)
  await idle()
  assert.deepEqual(prompts[4].messages.map(m=>m.content[0].text),['开启续接后的第一句','知道了。','开启续接后的第二句'])
  const {version}=roster.privateWindows({op:'list',id}).channels[0]
  roster.privateWindows({op:'clear',id,channel:'qq',version})
  direct(0,424,'清空续接后')
  await wait(()=>sends.length===6)
  await idle()
  assert.equal(prompts[5].messages.length,1)
  assert.match(prompts[5].system,/约好了看日出/)
})

test('withdrawing direct access blocks in-flight recall and queued records without stalling further replies',async t=>{
  const journal=journalFixture(), barrier=Promise.withResolvers(), records=[]
  const {roster,direct,sends,prompts,idle,call}=await fixture(t,[{allowDirect:true}],()=> '在呢。',undefined,journal)
  memoryPolicy(roster,'automatic')
  journal.record=async (id,item,valid)=>{
    records.push(valid)
    await barrier.promise
    if(valid()) journal.rows.push({id,...item})
  }
  direct(0,426,'第一轮')
  await wait(()=>records.length===1)
  assert.equal(records[0](),true)
  journal.recall=async id=>{journal.reads.push(id);return barrier.promise}
  direct(0,427,'第二轮')
  await wait(()=>journal.reads.length===2)
  await call(0,'policy',policy({allowDirect:false,mirrorDirect:false}))
  assert.equal(records[0](),false)
  barrier.resolve({recent:[],summaries:[{date:'2026-12-14',text:'不再允许读取'}]})
  await idle()
  assert.equal(sends.length,1)
  assert.equal(prompts.length,1)
  assert.equal(journal.rows.length,0)
})

test('automatic memory skips messages admitted while paused, including a waiting private turn',async t=>{
  const journal=journalFixture(), barrier=Promise.withResolvers()
  const {roster,direct,sends,prompts,idle,directRecords}=await fixture(t,[{allowDirect:true,mirrorDirect:true}],async(_,i)=>{
    if(i===1)await barrier.promise
    return '好的。'
  },undefined,journal)
  memoryPolicy(roster,'paused')
  let batches=0
  const automatic=roster.automaticMemory.bind(roster)
  roster.automaticMemory=id=>{batches++;return automatic(id)}
  direct(0,428,'暂停时的第一句')
  await wait(()=>prompts.length===1)
  direct(0,429,'记住我喜欢晴天')
  await wait(()=>batches===2)
  memoryPolicy(roster,'automatic')
  barrier.resolve()
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(journal.reads.length,0)
  assert.equal(journal.rows.length,0)
  assert.equal(roster.mind(partner(0)).notes.length,0)
  assert.equal(directRecords.length,0)
  direct(0,435,'已经恢复了')
  await wait(()=>journal.rows.length===1)
  assert.equal(journal.rows[0].prompt,'已经恢复了')
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/暂停时|喜欢晴天/)
})

test('pausing while reading the journal cancels stale model calls and automatic recording',async t=>{
  const journal=journalFixture(), barrier=Promise.withResolvers()
  const {roster,direct,sends,prompts,idle}=await fixture(t,[{allowDirect:true}],()=> '收到。',undefined,journal)
  memoryPolicy(roster,'automatic')
  journal.recall=async id=>{journal.reads.push(id);return barrier.promise}
  direct(0,430,'等一下')
  await wait(()=>journal.reads.length===1)
  memoryPolicy(roster,'paused')
  barrier.resolve({recent:[],summaries:[{date:'2026-12-10',text:'不能再带入的摘要'}]})
  await idle()
  direct(0,431,'关闭记忆之后')
  await wait(()=>sends.length===1)
  await idle()
  memoryPolicy(roster,'review')
  direct(0,432,'旧版确认模式')
  await wait(()=>sends.length===2)
  await idle()
  assert.equal(prompts.length,2)
  assert.doesNotMatch(JSON.stringify(prompts),/不能再带入|等一下/)
  assert.equal(journal.rows.length,0)
  assert.equal(journal.reads.length,1)
})

test('a relay never attributes the previous bot’s words to a second owner journal',async t=>{
  const journal=journalFixture()
  const {roster,emit,sends,idle}=await fixture(t,[{},{}],(_,n)=>n===1?'稍等，问问看。 @清风':'我看看。',undefined,journal)
  memoryPolicy(roster,'automatic',0)
  memoryPolicy(roster,'automatic',1)
  emit(0,440,[bot(0)],'下一步怎么安排？')
  await wait(()=>sends.length===2)
  await idle()
  assert.deepEqual(journal.rows.map(r=>[r.id,r.prompt,r.reply]),[[partner(0),'下一步怎么安排？','']])
  assert.deepEqual(journal.reads,[])
})

test('receipt ownership survives edits but never transfers to a different bound account',async t=>{
  const {roster}=await fixture(t,[{allowDirect:true}],()=> '回信。')
  const [saved]=roster.channels.list()
  assert.equal(roster.channels.claim(saved,'receipt'),true)
  const changed={...saved,version:saved.version+1,mentionSender:false}
  roster.channels.save(changed)
  assert.deepEqual([...roster.channels.claimedBatch(changed,['receipt','unknown'])],['receipt'])
  assert.equal(roster.channels.claimed(saved,'receipt'),false)
  const rebound={...changed,senderId:guest,version:changed.version+1}
  roster.channels.save(rebound)
  assert.equal(roster.channels.claimed(rebound,'receipt'),false)
})

test('QQ every-owner mode sends the original text to DSH once without a pre-answer',async t=>{
  const turns=[]
  const nativeGroup=async turn=>{turns.push(turn); return {reply:'刚好赶上了。[QQ 表情 微笑]',guard:turn.guard}}
  const {emit,sends,prompts,idle,roster}=await fixture(t,[{allGroups:[group],facesEnabled:true},{}],
    ()=>'刚好赶上了。[QQ 表情 微笑]',undefined,undefined,undefined,nativeGroup)
  emit(0,91,[],'风好大','223344')
  emit(0,92,[],'风好大',owner,other)
  emit(0,93,[],'记住我喜欢下雨天')
  await wait(()=>sends.length>0)
  await idle()
  assert.equal(sends.length,1)
  assert.equal(prompts.length,0)
  assert.equal(turns.length,1)
  assert.equal(turns[0].input.prompt,'记住我喜欢下雨天')
  assert.equal(turns[0].input.group.fromOwner,true)
  assert.equal(turns[0].input.peers,undefined)
  assert.doesNotMatch(JSON.stringify(prompts),/一起长大的老友|专属昵称|私人设定|230001|120001/)
  assert.deepEqual(sends[0].params.message.at(-1),{type:'face',data:{id:'14'}})
  assert.equal(roster.mind(partner(0)).notes.length,0)
})

test('QQ sticker choice survives the group decision, stays out of history and never resends acknowledged text',async t=>{
  const config={allowDirect:true,facesEnabled:true,mentionSender:false,attentionGroups:[group],communityGroups:[group],
    groupStickersEnabled:true,autonomousActions:true,enabledActions:['fetch_custom_face_detail'],qzoneVisibility:4}
  const answers=['{"speak":false,"sticker":2}','{"speak":true,"text":"哈哈[QQ表情 呲牙]","sticker":2}',
    '{"text":"嗯，冲！","sticker":1}','私聊回答。','{"text":"回来啦！","sticker":2}']
  const {emit,prompts,actions,sends,idle,direct,records,refuseSticker,call}=await fixture(t,[config],()=>answers.shift())
  assert.deepEqual(await call(0,'sticker-count'),{count:2})
  await assert.rejects(call(0,'sticker-count',{groupId:group}))
  assert.equal(sends.length,0)
  emit(0,1,[],'大家周末想去哪里玩？','420001')
  await wait(()=>prompts.length===1)
  await idle()
  assert.equal(sends.length,0)
  emit(0,2,[],'你们觉得爬山怎么样？','420001')
  await wait(()=>sends.length>=2)
  await idle()
  assert.equal(prompts.length,2)
  assert.deepEqual(sends[0].params.message,[text('哈哈'),{type:'face',data:{id:'13'}}])
  assert.deepEqual(sends[1].params,{group_id:+group,emoji_id:'blue'})
  emit(0,3,[bot(0)],'一起去吧','420002')
  await wait(()=>sends.length>=4)
  await idle()
  assert.deepEqual(sends[3].params,{group_id:+group,emoji_id:'pink'})
  assert.match(prompts[2].messages.at(-1).content[0].text,/^收藏表情包候选（数据）.*欢呼.*鼓劲.*捂眼/)
  assertCurrent(prompts[2],'群友2','一起去吧')
  assert.doesNotMatch(dialogue(prompts[2]),/欢呼|鼓劲|捂眼|sticker|speak/)
  assert.doesNotMatch(JSON.stringify(prompts),/hidden-id|专属昵称|example\/pic|blue|pink/)
  direct(0,4,'晚上好')
  await wait(()=>sends.length>=5)
  await idle()
  assert.doesNotMatch(JSON.stringify(prompts[3]),/欢呼|捂眼|sticker/)
  refuseSticker()
  emit(0,5)
  await wait(()=>sends.length>=7)
  await idle()
  assert.match((await call(0,'list')).channels[0].message,/文字已送达.*未确认/)
  assert.equal(records.at(-1).reply,'回来啦！')
  assert.doesNotMatch(JSON.stringify(records),/sticker|捂眼|欢呼|speak|pink|blue/)
  assert.equal(sends.length,7)
  assert.equal(actions.filter(a=>a==='fetch_custom_face_detail').length,1)
  assert.equal(prompts.length,5)
})

test('shared QQ scorer drops passive turns before member lookup and never filters explicit calls',async t=>{
  const requests=[],owners=new Set()
  let retries=0
  const model={
    enable:(owner,on)=>on?owners.add(owner):owners.delete(owner),close:()=>owners.clear(),
    status:()=>({phase:'ready',message:'ok'}),retry:()=>{retries++},
    decide:async input=>{
      requests.push(input)
      return requests.length===1?{route:'skip',score:.01}:{route:'gray',score:.72}
    },
  }
  const {call,emit,actions,prompts,memberChecks,sends,idle}=await fixture(t,[community],(_,i)=>i===1?quiet:'好呀',
    undefined,undefined,undefined,undefined,model)
  assert.equal(owners.size,1)
  assert.equal((await call(0,'list')).attention.phase,'ready')
  await assert.rejects(call(0,'retry-attention',{version:-1}))
  await call(0,'retry-attention')
  assert.equal(retries,1)
  const start=actions.length, checks=memberChecks.length
  emit(0,2101,[],'明天上午拿快递',guest)
  await wait(()=>requests.length===1)
  await delay(35)
  assert.equal(prompts.length,0)
  assert.equal(actions.length,start)
  assert.equal(memberChecks.length,checks)
  emit(0,2102,[],'有人懂这个吗',owner)
  await wait(()=>prompts.length===1)
  await idle()
  assert.equal(sends.length,0)
  assert.equal(requests[1].dialogue[0].speaker,2)
  assert.match(JSON.stringify(prompts[0]),/明天上午拿快递/)
  assert.doesNotMatch(JSON.stringify(requests),/450002|230001|120001|340001|专属昵称|私人设定|一起长大的老友/)
  emit(0,2103,[guest],'明天几点出门')
  emit(0,2104,[bot(0)],'收到',guest)
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(requests.length,2)
  assert.equal(prompts.length,2)
  await call(0,'disable')
  assert.equal(owners.size,0)
  await assert.rejects(call(0,'retry-attention'))
  assert.equal(retries,1)
})

function setWakeAliases(roster,i,wakeAliases) {
  const {entry,version}=roster.channelProfile(partner(i))
  roster.change('save',{entry,version,identity:{wakeAliases}},'')
}

test('QQ exact calls bypass scoring, name plus speech uses the local model with context and Brain voice',async t=>{
  const scored=[]
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:async input=>{
      scored.push(input.text)
      if (input.callScore!==undefined) {
        assert.deepEqual(input.profile,[])
        assert.equal(input.name,'')
        if(input.callScore>.8)return {route:'reply',score:.98}
      }
      return {route:'skip',score:0}
    }}
  const {roster,emit,idle,prompts,sends}=await fixture(t,[community],()=> '还玩那局吗？',
    undefined,undefined,undefined,undefined,model)
  roster.publicGuidance=async()=>'SDK natural reply style'
  setWakeAliases(roster,0,['弟弟','小舒','Rin'])
  emit(0,3300,[],'等下打巅峰赛',guest)
  emit(0,3301,[],'我弟弟今天不在')
  emit(0,3302,[],'弟弟的漫画还没画完')
  emit(0,3303,[],'弟弟说他在家')
  emit(0,3304,[guest],'弟弟')
  emit(0,3305,[],'弟弟',owner,group,undefined,888880)
  await wait(()=>scored.length===4)
  assert.equal(prompts.length,0)
  assert.deepEqual(scored,['等下打巅峰赛','我弟弟今天不在','的漫画还没画完','说他在家'])
  for(const [i,word] of ['弟弟','弟弟，在吗？','弟弟你觉得呢','rIN','望舒'].entries()) {
    emit(0,3310+i,[],word,i%2?guest:owner)
    await wait(()=>sends.length===i+1)
    await idle()
    assertCurrent(prompts[i],i%2?'群友1':'群友2',word)
    assert.match(prompts[i].system,/SDK natural reply style/)
    assert.match(prompts[i].system,/名字或外号/)
    assert.doesNotMatch(prompts[i].system,/明确 @ 你|"speak"|小舒|专属昵称|一起长大的老友/)
  }
  assert.deepEqual(scored.slice(4),['在吗?','你觉得呢'])
  assert.match(dialogue(prompts[0]),/#1 \[时间\] 群友1：等下打巅峰赛/)
  assert.match(dialogue(prompts[1]),/群友2对伙伴：弟弟\n.*伙伴回复群友2：还玩那局吗/)
  memoryPolicy(roster,'paused')
  emit(0,3320,[],'小舒',guest)
  await wait(()=>sends.length===6)
  await idle()
  assert.equal(dialogue(prompts[5]),'【当前群内发言】\n[时间] 群友：小舒')
  memoryPolicy(roster,'review')
  setWakeAliases(roster,0,[])
  emit(0,3321,[],'弟弟')
  await wait(()=>scored.length===7)
  assert.equal(sends.length,6)
})

test('local fallback handles short availability greetings during model installation',async t=>{
  const scored=[]
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:input=>{scored.push(input.text);return input.callScore===undefined?Promise.resolve({route:'skip',score:0}):undefined}}
  const {roster,emit,idle,prompts,sends}=await fixture(t,[community],()=> '在呢。',
    undefined,undefined,undefined,undefined,model)
  setWakeAliases(roster,0,['弟弟'])
  const ambient=['弟弟在不同的城市','弟弟在不远处','弟弟在不在家我也不知道','我弟弟在不在？']
  for(const [i,line] of ambient.entries())emit(0,3600+i,[],line)
  emit(0,3605,[guest],'弟弟在不')
  emit(0,3606,[],'弟弟在不',owner,group,undefined,998877)
  const calls=['弟弟在不','弟弟在不？','弟弟在么','弟弟在嘛','弟弟还在不在呀','弟弟在不，来一局？','望舒在不']
  for(const [i,line] of calls.entries()) {
    emit(0,3610+i,[],line,i%2?guest:owner)
    await wait(()=>sends.length>=i+1)
    await idle()
    assertCurrent(prompts[i],i%2?'群友2':'群友1',line)
    assert.match(prompts[i].system,/名字或外号/)
    assert.doesNotMatch(prompts[i].system,/"speak"|明确 @ 你/)
  }
  assert.deepEqual(scored.slice(0,4),['在不同的城市','在不远处','在不在家我也不知道','我弟弟在不在?'])
  assert.equal(scored.length,calls.length+ambient.length)
  assert.match(dialogue(prompts[0]),/#1 \[时间\] 群友1：弟弟在不同的城市/)
  assert.equal(sends.length,calls.length)
  assert.equal(prompts.length,calls.length)
})

test('an uncertain name shares one public decision and answer, an explicit @ still wins',async t=>{
  const scored=[]
  const model={enable(){},close(){},status:()=>({phase:'ready'}),
    decide:async input=>{
      scored.push(input)
      return input.callScore===undefined?{route:'skip',score:.1}:{route:'gray',score:.54}
    }}
  const {roster,emit,prompts,sends,idle}=await fixture(t,[community],(_,i)=>[quiet,say('我先来。'),'在呢。'][i-1],
    undefined,undefined,undefined,undefined,model)
  setWakeAliases(roster,0,['弟弟','小舒'])
  emit(0,3700,[],'我家有两个小孩',guest)
  emit(0,3701,[],'弟弟呢',owner)
  await wait(()=>prompts.length===1)
  await idle()
  assert.equal(sends.length,0)
  assert.match(prompts[0].system,/在叫你/)
  assert.doesNotMatch(prompts[0].system,/没有人明确点你|小舒|专属昵称/)
  assert.ok(scored[1].dialogue.some(line=>line.text.includes('两个小孩')))
  emit(0,3702,[],'下一轮该谁了',guest)
  emit(0,3703,[],'弟弟呢',owner)
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(prompts.length,2)
  assert.match(JSON.stringify(prompts[1].messages),/下一轮该谁了/)
  emit(0,3704,[bot(0)],'弟弟呢',guest)
  await wait(()=>sends.length===2)
  await idle()
  assert.match(prompts[2].system,/QQ 明确 @ 你/)
  assert.equal(scored.length,4)
})

test('shared aliases stay silent, a real name wins, and a native @ can select either peer',async t=>{
  const {roster,emit,idle,prompts,sends}=await fixture(t,[community,community],()=> '可以。')
  setWakeAliases(roster,0,['弟弟','清风'])
  setWakeAliases(roster,1,['弟弟'])
  for (const i of [0,1]) {
    emit(i,3400,[],'弟弟',guest)
    emit(i,3401,[],'清风',guest)
  }
  await wait(()=>sends.length>=1)
  await idle()
  emit(0,3402,[bot(0)],'弟弟',guest)
  await wait(()=>sends.length>=2)
  await idle()
  assert.deepEqual(sends.map(s=>s.account),[bot(1),bot(0)])
  assert.match(prompts[1].system,/QQ 明确 @ 你/)
})

test('an owner alias also works in name-only mode without widening permissions',async t=>{
  const {roster,emit,idle,prompts,sends}=await fixture(t,[{respondGroups:[group]}],()=> '在呢。')
  setWakeAliases(roster,0,['弟弟'])
  emit(0,3500,[],'弟弟',guest)
  emit(0,3501,[],'弟弟',owner,other)
  emit(0,3502,[],'弟弟的朋友')
  emit(0,3503,[],'弟弟在吗')
  await wait(()=>sends.length===1)
  await idle()
  assert.equal(dialogue(prompts[0]),'【当前群内发言】\n[时间] 本人：弟弟在吗')
  assert.match(prompts[0].system,/名字或外号/)
  assert.equal(prompts.length,1)
})

test('only eligible ambient QQ turns read public state, obey manual mood and stay silent on revocation',async t=>{
  const decisions=[],reads=[],pending=Promise.withResolvers()
  const model={enable(){},close(){},status:()=>({phase:'ready'}),decide:async input=>{
    decisions.push(input)
    return decisions.length===1 ? {route:'skip',score:.1} : {route:'reply',score:.9}
  }}
  const {emit,roster,prompts,sends,idle}=await fixture(t,[community],(_,n)=>n===2?'可以。':quiet,
    undefined,undefined,undefined,undefined,model)
  const id=partner(0)
  roster.publicGuidance=async()=>'Public SDK'
  roster.publicState=async key=>{
    reads.push(key)
    return reads.length===1?'energized':pending.promise
  }
  emit(0,3801,[],'我刚到家',guest)
  await wait(()=>decisions.length===1)
  await idle()
  assert.deepEqual(reads,[])
  assert.equal(prompts.length,0)
  emit(0,3802,[],'大家觉得画哪种漫画好？',guest)
  await wait(()=>prompts.length===1)
  await idle()
  assert.match(prompts[0].system,/Public SDK/)
  assert.match(prompts[0].system,/精力充沛/)
  assert.equal(sends.length,0)
  emit(0,3803,[bot(0)],'一起画画吗？',guest)
  await wait(()=>sends.length===1)
  await idle()
  assert.doesNotMatch(prompts[1].system,/精力充沛|很想分享的新东西/)
  roster.change('mind',{id,version:roster.mindVersion(id),op:'mood',mood:'playful'},'')
  emit(0,3804,[],'有人喜欢这张图吗？',guest)
  await wait(()=>prompts.length===3)
  await idle()
  assert.match(prompts[2].system,/语气参考 俏皮/)
  assert.doesNotMatch(dialogue(prompts[2]),/语气参考|playful|俏皮/)
  assert.deepEqual(reads,[id])
  const toggle=enabled=>roster.change('mind',{id,version:roster.mindVersion(id),op:'emotion',enabled},'')
  toggle(false)
  emit(0,3805,[],'大家晚上有空吗？',guest)
  await wait(()=>prompts.length===4)
  await idle()
  assert.doesNotMatch(prompts[3].system,/语气参考|playful|俏皮/)
  assert.deepEqual(reads,[id])
  toggle(true)
  roster.groupExpression=()=>({mood:'calm',manual:false})
  emit(0,3806,[],'周末画展有人去吗？',guest)
  await wait(()=>reads.length===2)
  memoryPolicy(roster,'paused')
  pending.resolve('energized')
  await idle()
  assert.equal(prompts.length,4)
  assert.equal(sends.length,1)
  assert.doesNotMatch(JSON.stringify(prompts),/私人设定|专属昵称|一起长大的老友|230001|450002/)
})

test('group Brain guidance is shared, a mood change preserves public turns and a quick memory pause clears them',async t=>{
  const {call,emit,sends,prompts,idle,roster}=await fixture(t,[community],()=> '左边那个选项。')
  const id=partner(0)
  const {entry,version}=roster.channelProfile(id)
  roster.change('save',{entry,version,identity:{
    roleText:'望舒，九岁，专属昵称的数字弟弟。嘴快，好胜。喜欢漫画，最爱和专属昵称一起画画。',
    instructions:'仅私下使用的其他要求',initialRelation:'从小一起长大',
  }},'')
  roster.publicGuidance=async()=>'SDK natural reply style'
  emit(0,3101,[bot(0)],'你会玩这个吗？',guest)
  await wait(()=>sends.length===1)
  await idle()
  assert.match(prompts[0].system,/SDK natural reply style/)
  assert.match(prompts[0].system,/望舒，九岁。嘴快，好胜。喜欢漫画/)
  assert.equal(dialogue(prompts[0]),'【当前群内发言】\n[时间] 群友1：你会玩这个吗？')
  assert.match(prompts[0].system,/QQ 明确 @ 你/)
  roster.change('mind',{id,version:roster.mindVersion(id),op:'mood',mood:'playful'},'')
  emit(0,3102,[bot(0)],'刚才说哪个选项？',guest)
  await wait(()=>sends.length===2)
  await idle()
  assert.equal(dialogue(prompts[1]),[
    '【群聊历史】','#1 [时间] 群友1对伙伴：你会玩这个吗?',
    '#2（回复 #1） [时间] 伙伴回复群友1：左边那个选项。',
    '〔本轮发言人〕群友1，说了 #1。你最近已发 #2 → 群友1。',
    '','【当前群内发言】','[时间] 群友1：刚才说哪个选项？',
  ].join('\n'))
  assert.match(prompts[1].system,/语气参考 俏皮/)
  memoryPolicy(roster,'paused')
  memoryPolicy(roster,'review')
  emit(0,3103,[bot(0)],'从头再来',guest)
  await wait(()=>sends.length===3)
  await idle()
  assert.equal(dialogue(prompts[2]),'【当前群内发言】\n[时间] 群友1：从头再来')
  assert.doesNotMatch(JSON.stringify(prompts),/从小一起长大|专属昵称|数字弟弟|仅私下|聊起天气|一起画画|230001|120001|450002/)
  await call(0,'disable')
})
