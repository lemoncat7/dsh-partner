import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = new URL('../src/anima-runtime.ts',import.meta.url)
const result = await build({
  entryPoints:[fileURLToPath(entry)], bundle:true, write:false, platform:'node', format:'esm',
  define:{'import.meta.url':JSON.stringify(entry.href)},
})
const {AnimaRuntime} = await import(
  'data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))

function fixture(send) {
  const runtime = new AnimaRuntime('unused','private-namespace')
  runtime.active = {commit:'1'.repeat(40)}
  runtime.pipe = {send,close(){}}
  return runtime
}

test('concurrent groups share one unscoped SDK request per revision, never private guidance', async () => {
  const calls = []
  const runtime = fixture(async data=>{
    calls.push(data)
    return data.op==='prepare'
      ? {ok:true,turn:'private',context:{},guidance:'private additions'}
      : {ok:true,guidance:'public '+calls.length}
  })
  const turn = await runtime.prepare('private-id',{input:'private message'})
  const group = Array.from({length:100},()=>runtime.publicGuidance())
  assert.equal(runtime.running,1)
  assert.deepEqual(await Promise.all(group),Array(100).fill('public 2'))
  assert.equal(await runtime.publicGuidance(),'public 2')
  assert.equal(runtime.running,0)
  assert.equal(runtime.turns.get(turn.turn),'private-id')
  await runtime.finish(turn)
  assert.deepEqual(calls.slice(1),[
    {op:'public-guidance'},
    {op:'abort',id:'private-id',namespace:'private-namespace',turn:'private'},
  ])
  runtime.active = {commit:'2'.repeat(40)}
  assert.equal(await runtime.publicGuidance(),'public 4')
  runtime.close()
  assert.equal(await runtime.publicGuidance(),'')
  assert.equal(runtime.guidance,undefined)
})

test('group state is coalesced per character and invalidated by SDK changes even on abort',async t=>{
  t.mock.timers.enable({apis:['Date']})
  const reads=[]
  const runtime=fixture(async req=>{
    if(req.op==='prepare')return {ok:true,turn:'t',guidance:'private',context:{}}
    if(req.op!=='public-state')return {ok:true}
    reads.push(req)
    return {ok:true,state:req.id==='a'?'energized':'subdued',note:'private',axes:{trust:.7}}
  })
  const group=()=>runtime.publicState('a')
  assert.deepEqual(await Promise.all(Array.from({length:60},group)),Array(60).fill('energized'))
  assert.deepEqual(reads,[{op:'public-state',namespace:'private-namespace',id:'a'}])
  assert.equal(await runtime.publicState('b'),'subdued')
  t.mock.timers.tick(179_999)
  assert.equal(await group(),'energized')
  assert.equal(reads.length,2)
  t.mock.timers.tick(1)
  await group()
  assert.equal(reads.length,3)
  const first=await runtime.prepare('a',{emotion:false})
  await runtime.finish(first)
  await group()
  assert.equal(reads.length,4)
  const next=await runtime.prepare('a',{emotion:true})
  await group()
  await runtime.finish(next,{reply:'private'})
  await group()
  assert.equal(reads.length,6)
  runtime.active={commit:'2'.repeat(40)}
  await group()
  assert.equal(reads.length,7)
  await runtime.remove('a')
  assert.equal(await group(),undefined)
  runtime.close()
  assert.equal(await runtime.publicState('b'),undefined)
  assert.equal(reads.length,7)
})

test('public state rejects unknown values, backs off, and drops revoked pending reads',async t=>{
  t.mock.timers.enable({apis:['Date']})
  const pending=Promise.withResolvers()
  let reads=0
  const runtime=fixture(async req=>{
    if(req.op==='delete')return {ok:true}
    if(++reads===1)throw Error('unavailable')
    if(reads===2)return {ok:true,state:'private content'}
    return pending.promise
  })
  runtime.problem='private warning'
  for(let i=1;i<=2;i++) {
    assert.equal(await runtime.publicState('a'),undefined)
    t.mock.timers.tick(59_999)
    assert.equal(await runtime.publicState('a'),undefined)
    assert.equal(reads,i)
    t.mock.timers.tick(1)
  }
  assert.equal(runtime.problem,'private warning')
  const revoked=runtime.publicState('a')
  await runtime.remove('a')
  const closing=runtime.publicState('b')
  runtime.close()
  pending.resolve({ok:true,state:'steady'})
  assert.deepEqual(await Promise.all([revoked,closing]),[undefined,undefined])
})

test('unavailable guidance backs off without changing the private runtime error', async t=>{
  t.mock.timers.enable({apis:['Date']})
  let calls = 0
  const runtime = fixture(async ()=>{
    if (++calls===1) throw Error('offline')
    if (calls===2) return {ok:false,error:'invalid'}
    if (calls===3) return {ok:true,guidance:' '}
    return {ok:true,guidance:'ready'}
  })
  runtime.problem = 'private error'
  for (let i=1;i<=3;i++) {
    assert.equal(await runtime.publicGuidance(),'')
    t.mock.timers.tick(59_999)
    assert.equal(await runtime.publicGuidance(),'')
    assert.equal(calls,i)
    t.mock.timers.tick(1)
  }
  assert.equal(await runtime.publicGuidance(),'ready')
  assert.equal(runtime.problem,'private error')
  assert.equal(runtime.running,0)
  runtime.close()
})

test('uninstalled, installing or closed runtimes never return stale public guidance', async ()=>{
  const pending = Promise.withResolvers()
  const runtime = fixture(()=>pending.promise)
  const active = runtime.active
  runtime.active = undefined
  assert.equal(await runtime.publicGuidance(),'')
  runtime.active = active
  runtime.installing = true
  assert.equal(await runtime.publicGuidance(),'')
  runtime.installing = false
  const result = runtime.publicGuidance()
  runtime.close()
  pending.resolve({ok:true,guidance:'old revision'})
  assert.equal(await result,'')
  assert.equal(runtime.guidance,undefined)
})

test('trial instructions stay out of shared guidance and never create a prepared turn',async()=>{
  const calls=[]
  const rt=fixture(async data=>{
    calls.push(data)
    return {ok:true,guidance:data.replyInstructions||'default'}
  })
  assert.equal(await rt.publicGuidance(),'default')
  for(const draft of ['A','B','A'])assert.equal(await rt.trialGuidance(draft),draft)
  assert.equal(await rt.trialGuidance(),'default')
  assert.equal(await rt.publicGuidance(),'default')
  assert.deepEqual(calls,[{op:'public-guidance'},...['A','B','A'].map(replyInstructions=>({op:'trial-guidance',replyInstructions}))])
  assert.equal(rt.turns.size,0)
  rt.close()
})
