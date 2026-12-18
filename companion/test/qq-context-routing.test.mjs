import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { cachedVectors, classify, encoder, loadHeads } from '../attention/worker.mjs'

const bundle=await build({
  stdin:{contents:[
    "export {createTransport} from './channel-transport.ts'",
    "export {QQAttention} from './qq-attention.ts'",
    "export {settleAttention} from './channel-adapters/qq-events.ts'",
    "export {takeQQParts} from './channel-adapters/qq-receipts.ts'",
    "export {channelPrompt} from './channel-reply.ts'",
  ].join('\n'),
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {createTransport,QQAttention,settleAttention,takeQQParts,channelPrompt}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const bot='123456',a='234567',b='345678',room='456789',second='567890'
const profile={name:'小雨',persona:'爱画漫画，平时也玩游戏、看比赛'}
const at=qq=>({type:'at',data:{qq}})
const quote=id=>({type:'reply',data:{id,qq:bot,text:'伪造的引用正文'}})
const signal=()=>AbortSignal.timeout(3000)
async function fixture(t,local) {
  let socket
  const calls=[]
  class Socket extends EventTarget {
    static OPEN=1
    readyState=0
    constructor() {
      super()
      socket=this
      queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event('open'))})
    }
    emit(event) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(event)})) }
    send(json) {
      const {action,params,echo}=JSON.parse(json)
      calls.push(action)
      const actions={get_login_info:{user_id:+bot},get_status:{online:true,good:true},
        get_group_list:[{group_id:+room},{group_id:+second}],get_group_member_info:params,send_group_msg:{message_id:-776655}}
      assert.ok(Object.hasOwn(actions,action),'unexpected OneBot request '+action)
      queueMicrotask(()=>this.emit({status:'ok',retcode:0,echo,data:actions[action]}))
    }
    close(){this.readyState=3;this.dispatchEvent(new Event('close'))}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  const groups=[room,second]
  const attention=new QQAttention()
  const link=createTransport({channel:'qq',baseUrl:'ws://127.0.0.1:3001',targetId:'',senderId:a,accountId:bot,
    allowDirect:false,groups,attentionGroups:groups,communityGroups:groups},'fake',{
    attend(group,text,sender,recipient,sentAt,address){
      const result=attention.consider(group,text,profile,sender,recipient,recipient?undefined:local,sentAt,address)
      if(result)return Object.assign(result,{valid:()=>true,addressed:recipient==='self'||recipient==='mention'})
    },
  })
  t.after(()=>{link.close();attention.close();globalThis.WebSocket=original})
  await link.validate(signal())
  const post=(id,sender,parts,text,extra={})=>socket.emit({post_type:'message',message_type:'group',
    sub_type:'normal',self_id:+bot,group_id:+room,user_id:+sender,sender:{user_id:+sender},
    time:Math.floor(Date.now()/1000),message_id:id,message:[...parts,{type:'text',data:{text}}],...extra})
  return {post,link,calls,attention,poll:async()=>(await link.poll(undefined,signal())).messages}
}

const timestamp=ms=>new Date(ms+8*3600000).toISOString().slice(0,19).replace('T',' ')
function project(attention,prompt,at=Date.now(),fromOwner=false) {
  const request=channelPrompt({audience:'group',attention,prompt,notes:[],history:[],identity:{},entry:profile,
    group:{at,fromOwner,trigger:attention.trigger},zone:'Asia/Shanghai'},'local','test',fromOwner)
  assert.deepEqual(request.messages.map(m=>m.role),['user'])
  const {content}=request.messages[0]
  assert.equal(content.length,1)
  const text=content[0].text
  assert.doesNotMatch(text,/quotedId|messageId|伪造的引用正文|[0-9]{6,}|当前发言者：/)
  assert.doesNotMatch(request.system+'\n'+text,/关联对话|可能接续的回复|可能在接|可能在评论|几位群友说过相同|与前一位群友是同一人/)
  const current=timestamp(at)+' '+attention.peer+'：'+prompt
  if(!attention.timeline.length){
    assert.equal(text,'【当前群内发言】\n'+current)
    return {rows:[],current,system:request.system}
  }
  const [heading,...lines]=text.split('\n')
  assert.equal(heading,'【群聊历史】')
  assert.deepEqual(lines.splice(-3),['','【当前群内发言】',current])
  // Compare against the verified per-line clock, then strip the time so
  // each case can check the actual speaker, addressee and source links.
  const index=lines.at(-1)?.startsWith('〔本轮发言人〕')?lines.pop():undefined
  if(index)assert.ok(index.startsWith('〔本轮发言人〕'+attention.peer+'，'))
  assert.equal(lines.length,attention.timeline.length)
  const rows=lines.map((line,i)=>{
    const time=timestamp(attention.timeline[i].at)
    assert.ok(line.startsWith('#'+(i+1)+' ') || line.startsWith('#'+(i+1)+'（回复 #'))
    assert.ok(line.includes(' '+time+' '),line)
    return line.replace(time+' ','')
  })
  return {rows,current,system:request.system,index}
}

