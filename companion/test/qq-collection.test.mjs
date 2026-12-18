import assert from 'node:assert/strict'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {build} from 'esbuild'
const result=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    'qq-collect','qq-expression','qq-stickers','channel-store','idle-options',
  ].map(name=>"export * from './"+name+".ts'").join(';')},
  bundle:true,platform:'node',packages:'external',format:'esm',write:false,
})
const {StickerChoice,StickerCollection,groupAnswer,ChannelStore,idleVisits,QQStickers,stickerStream}=
  await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')
const md5=createHash('md5').update(gif).digest('hex')
const get='fetch_custom_face_detail',add='add_custom_face',edit='modify_custom_face',del='delete_custom_face'
const old={emoji_id:'opaque-original',desc:'开心 嘿嘿',md5:'1'.repeat(32)}
function choice(){
  const item=new StickerChoice(tag=>!tag.includes('哥哥'))
  item.offer(1,gif)
  return item
}
function fixture(t,extra={}){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const config={key:'test-key',version:1,channel:'qq',partner:'new-fixture',enabled:true,autonomousActions:true,
    accountId:'111111',senderId:'222222',collectStickers:true,enabledActions:[get,add,edit,del],...extra}
  const store=new ChannelStore(db)
  store.save(config)
  const calls=[],requests=[],writes=[],submits=[]
  const responses={[get]:[old],[add]:{emoji_id:'opaque-new'}}
  const grant={config,store,current:()=>store.active(config),workspace:'',async call(name,p,signal,guard){
    guard()
    calls.push([name,p])
    if(name!==get)writes.push([name,p])
    const res=responses[name]
    if(res instanceof Error)throw res
    return typeof res==='function'?res():res
  }}
  const signal=new AbortController().signal
  const visits=(decision,manual=false)=>idleVisits({id:config.partner,task:{entry:{name:'甲'},identity:{address:'哥哥',roleText:'爱打游戏'},modes:['creation']},
    valid:grant.current,channels:{snowluma:()=>grant},manual,signal,token:'idle-1',onSubmit:()=>submits.push(true)},
    {selection:{},llm:{async *stream(req){
      requests.push(req)
      yield {type:'text-delta',index:0,text:JSON.stringify(decision)}
      yield {type:'finish',reason:{kind:'stop'}}
    }}}).get('stickers')
  const queue=new StickerCollection()
  const collect=(item=choice(),digest='turn')=>{
    item.decide(1,'得意，开心')
    return queue.submit(item,grant,digest,signal,()=>{if(!grant.current())throw Error()})
  }
  return {grant,store,calls,writes,requests,submits,responses,visits,collect,history:()=>store.qqHistory(config)}
}

