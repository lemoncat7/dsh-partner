import { strict as assert } from 'node:assert'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { cachedVectors, classify, loadHeads } from '../attention/worker.mjs'

const assets=fileURLToPath(new URL('../attention/heads/',import.meta.url))
const packed=JSON.parse(await readFile(new URL('../attention/heads/bge.json',import.meta.url),'utf8'))
const heads=loadHeads(packed)
const message={text:'好久不见',name:'同伴',profile:[],excluded:[],dialogue:[]}
const axis=new Float32Array(512)
axis[0]=1
const run=(changes,vectors=async texts=>texts.map(()=>axis))=>classify(heads,{...message,...changes},vectors)

test('compiled heads have the BGE dimensions and contain only numerical character features',()=>{
  assert.equal(heads.intent.weights.length,512*5)
  assert.equal(heads.scene.weights.length,512*8)
  assert.equal(heads.dialogue.length,2*512+12)
  assert.equal(heads.gate.weights.length,12)
  assert.ok(Object.entries(heads.tiny.weights).every(([id,w])=>String(Number(id)>>>0)===id && Number.isFinite(w)))
  assert.throws(()=>loadHeads({...packed,dim:384}))
  assert.throws(()=>loadHeads({...packed,dialogue:''}))
})

test('missing preferences use calibration means and the best available public interest wins',async()=>{
  const none=await run({})
  assert.ok(Math.abs(none.score-.63965043)<1e-6)
  assert.equal(none.route,'gray')
  const hit=await run({profile:['相关','无关']},async texts=>texts.map((_,i)=>i===2?new Float32Array(512):axis))
  assert.ok(Math.abs(hit.score-.94397969)<1e-6)
  assert.equal(hit.route,'reply')
  const excluded=await run({excluded:['不感兴趣']})
  assert.ok(excluded.score<none.score)
  await assert.rejects(run({text:'  '}))
})

test('dialogue linking separates this speaker, the companion and other members',async()=>{
  const link=speaker=>run({dialogue:[{speaker,text:message.text}]})
  const own=await link(0),other=await link(2)
  assert.deepEqual(Object.keys(own).sort(),['linked','linkedIndex','route','score'])
  assert.equal(own.linked,'self')
  assert.equal(own.linkedIndex,0)
  assert.equal(other.linked,'other')
  assert.equal(other.linkedIndex,0)
  assert.ok(own.score>other.score)
  const noParent=await link(1)
  assert.equal(noParent.linked,undefined)
  assert.equal(noParent.linkedIndex,undefined)
  const dialogue=Array.from({length:8},(_,i)=>({speaker:i===5?0:1,text:message.text}))
  assert.equal((await run({dialogue})).linkedIndex,3)
  await assert.rejects(link(-1))
})

test('bounded text and recent turns are projected before encoding',async()=>{
  const dialogue=Array.from({length:7},(_,i)=>({speaker:1,text:String(i).repeat(240)}))
  let encoded
  await run({text:'好'.repeat(1300),profile:Array(14).fill('公'.repeat(300)),excluded:[' '],dialogue},
    async texts=>{encoded=texts;return texts.map(()=>axis)})
  assert.equal(encoded[0].length,1200)
  assert.equal(encoded.length,1+6+11)
  assert.equal(encoded[1],'1'.repeat(160))
  assert.ok(encoded.slice(1).every(text=>text.length===160))
})

test('one current embedding, one deduplicated context batch, bounded TTL and LRU',async()=>{
  let now=0
  const batches=[]
  const vectors=cachedVectors(async texts=>{batches.push(texts);return texts.map(()=>axis)},()=>now)
  await vectors(['a','b','b','c','a'])
  await vectors(['b','a','c'])
  assert.deepEqual(batches,[['a'],['b','c']])
  now=120001
  await vectors(['b'])
  assert.equal(batches.length,3)
  for(let i=0;i<128;i++)await vectors([String(i)])
  await vectors(['b'])
  assert.equal(batches.length,132)
})

test('older replies share one batch without changing ambient scores or displacing live candidates',async()=>{
  const dialogue=Array.from({length:6},(_,i)=>({text:'旁白'+i,speaker:2}))
  const base=await run({dialogue})
  const batches=[]
  const extra=await run({dialogue,earlier:['忽略的旧答','一','二','三'.repeat(250)]},async texts=>{
    batches.push(texts)
    return texts.map(()=>axis)
  })
  assert.deepEqual(batches,[[message.text,...dialogue.map(d=>d.text),'一','二','三'.repeat(160)]])
  assert.deepEqual(extra,base)
  const direct=await run({dialogue:[{speaker:2,text:message.text}],earlier:[message.text]})
  assert.equal(direct.linked,'other')
  assert.equal(direct.earlierIndex,undefined)
})

