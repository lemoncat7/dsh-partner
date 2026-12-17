import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as pause} from 'node:timers/promises'
import {build} from 'esbuild'
import {fileURLToPath} from 'node:url'

const bundle=await build({
  stdin:{contents:"export * from './attention-runtime.ts';export * from './qq-attention.ts';export {settleAttention} from './channel-transport.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {AttentionRuntime,QQAttention,settleAttention,localInterests}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const sample={name:'星弦',text:'有人会修自行车吗',profile:[],excluded:[],dialogue:[]}
const wait=async(model,phase)=>{
  for(let i=0;i<200 && model.status().phase!==phase;i++)await pause(15)
  assert.equal(model.status().phase,phase)
}

test('one background worker, bounded requests, crash/retry and release at last disconnect',async t=>{
  const root=await mkdtemp(join(tmpdir(),'local-scorer-'))
  await writeFile(join(root,'worker.mjs'),`
    process.once('message',()=>{
      process.on('message',({id,input})=>{
        if(input.text==='crash')process.exit(1)
        if(input.text!=='hang')process.send({id,result:{score:.9,route:'reply'}})
      })
      process.send({ready:true})
    })
  `)
  let attempts=0
  const model=new AttentionRuntime(root,async()=>{
    if(++attempts===1)throw Error('offline')
    return {modelDir:root,packages:root}
  },root)
  t.after(async()=>{model.close();await rm(root,{force:true,recursive:true})})
  const a={},b={}
  model.retry()
  assert.equal(model.status().phase,'idle')
  model.enable(a,true)
  assert.equal(model.decide(sample),undefined)
  await wait(model,'error')
  model.retry()
  model.enable(b,true)
  await wait(model,'ready')
  assert.equal(attempts,2)
  assert.equal((await model.decide(sample)).route,'reply')
  assert.equal(await model.decide({...sample,text:'hang'}),undefined)
  // Queuing delay is not a worker crash, even if a whole burst expires.
  const late=await Promise.all(Array.from({length:8},()=>model.decide({...sample,text:'hang'})))
  assert.ok(late.every(value=>value===undefined))
  assert.equal(model.status().phase,'ready')
  assert.equal((await model.decide(sample)).route,'reply')
  model.enable(a,false)
  assert.equal(model.status().phase,'ready')
  assert.equal(await model.decide({...sample,text:'crash'}),undefined)
  await wait(model,'error')
  model.retry()
  await wait(model,'ready')
  const jobs=Array.from({length:16},()=>model.decide({...sample,text:'hang'}))
  assert.ok(jobs.every(Boolean))
  assert.equal(model.decide(sample),undefined)
  model.enable(b,false)
  assert.ok((await Promise.all(jobs)).every(v=>v===undefined))
  assert.equal(model.status().phase,'idle')
})

test('late installation cannot start a worker after losing the last authorized socket',async()=>{
  let finish,aborted=false
  const model=new AttentionRuntime(resolve('.'),(_,signal)=>new Promise(r=>{
    signal.onabort=()=>{aborted=true}
    finish=r
  }))
  model.enable({},true)
  model.close()
  assert.equal(aborted,true)
  finish({})
  await pause(1)
  assert.equal(model.status().phase,'idle')
})

test('local frames use bounded aliases and safe interests, with no account fields in a group candidate',async t=>{
  const att=new QQAttention()
  t.after(()=>att.close())
  const identity={address:'阿叔',roleText:'喜欢摄影。阿叔专属的小名。',initialRelation:'家里人'}
  const profile=localInterests(identity)
  assert.deepEqual(profile,['喜欢摄影'])
  assert.equal(profile,localInterests(identity))
  const entry={name:'星弦',persona:''}
  att.delivered('g','之前那张呢','我把它洗出来了','1234567')
  for(let i=0;i<4;i++)att.consider('g','群友在讨论'+i,entry,'7654321','other')
  let input
  const a=att.consider('g','小摄影师，你看这个呢',entry,'1234567',undefined,
    {decide:async data=>{input=data;return {route:'reply',score:.9}},profile})
  assert.equal(await a.decision,'reply')
  assert.deepEqual(input.dialogue.map(x=>x.speaker),[1,0,2,2,2,2])
  assert.doesNotMatch(JSON.stringify(input),/阿叔|家里人|1234567|7654321/)
  assert.doesNotMatch(JSON.stringify(a),/喜欢摄影|阿叔|家里人/)
  const fallback=att.consider('other','大家知道怎么修车吗',entry,'1234567',undefined,
    {profile,decide:async data=>{assert.deepEqual(data.dialogue,[]);return undefined}})
  assert.equal(await fallback.decision,'fallback')
})

test('a burst keeps explicit messages and one candidate per room, preserves passive archive wake and rechecks grants',async()=>{
  const make=(id,route,groupId='a',valid=true)=>({id,groupId,
    attention:{valid:()=>valid,addressed:!route,...(route&&{decision:Promise.resolve(route)})}})
  const messages=[make(1,'gray'),make(2,'reply'),make(3,'gray'),make(4),make(5,'skip'),
    {...make(6,'skip'),archivedGroup:'archived'},make(7,'reply','b',false),make(8,'gray','c')]
  const kept=await settleAttention(messages)
  assert.deepEqual(kept.map(m=>m.id),[2,4,6,8])
  assert.equal(kept[2].wakeOnly,true)
  assert.equal(kept[2].attention,undefined)
  assert.ok(kept.every(m=>!m.attention?.decision))
  const calls=await settleAttention([make(10,'gray'),{...make(11,'check-name'),archivedGroup:'archived'},
    make(12,'check-name'),make(13,'reply'),make(14,'name'),make(15,'check-name','b'),make(16,'check-name','a',false)])
  assert.deepEqual(calls.map(m=>m.id),[11,12,14,15])
  assert.equal(calls[0].wakeOnly,true)
  assert.equal(calls[1].attention.trigger,'check-name')
  assert.equal(calls[1].attention.addressed,false)
  assert.equal(calls[2].attention.addressed,true)
  assert.equal(calls[3].attention.trigger,'check-name')
  const dialogue=await settleAttention([make(17,'continuation'),make(18,'reply'),make(19,'gray'),make(20,'name'),make(21,'continuation')])
  assert.deepEqual(dialogue.map(m=>m.id),[17,20,21])
  assert.equal(dialogue[0].attention.trigger,'continuation')
  assert.ok(dialogue.every(m=>m.attention.addressed))
})

const {DSH_TEST_BGE_MODEL_DIR:modelDir,DSH_TEST_BGE_PACKAGES:packages}=process.env
test('BGE carries twelve QQ turns and a peer interruption into the same conversation',
  {skip:!modelDir || !packages,timeout:15_000},async t=>{
    const assets=fileURLToPath(new URL('../attention/',import.meta.url))
    const model=new AttentionRuntime(assets,async()=>({modelDir,packages}),assets)
    let now=65_000
    const room=new QQAttention(()=>now)
    t.after(()=>{room.close();model.close()})
    model.enable({},true)
    await wait(model,'ready')
    const profile={name:'莫殇',persona:'爱画漫画'}
    const pairs=[
      ['弟弟在不','在的在的[QQ 表情 呲牙] 咋啦，喊我干啥'],
      ['没啥 就喊喊你','我还以为你有啥好玩的，白跑过来了。'],
      ['真没啥','那你猜猜我刚画了啥？'],
      ['啥呀','一只会喷火的猫！'],
      ['然后呢','把我的画纸烧了个洞。'],
      ['真的假的','当然是画里的洞啦。'],
      ['我还以为你把纸烧了','你也太小看我了，这可是魔法猫。'],
      ['那它叫什么','暂时叫火球吧，你觉得呢？'],
      ['不好听','那你起一个呀。'],
      ['小煤球','哈哈这个好，猫自己脸都熏黑了。'],
      ['就它了','那我给它画个姓名牌。'],
      ['画完给我瞅瞅','行啊，到时候第一个给你看。'],
    ]
    const local={profile:['爱画漫画'],decide:async input=>{
      const decision=await model.decide(input)
      assert.ok(decision,'exercise actual BGE results, not the offline fallback')
      return decision
    }}
    const follow=async(groupId,text)=>{
      const candidate=room.consider(groupId,text,profile,'member',undefined,local,now)
      const kept=await settleAttention([{groupId,attention:{...candidate,addressed:false,valid:()=>true}}])
      assert.equal(kept.length,1,text)
      assert.equal(kept[0].attention.trigger,'continuation',text)
      assert.equal(kept[0].attention.addressed,true)
      const marked=kept[0].attention.timeline.filter(line=>line.continuation)
      assert.equal(marked.length,1)
      assert.equal(marked[0].kind,'self')
      return marked[0].at
    }
    for(const [i,[text,answer]] of pairs.entries()) {
      if(i===0)room.consider('quiet',text,profile,'member','name')
      else await follow('quiet',text)
      now+=5_000
      room.delivered('quiet',text,answer,'member')
      now+=12_000
    }
    room.consider('reaction','弟弟 出来',profile,'member','name')
    now+=8_000
    room.delivered('reaction','弟弟 出来','来了来了，谁喊我[QQ 表情 偷笑]','member')
    now+=9_000
    await follow('reaction','你猜谁喊你')
    now+=7_000
    room.delivered('reaction','你猜谁喊你','哼，就不猜，反正你也不会说[QQ 表情 调皮]','member')
    now+=7_000
    assert.equal(await follow('reaction','厉害'),now-7_000)
    for(const i of [1,4]) {
      const group='busy'+i
      for(const [text,answer] of pairs.slice(0,i)) {
        now+=17_000
        room.delivered(group,text,answer,'member')
      }
      room.consider(group,'门口红绿灯坏了',profile,'another')
      now+=12_000
      assert.equal(await follow(group,pairs[i][0]),now-12_000)
    }
    for(const [text,who] of [['小王，你这事怎么解决','member'],['然后呢','another']]) {
      const group='control-'+who
      for(const [text,answer] of pairs.slice(0,4)) {
        now+=17_000
        room.delivered(group,text,answer,'member')
      }
      now+=12_000
      const candidate=room.consider(group,text,profile,who,undefined,local,now)
      const route=await candidate.decision
      if(who==='member')assert.equal(route,'skip')
      assert.notEqual(route,'continuation')
      assert.ok(candidate.timeline.every(line=>!line.continuation))
    }
  })