test('only this turn’s eligible visuals can be selected, with safe labels',()=>{
  const item=new StickerChoice(()=>true)
  item.offer(1,Buffer.from('<svg>'))
  item.offer(2,Buffer.concat([gif,Buffer.alloc(2*1024*1024)]))
  assert.equal(item.prompt(),undefined)
  for(const [n,tags] of [[0,'开心'],[2,'开心'],['1','开心'],[1,'哥哥'],[1,'开心 悲伤 惊讶 委屈'],[1,'file:///']]){
    const candidate=choice()
    assert.equal(groupAnswer(JSON.stringify({saveSticker:n,tags,text:'嘿'}),false,undefined,candidate,true),'嘿')
    assert.equal(candidate.take(),undefined)
  }
})
test('silence can collect but never send, a guest cannot specify an account operation',()=>{
  const item=choice(),menu={choices:[{id:'test'}]}
  assert.equal(groupAnswer('{"speak":false,"sticker":1,"saveSticker":1,"tags":"得意"}',true,menu,item),'')
  assert.equal(menu.selected,undefined)
  assert.equal(item.take().desc,'得意')
  assert.equal(item.take(),undefined)
  const spoof=choice()
  groupAnswer('{"kind":"delete","emoji_id":"anything"}',true,menu,spoof)
  assert.equal(spoof.take(),undefined)
})
test('the host stream keeps prose and drops collection metadata across deltas and tool steps',async()=>{
  for(const kind of ['stop','tool-calls']){
    const item=choice(),text='{"text":"哈","saveSticker":1,"tags":"开心"}'
    const parts=[{type:'block-start',blockType:'text',index:0},...[...text].map(text=>({type:'text-delta',index:0,text})),
      {type:'block-end',index:0,block:{type:'text',text}},{type:'finish',reason:{kind}}]
    const out=[]
    for await(const part of stickerStream(parts,undefined,item,true))out.push(part)
    assert.equal(out[1].text,'哈')
    assert.equal(out[2].block.text,'哈')
    assert.equal(!!item.take(),kind==='stop')
  }
})
test('an original GIF is uploaded once and only the newly assigned id is tagged',async t=>{
  const f=fixture(t)
  await Promise.all([f.collect(),f.collect()])
  assert.deepEqual(f.writes,[[add,{file:'base64://'+gif.toString('base64')}],[edit,{emoji_id:'opaque-new',desc:'得意 开心'}]])
  assert.deepEqual(f.history().map(r=>r.status),['confirmed','confirmed'])
})
test('duplicate bytes and an old id returned by QQ never relabel the existing original',async t=>{
  const f=fixture(t)
  f.responses[get]=[{...old,md5:md5.toUpperCase()}]
  await f.collect()
  assert.deepEqual(f.writes,[])
  f.responses[get]=[old]
  f.responses[add]=old
  await f.collect()
  assert.deepEqual(f.writes.map(x=>x[0]),[add])
})
test('a missing upload id remains unknown and is never retried for that message',async t=>{
  const f=fixture(t)
  f.responses[add]={}
  await f.collect()
  await f.collect()
  assert.equal(f.writes.length,1)
  assert.equal(f.history()[0].status,'unknown')
})
test('a queued selection cannot outlive a policy change',async t=>{
  const f=fixture(t)
  const done=f.collect()
  f.store.save({...f.grant.config,collectStickers:false,version:2})
  await done
  assert.deepEqual(f.calls,[])
})
test('review does not run on manual previews, disabled accounts, or activity discovery',t=>{
  const f=fixture(t)
  assert.ok(f.visits())
  assert.equal(f.visits({},true),undefined)
  assert.equal(fixture(t,{collectStickers:false}).visits(),undefined)
  assert.equal(fixture(t,{autonomousActions:false}).visits(),undefined)
  assert.deepEqual(f.calls,[])
})
test('review is tool free and only a rechecked stable id may receive the new tags',async t=>{
  const f=fixture(t)
  f.responses[get]=[old,{emoji_id:'other',desc:'哥哥'}]
  const result=await f.visits({kind:'rename',index:1,tags:'得意'}).run()
  assert.equal(result.kind,'stickers')
  assert.deepEqual(f.requests[0].tools,[])
  assert.doesNotMatch(JSON.stringify(f.requests),/opaque|哥哥|111111/)
  assert.deepEqual(f.writes,[[edit,{emoji_id:old.emoji_id,desc:'得意'}]])
  assert.equal(f.calls.length,3)
  assert.equal(f.submits.length,1)
})
test('duplicate removal needs a surviving same-content copy, not matching tags',async t=>{
  const remove={kind:'delete',index:2,reason:'duplicate'}
  for(const change of ['unchanged','different','gone','changed']){
    const f=fixture(t)
    const copy={...old,emoji_id:'copy',md5:change==='different'?md5:old.md5}
    let reads=0
    f.responses[get]=()=>++reads===1?[old,copy]:change==='gone'?[copy]:[old,change==='changed'?{...copy,desc:'惊讶'}:copy]
    await f.visits(remove).run()
    assert.deepEqual(f.writes,change==='unchanged'?[[del,{emoji_id:'copy'}]]:[])
  }
})
test('a deliberate single removal is allowed only with deletion enabled and validated',async t=>{
  const remove={kind:'delete',index:1,reason:'unwanted'}
  const f=fixture(t)
  await f.visits(remove).run()
  assert.deepEqual(f.writes,[[del,{emoji_id:old.emoji_id}]])
  const restricted=fixture(t,{enabledActions:[get,add,edit]})
  await restricted.visits(remove).run()
  assert.deepEqual(restricted.writes,[])
  for(const decision of [{kind:'quiet'},{...remove,index:0},{...remove,emoji_id:'fake'},{...remove,index:9},
      {...remove,reason:undefined},{kind:'rename',index:1,tags:'哥哥'}]){
    const g=fixture(t)
    await g.visits(decision).run()
    assert.deepEqual(g.writes,[])
  }
})
test('an unknown deletion outcome cannot be resubmitted for the same idle job',async t=>{
  const f=fixture(t)
  f.responses[del]=Error('timeout')
  const visit=f.visits({kind:'delete',index:1,reason:'unwanted'})
  await assert.rejects(visit.run(),/未确认/)
  await visit.run()
  assert.equal(f.history()[0].status,'unknown')
  assert.equal(f.writes.length,1)
})
test('invalidating the sending catalogue refreshes tags without adding per-message reads',async()=>{
  let count=0
  const c=new QQStickers({channel:'qq',groupStickersEnabled:true,autonomousActions:true,enabledActions:[get]},
    {call:async()=>{count++;return [old]}},()=>()=>true,()=>true)
  const read=()=>c.count(new AbortController().signal,()=>true)
  await read();await read()
  assert.equal(count,1)
  c.invalidate()
  await read()
  assert.equal(count,2)
})