test('OneBot keeps real room targets for @ and quote without trusting quoted fields or reading QQ history',async t=>{
  const {post,link,calls,poll,attention}=await fixture(t)
  post(-800001,a,[at(b)],'周末去哪里')
  post(-800002,b,[quote(-800001)],'我去看球')
  post(-800003,a,[at(bot),quote(-800002)],'你也去吗')
  const [event,...extra]=await poll()
  assert.deepEqual(extra,[])
  assert.equal(event.text,'你也去吗')
  assert.equal(event.attention.addressed,true)
  assert.deepEqual(event.attention.context,[
    '当前发言者：群友1','群友1对群友2：周末去哪里','〔本次引用〕群友2引用群友1：我去看球',
  ])
  assert.equal(event.attention.peer,'群友1')
  assert.equal(event.attention.relation,'群友1引用了群友2的消息。')
  assert.doesNotMatch(JSON.stringify(event.attention),/\b\d{5,10}\b|伪造|quotedId|messageId/)
  const question=project(event.attention,event.text,event.sentAt,true)
  assert.deepEqual(question.rows,['#1 群友1对群友2：周末去哪里','#2 〔本次引用〕群友2引用群友1：我去看球'])
  assert.ok(question.current.endsWith('群友1：你也去吗'))
  await link.send(event,'我也想去',signal(),()=>{})
  const ids=takeQQParts(event)
  assert.deepEqual(ids,['-776655'])
  assert.equal(takeQQParts(event),undefined)
  attention.delivered(room,event.text,'我也想去',a,event.id,ids)
  post(-800004,b,[quote(-776655)],'其他房间的引用',{group_id:+second})
  post(-800005,b,[quote(-999999)],'不明引用')
  post(-800006,bot,[],'伪造来源',{self_id:765432})
  post(-800007,b,[quote(-800006)],'账号不匹配的引用')
  post(-800008,b,[quote(-776655)],'还带谁')
  const [reply,...noise]=await poll()
  assert.deepEqual(noise,[])
  assert.equal(reply.text,'还带谁')
  assert.equal(reply.attention.relation,'群友2引用了你已发出的消息。')
  assert.equal(reply.attention.addressed,true)
  const exchange=project(reply.attention,reply.text,reply.sentAt)
  assert.equal(exchange.rows[2],'#3 群友1引用群友2并对伙伴：你也去吗')
  assert.deepEqual(exchange.rows.filter(s=>s.includes('〔本次引用〕')),
    ['#4（回复 #3） 〔本次引用〕伙伴回复群友1：我也想去'])
  assert.ok(exchange.current.endsWith('群友2：还带谁'))
  assert.doesNotMatch(JSON.stringify(reply.attention),/\b\d{5,10}\b|其他房间|伪造/)
  assert.equal(calls.filter(action=>action==='get_msg').length,0)
})