// Optional integration check. Point both paths at local, read-only model
// and dependency directories. Tests never install or download anything.
const {DSH_TEST_BGE_MODEL_DIR:modelDir,DSH_TEST_BGE_PACKAGES:packages}=process.env
test('local CPU worker reports readiness, expiry and a bounded answer over IPC',
  {skip:!modelDir || !packages,timeout:15000},async t=>{
    const child=fork(new URL('../attention/worker.mjs',import.meta.url),[],{
      execArgv:[],serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],
    })
    t.after(()=>{if(child.connected)child.disconnect()})
    const send=async data=>{
      const done=once(child,'message',{signal:AbortSignal.timeout(8000)})
      child.send(data)
      return (await done)[0]
    }
    assert.deepEqual(await send({modelDir,packages,assets}),{ready:true})
    assert.deepEqual(await send({id:1,expiresAt:0,input:message}),{id:1,error:true})
    assert.deepEqual(await send({id:41,expiresAt:Date.now()-100,input:message}),{id:41,expired:true})
    const result=await send({id:2,expiresAt:Date.now()+5000,input:{...message,text:'好'.repeat(1600)}})
    assert.equal(result.id,2)
    assert.deepEqual(Object.keys(result.result).sort(),['route','score'])
    assert.ok(['skip','gray','reply'].includes(result.result.route))
    assert.ok(result.result.score>=0 && result.result.score<=1)
    assert.deepEqual(await send({id:3,expiresAt:Date.now()+5000,input:{}}),{id:3,error:true})
    const call=(id,text,callScore)=>send({id,expiresAt:Date.now()+5000,input:{...message,name:'',text,callScore}})
    assert.equal((await call(4,'在不',.97)).result.route,'reply')
    assert.equal((await call(5,'在不同的城市',.03)).result.route,'skip')
    assert.equal((await call(6,'在不远处',.23)).result.route,'gray')
    assert.equal((await call(7,'在不',.5)).result.route,'gray')
    assert.deepEqual(await call(8,'在不',1.1),{id:8,error:true})
    const dialogue=[{speaker:1,text:'弟弟在不'},{speaker:0,text:'在的在的[QQ 表情 呲牙] 咋啦，喊我干啥'},
      {speaker:2,text:'今天晚上有比赛吗'}]
    const input={...message,dialogue,text:'没啥 就喊喊你',profile:['爱画漫画']}
    const {result:follow}=await send({id:9,expiresAt:Date.now()+5000,input})
    assert.equal(follow.linked,'self')
    assert.equal(follow.linkedIndex,1)
    const {result:shift}=await send({id:10,expiresAt:Date.now()+5000,input:{
      ...input,text:'小王，你来一下',dialogue:dialogue.slice(0,2),profile:[],
    }})
    assert.equal(shift.linked,undefined)
    assert.equal(shift.route,'skip')
    const busy=['那边有一桌空位','气温回升了','西边出口临时检修','工位旁边放了两盆绿萝','图书馆下午才开门','楼下快递到了']
      .map((text,i)=>({speaker:2+i%5,text}))
    const earlier=['我还以为你有啥好玩的,白跑过来了。','那你猜猜我刚画了啥?','一只会喷火的猫!']
    for(const [id,text,index] of [[11,'那只会喷火的猫后来怎么了？',2],[12,'然后呢',2],[13,'今天天气不错'],[14,'我去吃饭'],[15,'明天有雨']]){
      const {result}=await send({id,expiresAt:Date.now()+5000,input:{...input,dialogue:busy,earlier,text}})
      assert.equal(result.earlierIndex,index,text)
    }
    const {result:another}=await send({id:42,expiresAt:Date.now()+5000,input:{
      ...input,dialogue:busy,publicAnswer:'车票？你去哪里啊？',text:'什么车票？'}})
    assert.equal(another.publicLink,true)
    assert.equal(another.earlierIndex,undefined)
    assert.equal(another.linked,undefined)
    const activeDialogue=[{speaker:1,text:'你在吗'},{speaker:0,text:'在呀，想让我帮忙吗？'}]
    for(const [id,text] of [[43,'没啥 就喊喊你'],[44,'说句语音'],[45,'你猜谁喊你']]){
      const {result}=await send({id,expiresAt:Date.now()+5000,input:{
        ...input,dialogue:activeDialogue,activeExchange:true,text}})
      assert.notEqual(result.route,'skip')
      assert.equal(result.linked,undefined)
    }
    // The listener has no attachment bytes at this point. The same hint
    // can be irrelevant chatter or a requested follow-up to our last turn.
    const exchange=[{speaker:1,text:'我新画了一个角色'},{speaker:0,text:'发来给我看看吧'}]
    let id=16
    for(const text of ['[图片]','[文件]','[视频]']) {
      const sample={...message,name:'小雨',text,profile:['爱画漫画','喜欢摄影']}
      const cold=await send({id:id++,expiresAt:Date.now()+5000,input:sample})
      assert.equal(cold.result.route,'skip',text)
      const follow=await send({id:id++,expiresAt:Date.now()+5000,input:{...sample,dialogue:exchange}})
      assert.equal(follow.result.linked,'self',text)
      assert.equal(follow.result.linkedIndex,1,text)
    }
  })
