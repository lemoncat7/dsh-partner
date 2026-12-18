import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:[
    "export {planCall,WorkSchedule} from './work-schedule.ts'",
    "export {backgroundTool} from './tools/background.ts'",
  ].join('\n')},
  bundle:true,platform:'node',format:'esm',packages:'external',write:false,
})
const {planCall,WorkSchedule,backgroundTool}=await import('data:text/javascript;base64,'+
  Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const caller={agent:{},signal:AbortSignal.timeout(30000)}
const short={name:'forecast',args:{day:2}}
const raw='整理明天的天气，附降雨量。'

test('PTC entry, host-scoped actions and metadata do not consume slots even after delegation',()=>{
  const call=(tool,args={})=>({name:'companions',args:{action:'call',tool,arguments:args}})
  for (const task of [{name:'run_code',args:{}},{name:'companions',args:{action:'list'}},
    {name:'companions',args:{action:'describe',tool:'qq'}},...['reflect','voice','concerns','background'].map(tool=>call(tool))])
    assert.equal(planCall(task,true,3),'parent')
  for(const tool of ['bilibili','qq']){
    for(const action of ['list','describe'])assert.equal(planCall(call(tool,{action}),false,2),'parent')
    assert.equal(planCall(call(tool,{action:'call'}),false,2),'background')
    assert.equal(planCall(call(tool,{action:'call'}),false,1),'foreground')
    assert.equal(planCall(call(tool,{action:'call'}),true,0),'background')
    assert.equal(planCall({name:tool,args:{action:'list'}},false,2),'background')
  }
})
test('service preflight only runs on transfer and never queues a rejected call',()=>{
  const service={action:'call',tool:'qq',arguments:{action:'call',operation:'get_qzone_feeds'}}
  const checks=[]
  let allowed=false
  const work=new WorkSchedule(args=>{checks.push(args);return allowed})
  assert.equal(work.reserve(1,'companions',service),'foreground')
  assert.equal(work.reserve(2,'companions',service),'foreground')
  assert.equal(work.reserve(3,'companions',{action:'describe',tool:'qq'}),'parent')
  assert.deepEqual(checks,[])
  assert.equal(work.reserve(4,'companions',service),'denied')
  assert.equal(work.queued,false)
  assert.deepEqual(checks,[service])
  allowed=true
  assert.equal(work.reserve(5,'companions',service),'background')
  assert.deepEqual(checks,[service,service])
  assert.deepEqual(work.pending,[{name:'companions',args:service}])
  assert.equal(work.completed.length,2)
})
test('known long operations queue immediately while unfamiliar commands remain ordinary',()=>{
  for(const name of ['generate_image','generate_video','generate_music','edit_image','render_video','deep_research'])
    assert.equal(planCall({name,args:{}},false,0),'background')
  assert.equal(planCall({name:'exec_command',args:{cmd:'npm run build'}},false,0),'background')
  assert.equal(planCall({name:'bash',args:{command:'echo build'}},false,0),'foreground')
})
test('one reservation per real operation with reverse, late or duplicate receipts',()=>{
  const work=new WorkSchedule()
  for(let i=0;i<6;i++)assert.equal(work.reserve(i,short.name,{day:i}),i<2?'foreground':'background')
  work.record(1,[{type:'text',text:'bad'}],true)
  work.record(0,[{type:'text',text:'first'}],false)
  work.record(0,[{type:'text',text:'duplicate'}],false)
  work.record(4,[{type:'text',text:'not run'}],true)
  assert.deepEqual(work.completed.map(item=>[item.result,item.isError]),[['first',false],['bad',true]])
  assert.deepEqual(work.pending.map(item=>item.args.day),[2,3,4,5])
})
test('a slow operation queues the rest of the batch without spending earlier slots',()=>{
  const work=new WorkSchedule()
  assert.equal(work.reserve(0,'generate_image',{}),'background')
  assert.equal(work.reserve(1,'run_code',{}),'parent')
  assert.equal(work.reserve(2,short.name,short.args),'background')
  assert.equal(work.completed.length,0)
  assert.equal(work.pending.length,2)
  assert.equal(new WorkSchedule().queued,false)
})
test('a missing callback still counts as an attempt and receipt excerpts stay bounded',()=>{
  const work=new WorkSchedule()
  work.reserve(0,'get',{})
  work.reserve(1,'get',{})
  work.record(1,[{type:'text',text:'a'.repeat(5000)}],false)
  assert.match(work.completed[0].result,/未收到/)
  assert.equal(work.completed[1].result.length,4000)
  assert.equal(work.reserve(2,'get',{}),'background')
})
test('explicit delegation is a real foreground tool, registered only once, not proof of acceptance',async()=>{
  const schedule=new WorkSchedule()
  const tool=backgroundTool(()=>({schedule,prompt:raw,valid:()=>true}))
  const draft='我去看看，等我的消息。'
  const note=await tool.execute({task:raw,ack:draft},caller)
  assert.match(note,/后台尚未启动/)
  assert.equal(schedule.queued,true)
  await assert.rejects(tool.execute({task:'另一件事'},caller))
  assert.equal(schedule.reserve(0,short.name,short.args),'background')
  const batch=schedule.take('请求')
  assert.equal(batch.ack,draft)
  assert.ok(batch.prompt.endsWith(raw))
  assert.equal(schedule.queued,false)
})
test('invalid, stale and revoked grants do not register or send a task',async()=>{
  const schedule=new WorkSchedule()
  for(const grant of [undefined,{schedule,valid:()=>false},{schedule,valid:()=>true}]) {
    const tool=backgroundTool(()=>grant)
    await assert.rejects(tool.execute({task:grant?.valid()?' ':raw,ack:'马上做。'},caller))
    await assert.rejects(tool.execute({task:raw},{...caller,signal:AbortSignal.abort()}))
    assert.equal(schedule.queued,false)
  }
})

test('handoff reviews distinguish missing instructions from protected material, including late receipts',async()=>{
  const work=new WorkSchedule()
  const sample='password=fixture-only'
  assert.match(work.review('  ').reason,/缺少任务说明/)
  const reason=work.review(sample).reason
  assert.match(reason,/后台未启动.*疑似凭据/)
  assert.doesNotMatch(reason,/缺少|fixture-only/)
  work.reserve(1,'forecast',{})
  work.reserve(2,'forecast',{})
  work.reserve(3,'forecast',{})
  assert.equal(work.review(raw).reason,undefined)
  work.record(1,[{type:'text',text:sample}],false)
  assert.equal(work.review(raw).reason,reason)
  for(const name of ['forecast','generate_image']){
    const batch=new WorkSchedule()
    batch.reserve(1,name,{text:sample})
    assert.equal(batch.review(raw).reason,reason)
  }
  const schedule=new WorkSchedule()
  const tool=backgroundTool(()=>({schedule,prompt:raw,valid:()=>true}))
  assert.equal(await tool.execute({task:sample},caller),reason)
  assert.equal(schedule.review(raw).reason,reason)
})

test('sealing consumes one batch, captures late results, and detaches mutable host arguments',()=>{
  const schedule=new WorkSchedule()
  const args={day:3}
  schedule.reserve(1,'forecast',{})
  schedule.reserve(2,'forecast',{})
  schedule.reserve(3,'forecast',args)
  assert.equal(schedule.review(raw).code,'COMPANION_HANDOFF_PENDING')
  schedule.record(2,[{type:'text',text:'done'}],false)
  const batch=schedule.take(raw)
  args.day=4
  assert.equal(batch.ok,true)
  assert.equal(batch.pending[0].args.day,3)
  assert.equal(batch.completed[1].result,'done')
  assert.throws(()=>schedule.take(raw))
  assert.throws(()=>schedule.delegate({task:raw}))
  assert.equal(schedule.reserve(4,'forecast',{}),'denied')
})

test('a late private result blocks the entire batch, even after an explicit delegation',()=>{
  const work=new WorkSchedule()
  work.reserve(1,'forecast',{})
  work.delegate({task:raw,ack:'别提前说这句'})
  assert.equal(work.review(raw).reason,undefined)
  work.record(1,[{type:'text',text:'password=fixture-only'}],false)
  const batch=work.take(raw)
  assert.equal(batch.ok,false)
  assert.match(batch.reason,/疑似凭据/)
  assert.deepEqual(Object.keys(batch),['ok','reason'])
  assert.throws(()=>work.take(raw))
})

test('a growing parallel batch is not fully serialized on every additional reservation',()=>{
  let reads=0
  const work=new WorkSchedule()
  for(let i=0;i<120;i++){
    work.reserve(i,'generate_image',{get count(){reads++;return i}})
    work.review(raw)
  }
  assert.equal(reads,120)
  assert.equal(work.take(raw).pending.length,120)
  assert.equal(reads,240)
})

test('long work is detected at command positions, not inside quoted data or comments',()=>{
  const route=command=>planCall({name:'bash',args:{command}},false,0)
  for(const c of ['echo "a; npm run build"','echo "hello && sleep 1"','echo weather # x; make','echo npm test'])
    assert.equal(route(c),'foreground',c)
  for(const c of ['cd app && npm run build','FOO=2 /usr/bin/make','pnpm test','echo hello\npytest'])
    assert.equal(route(c),'background',c)
})