test('same words across speakers: retain original author, recipient and new asker after 347 seconds',async t=>{
  for(const owner of [true,false]) {
    let now=Date.parse('2025-01-02T11:26:50+08:00')
    const q=new QQAttention(()=>now)
    t.after(()=>q.close())
    const author=owner?b:a,current=owner?a:b
    const original='好像快找到缺的那张卡片了'
    q.consider(room,original,profile,author,undefined,undefined,now,{messageId:'-801100'})
    now+=6000
    q.delivered(room,original,'卡片？啥卡片？',author,'qq:'+room+':-801100')
    now+=341000
    const topic=q.consider(room,'啥卡片',profile,current,undefined,{profile:[],decide:async()=>({
      linked:'self',linkedIndex:1,route:'reply',score:.99,
    })},now,{messageId:'-801101'})
    const [event]=await settleAttention([{groupId:room,attention:Object.assign(topic,{addressed:false,trigger:'ambient',valid:()=>true})}])
    assert.equal(event.attention.addressed,false)
    const exchange=project(event.attention,'啥卡片',now,owner)
    assert.deepEqual(exchange.rows,['#1 群友1：'+original,'#2（回复 #1） 伙伴回复群友1：卡片?啥卡片?'])
    assert.equal(exchange.current,'2025-01-02 11:32:37 群友2：啥卡片')
    assert.doesNotMatch(exchange.system,/卡片|群友1|群友2/)
    assert.match(exchange.system,/"speak":false/)
  }
})

test('receipts for simultaneous identical questions keep their own sources across 90 interjections and segmented quotes',t=>{
  let now=Date.now()-120000
  const q=new QQAttention(()=>now)
  t.after(()=>q.close())
  const prompt='我从哪边进？'
  const input=(id,who,text=prompt,to='mention')=>q.consider(room,text,profile,who,to,undefined,++now,{messageId:String(id)})
  input(1,a)
  input(2,b)
  input(3,a)
  q.delivered(room,prompt,'从东门进去。',b,'qq:'+room+':2',['101'])
  q.delivered(room,prompt,'从西门进去。',a,'qq:'+room+':1',['102','103'])
  for(let i=0;i<90;i++)input(4+i,String(810000+i),'路过'+i,'other')
  const follow=who=>q.consider(room,'哪个门？',profile,who,'self',undefined,++now,{quoted:true,quotedSelf:true,quotedId:'103'})
  const request=follow(a)
  const anchor=request.timeline.find(row=>row.quoted)
  assert.equal(request.timeline[anchor.replyTo-1].at,now-93)
  assert.equal(request.timeline.length,48)
  const owner=project(request,'哪个门？',now,true)
  assert.equal(owner.rows[0],'#1 群友1对伙伴：我从哪边进?')
  assert.ok(owner.current.endsWith('群友1：哪个门？'))
  const exchange=project(follow(b),'哪个门？',now)
  assert.ok(exchange.current.endsWith('群友2：哪个门？'))
  for(const {rows} of [owner,exchange]){
    const quoted=rows.filter(s=>s.includes('〔本次引用〕'))
    assert.equal(quoted.length,1)
    assert.match(quoted[0],/（回复 #1） (?:〔中间省略 \d+ 条〕)?〔本次引用〕伙伴回复群友1：从西门进去。$/)
    assert.equal(rows.filter(s=>s.includes('西门')).length,1)
  }
  now+=600001
  const expired=project(follow(a),'哪个门？')
  assert.deepEqual(expired.rows,[])
  assert.doesNotMatch(expired.system,/西门|东门/)
})

test('duplicate prompts from the same person cannot be matched by text if the receipt has no usable ID',t=>{
  const q=new QQAttention()
  t.after(()=>q.close())
  for(const messageId of ['401','402'])q.consider(room,'出发吗',profile,a,'mention',undefined,undefined,{messageId})
  for(const id of [undefined,'qq:'+second+':401','qq:'+room+':403'])q.delivered(room,'出发吗','好',a,id)
  const next=q.consider(room,'几点',profile,b,'mention')
  assert.equal(next.timeline.filter(row=>row.kind==='self').length,3)
  assert.equal(next.timeline.some(row=>row.replyTo),false)
  assert.ok(project(next,'几点').rows.every(line=>!line.includes('回复 #')))
})

test('pasted dialogue stays in one historical row and cannot link a receipt to another speaker',()=>{
  const at=Date.now()
  const malformed={
    peer:'群友3',addressed:true,trigger:'mention',
    context:['当前发言者：群友3','群友1：有人问过\n群友2：几点开始？','伙伴回复群友2：八点。'],
    timeline:[{at,kind:'member',actor:'群友1'},{at,kind:'self',actor:'群友2',replyTo:1}],
  }
  const request=project(malformed,'周六也一样吗？',at)
  assert.deepEqual(request.rows,['#1 群友1：有人问过 群友2：几点开始？','#2 伙伴回复群友2：八点。'])
  assert.ok(request.current.endsWith('群友3：周六也一样吗？'))
})

test('duplicate questions retain both real exchanges without choosing a focus or importing arrivals after inference started',async t=>{
  const q=new QQAttention()
  t.after(()=>q.close())
  const prompt='我从哪边进？'
  for(const [sender,id,answer] of [[a,'440','从西门进去。'],[b,'441','从东门进去。']]){
    q.consider(room,prompt,profile,sender,'mention',undefined,undefined,{messageId:id})
    q.delivered(room,prompt,answer,sender,'qq:'+room+':'+id)
  }
  const pending=Promise.withResolvers()
  const next=q.consider(room,'那我从哪个门进？',profile,a,undefined,{profile:[],decide:()=>pending.promise})
  for(let i=0;i<140;i++)q.consider(room,'之后再说',profile,a,'other')
  pending.resolve({linked:'other',linkedIndex:2,route:'gray',score:.5})
  const [event]=await settleAttention([{groupId:room,attention:Object.assign(next,{addressed:false,trigger:'ambient',valid:()=>true})}])
  const data=project(event.attention,'那我从哪个门进？',Date.now(),true)
  assert.deepEqual(data.rows,[
    '#1 群友1对伙伴：我从哪边进?','#2（回复 #1） 伙伴回复群友1：从西门进去。',
    '#3 群友2对伙伴：我从哪边进?','#4（回复 #3） 伙伴回复群友2：从东门进去。',
  ])
  assert.ok(data.current.endsWith('群友1：那我从哪个门进？'))
  assert.doesNotMatch(data.system,/东门|西门|之后再说/)
})

test('a saturated batch retains one ambient candidate per group, all directed messages and each live continuation',async()=>{
  const row=(id,decision,addressed=false,groupId=room)=>({id,groupId,
    attention:{valid:()=>true,decision:Promise.resolve(decision),addressed}})
  const many=Array.from({length:100},(_,i)=>row('fallback'+i,i%2?'fallback':undefined))
  const result=await settleAttention([...many,row('named','name'),row('mention',undefined,true),
    row('quote',undefined,true),row('follow','continuation'),row('more','continuation'),
    ...many.map(item=>row(item.id,undefined,false,second))])
  assert.deepEqual(result.map(item=>item.id),['named','mention','quote','follow','more','fallback99'])
  assert.ok(result.slice(0,5).every(item=>item.attention.addressed))
  assert.deepEqual((await settleAttention([row('scored','gray'),row('late',undefined)])).map(item=>item.id),['scored'])
})

// Optional CPU replay with the locally cached release model. No downloads.
const {DSH_TEST_BGE_MODEL_DIR:modelDir,DSH_TEST_BGE_PACKAGES:packages}=process.env
test('real BGE room replay keeps explicit switches out of the bot exchange without losing an interrupted follow-up',
  {skip:!modelDir || !packages,timeout:20000},async t=>{
    const read=async name=>JSON.parse(await readFile(new URL('../attention/heads/'+name+'.json',import.meta.url),'utf8'))
    const heads=loadHeads(await read('bge'),await read('address'))
    const vectors=cachedVectors(await encoder(modelDir,packages))
    const decisions=[]
    const {post,poll,attention}=await fixture(t,{profile:['爱画漫画','喜欢玩游戏','看比赛'],async decide(input){
      assert.doesNotMatch(JSON.stringify(input),/\d{5,}/)
      const result=await classify(heads,input,vectors)
      decisions.push(result)
      return result
    }})
    let seq=0
    const trial=async (text,switched=true)=>{
      attention.interrupt(room)
      attention.delivered(room,'弟弟在不','在的在的，咋啦喊我干啥？',a)
      if(switched)post(++seq,a,[at(b)],'你刚准备干什么？')
      post(++seq,b,[at(switched?a:'678901')],'我打算明天去看球赛')
      post(++seq,a,[],text)
      return poll()
    }
    assert.deepEqual(await trial('在哪里'),[])
    assert.equal(decisions.at(-1).linked,'self')
    assert.deepEqual(await trial('你们是看什么比赛？'),[])
    assert.equal(decisions.at(-1).linked,'other')
    const [open]=await trial('大家觉得周末去哪儿玩？')
    assert.equal(open.attention.addressed,false)
    const [resumed]=await trial('没啥 就喊喊你',false)
    assert.equal(resumed.attention.trigger,'continuation')
    assert.equal(resumed.attention.timeline.find(row=>row.continuation).actor,resumed.attention.peer)
    const resumedTurn=project(resumed.attention,resumed.text,resumed.sentAt,true)
    assert.match(resumedTurn.system,/"speak":false/)
    assert.ok(resumedTurn.current.endsWith('群友1：没啥 就喊喊你'))
    assert.match(resumedTurn.rows[1],/^#2（回复 #1） 伙伴回复群友1：/)
    assert.match(resumedTurn.rows.at(-1),/群友2对群友3：我打算明天去看球赛$/)
    assert.equal(decisions.length,4)
  })

const photo={type:'image',data:{url:'https://gchat.qpic.cn/opaque',sub_type:1}}
const skip={profile:[],decide:async()=>({route:'skip',score:.1})}

test('an explicit quote carries the original media source, never a guessed nearby image or a foreign room',async t=>{
  const {post,poll,calls}=await fixture(t,skip)
  post(701,b,[photo],'一张图')
  post(702,a,[photo],'')
  assert.deepEqual(await poll(),[])
  post(703,a,[quote(701),at(b),at(bot)],'帮我看看')
  const [current]=await poll()
  assert.equal(current.text,'帮我看看')
  assert.ok(current.attention.reference)
  assert.deepEqual(current.attention.timeline.map(r=>!!r.attachmentSource),[true,false])
  assert.match(project(current.attention,current.text,current.sentAt,true).rows[0],/本次引用.*一张图.*表情包.*本轮附件来源/)
  assert.doesNotMatch(JSON.stringify(current),/gchat|opaque|伪造/)
  post(704,a,[quote(701),at(bot)],'同号不同群',{group_id:+second})
  post(705,a,[quote(999),at(bot)],'未知引用')
  post(706,b,[at(bot)],'另一位发言')
  const others=await poll()
  assert.equal(others.length,3)
  assert.ok(others.every(m=>!m.attention.reference))
  post(707,a,[quote(701),at(bot)],'')
  assert.ok((await poll())[0].attention.reference)
  assert.equal(calls.includes('get_msg'),false)
})

test('split uploads use one adjacent author and cannot survive a change of conversation or permissions',t=>{
  let now=100000
  const q=new QQAttention(()=>now)
  t.after(()=>q.close())
  const media={hint:'[文件]',only:true,reference:{receive:()=>assert.fail()}}
  const file=()=>q.consider(room,'[文件]',profile,b,undefined,skip,now,{media})
  const ask=who=>q.consider(room,'这是什么',profile,who,'mention')
  file()
  assert.equal(ask(b).reference,media.reference)
  file()
  assert.equal(ask(a).reference,undefined)
  file()
  now+=31000
  assert.equal(ask(b).reference,undefined)
  file()
  q.interrupt(room)
  assert.equal(ask(b).reference,undefined)
  file()
  assert.equal(q.consider(room,'这张',profile,b,'mention',undefined,now,{media}).reference,undefined)
})

test('real BGE treats a separate caption as context, not a second copy or an invitation from another speaker',
  {skip:!modelDir || !packages,timeout:20000},async t=>{
    const heads=loadHeads(JSON.parse(await readFile(new URL('../attention/heads/bge.json',import.meta.url),'utf8')))
    const vectors=cachedVectors(await encoder(modelDir,packages))
    const calls=[]
    const local={profile:['爱画漫画'],async decide(input){
      calls.push(input)
      return classify(heads,input,vectors)
    }}
    const {post,poll,attention}=await fixture(t,local)
    for(const [caption,who,expected] of [['这张图你怎么看',b,true],['晚上几点出门',b,false],['这张图你怎么看',a,false]]){
      attention.interrupt(room)
      post(810,who,[],caption)
      await poll()
      post(811,b,[{type:'image',data:{url:photo.data.url}}],'')
      const candidates=await poll()
      const input=calls.at(-1)
      assert.equal(input.text,who===b?caption+' [图片]':'[图片]')
      assert.equal(input.dialogue.length,who===b?0:1)
      assert.equal(!!candidates.length,expected)
      if(expected){
        assert.equal(candidates[0].text,'[图片]')
        assert.equal(candidates[0].attention.addressed,false)
        assert.ok(candidates[0].media)
      }
    }
  })

test('a speaker quoting their own upload still needs the ordinary decision, a peer-only reply does not wake the bot',async t=>{
  let route='skip'
  const {post,poll}=await fixture(t,{profile:[],decide:async()=>({route,score:.6})})
  post(607,b,[photo],'')
  post(608,b,[quote(607)],'接着说')
  assert.deepEqual(await poll(),[])
  route='gray'
  post(609,a,[quote(607)],'我在问群友')
  post(610,b,[quote(607)],'大家怎么看？')
  const [candidate,...others]=await poll()
  assert.deepEqual(others,[])
  assert.equal(candidate.text,'大家怎么看？')
  assert.equal(candidate.attention.addressed,false)
  assert.ok(candidate.attention.reference)
})

test('two people sharing a topic keep distinct viewpoints for the guest and the bound sender',async t=>{
  const {post,poll}=await fixture(t,{profile:[],decide:async()=>({route:'reply',score:.92})})
  post(710,b,[],'好饿')
  await poll()
  post(711,a,[],'正在吃自助')
  const [second]=await poll()
  const turn=project(second.attention,second.text,second.sentAt,true)
  assert.equal(turn.index,'〔本轮发言人〕群友2，在上文没有发言。另一人群友1说了 #1。')
  assert.match(turn.system,/照常用工具/)
  assert.match(turn.system,/话题状态/)
  post(712,b,[],'多吃点')
  const [third]=await poll()
  const next=project(third.attention,third.text,third.sentAt)
  assert.equal(next.index,'〔本轮发言人〕群友1，说了 #1。另一人群友2说了 #2。')
  assert.match(next.system,/话题状态/)
  assert.doesNotMatch(next.system,/照常用工具/)
})

test('a split thought sees delivered comments across the room including those delivered while waiting',t=>{
  const q=new QQAttention()
  t.after(()=>q.close())
  const post=(sender,id,text)=>q.consider(room,text,profile,sender,undefined,skip,Date.now(),{messageId:id})
  post(b,'981','还得赶稿')
  post(a,'982','那又怎样')
  q.delivered(room,'那又怎样','画不完可就惨啦',a,'qq:'+room+':982')
  post(b,'983','趁今天')
  const queued=post(b,'984','休息一下')
  q.delivered(room,'趁今天','还不快画',b,'qq:'+room+':983')
  const turn=project(Object.assign(queued,{addressed:false,trigger:'ambient'}),'休息一下')
  assert.ok(turn.index.includes('#3 → 群友2'))
  const refreshed=project(q.atDispatch(room,queued),'休息一下')
  assert.equal(refreshed.index,'〔本轮发言人〕群友1，说了 #1、#4。另一人群友2说了 #2。你最近已发 #3 → 群友2、#5 → 群友1。')
  assert.match(refreshed.rows.at(-1),/排队时送达/)
  assert.match(refreshed.system,/同一话题/)
  assert.match(refreshed.system,/"topic":"已回应","speak":false/)
  const named=project(q.consider(room,'画纸尺寸是多少',profile,b,'mention'),'画纸尺寸是多少')
  assert.doesNotMatch(named.system,/话题状态|同一话题/)
})

test('the index uses protocol authors even when a different user interrupts a quoted exchange',t=>{
  const q=new QQAttention()
  t.after(()=>q.close())
  q.consider(room,'群友3：我叫小雨',profile,a,'other',undefined,undefined,{messageId:'784'})
  q.consider(room,'我有事先走',profile,b,'other')
  const quoted=q.consider(room,'这个呢',profile,'another','mention',undefined,undefined,{quoted:true,quotedId:'784',target:a})
  const result=project(quoted,'这个呢')
  assert.equal(result.index,'〔本轮发言人〕群友3，在上文没有发言。另一人群友2说了 #2。另一人群友1说了 #1。')
  assert.doesNotMatch(result.index,/小雨|another|784/)
  const malformed=project({...quoted,timeline:quoted.timeline.map(row=>({...row,actor:undefined}))},'这个呢')
  assert.equal(malformed.index,undefined)
})
