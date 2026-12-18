import {build} from 'esbuild'
import assert from 'node:assert/strict'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export * from './scoped-tool.ts';export * from './tools/names.ts';export * from './cleanup.ts'"},
  bundle:true,platform:'node',format:'esm',write:false,
})
const {SessionTools,scopedTool,toolNames,cleanupStack}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const owner={session:{id:'one'}},other={session:{id:'one'}}
const call={agent:owner,signal:new AbortController().signal,callId:'original-1'}
const invoke=(tool,args={})=>({action:'call',tool,arguments:args})
function fixture() {
  const group=new SessionTools()
  let receipt=true,invocations=0,executed=0
  const read=(agent,phase)=>{
    if (agent!==owner) return
    if (phase==='execute') {
      invocations++
      if (!receipt) return
    }
    return {name:agent.session.id}
  }
  const base={title:'测试',description:'说明',parameters:{type:'object',properties:{},additionalProperties:false},denied:'没有授权'}
  group.add(scopedTool(read,{...base,name:toolNames.concerns,guidance:'使用关注工具',execute:(grant,_,exec)=>{
    assert.equal(exec,call)
    executed++
    return grant
  }}))
  group.add(scopedTool(read,{...base,name:toolNames.background,execute:grant=>grant.name}))
  group.add(scopedTool(()=>undefined,{...base,name:toolNames.qq,description:'未授权说明',guidance:'未授权提示',execute:()=>assert.fail()}))
  return {group,revoke:()=>{receipt=false},counts:()=>[invocations,executed]}
}

function setup(group) {
  let attach,detach,registry,removed=0
  const ctx={inject(keys,start){
    assert.deepEqual(keys,['tools'])
    attach=()=>{detach=start({tools:{include(source){registry=source;return ()=>{removed++}}}})}
    return {dispose(){detach()}}
  }}
  const stop=group.mount(ctx)
  return {stop,attach:()=>{attach();return registry},detach:()=>detach(),removed:()=>removed}
}

test('DSH 0.3 registers one stable tool, only scoped discovery, fresh execution checks and revocable handles',async()=>{
  const {group,counts,revoke}=fixture()
  const host=setup(group)
  assert.equal(group.guidance(owner),undefined)
  const registry=host.attach()
  assert.deepEqual(registry.getAll(),[])
  assert.deepEqual(registry.getAll(other),[])
  assert.equal(group.guidance(other),'')
  for(const name of ['companions_background','companions_qq','unrelated','concerns'])
    assert.equal(registry.get(name,owner),undefined)
  const [tool]=registry.getAll(owner)
  assert.deepEqual(registry.getAll(owner).map(t=>t.name),['companions'])
  assert.equal(registry.get('companions',owner),tool)
  assert.match(group.guidance(owner),/使用关注工具/)
  assert.doesNotMatch(group.guidance(owner),/未授权提示/)
  assert.deepEqual(counts(),[0,0])
  await assert.rejects(tool.execute(invoke('concerns'),{...call,agent:other}),/没有授权/)
  await assert.rejects(tool.execute(invoke('concerns'),{...call,signal:AbortSignal.abort()}),{name:'AbortError'})
  assert.deepEqual(counts(),[0,0])
  const {operations}=await tool.execute({action:'list'},call)
  assert.deepEqual(operations.map(o=>o.name),['concerns','background'])
  const info=await tool.execute({action:'describe',tool:'concerns'},call)
  assert.equal(info.description,'说明')
  assert.equal(info.parameters.additionalProperties,false)
  info.parameters.properties.extra={type:'string'}
  await assert.rejects(tool.execute(invoke('concerns',{extra:'value'}),call))
  await assert.rejects(tool.execute({action:'describe',tool:'qq'},call),/授权/)
  await assert.rejects(tool.execute(invoke('qq'),call),/授权/)
  assert.equal(counts()[1],0)
  assert.deepEqual(await tool.execute(invoke('concerns'),call),{name:'one'})
  assert.deepEqual(await tool.execute(invoke('background'),call),{text:'one'})
  assert.equal(counts()[1],1)
  host.detach()
  assert.deepEqual(registry.getAll(owner),[])
  assert.equal(group.guidance(owner),undefined)
  const again=host.attach()
  assert.match(group.guidance(owner),/使用关注工具/)
  await assert.rejects(tool.execute(invoke('concerns'),call),/重新加载/)
  const current=again.get(tool.name,owner)
  revoke()
  for(const args of [{action:'list'},{action:'describe',tool:'concerns'},invoke('concerns')])
    await assert.rejects(current.execute(args,call),/授权/)
  host.stop()
  assert.equal(host.removed(),2)
  assert.deepEqual(again.getAll(owner),[])
})

test('invalid, inherited or nested envelopes never dispatch or silently become discovery',async()=>{
  const {group,counts}=fixture()
  const host=setup(group)
  const entry=host.attach().get('companions',owner)
  for(const raw of [null,[],{}, {action:'list',arguments:{}},{action:'list',tool:'concerns'},
      {action:'describe',tool:'concerns',arguments:{}},{action:'call',tool:'concerns'},
      invoke('companions',invoke('concerns')),invoke('companions_concerns'),invoke('constructor'),invoke('__proto__'),
      invoke('concerns',null), invoke('concerns',[]), {...invoke('concerns'),extra:true},
      Object.create(invoke('concerns')),invoke('concerns',Object.create({x:1}))]){
    await assert.rejects(entry.execute(raw,call))
    assert.equal(entry.isConcurrencySafe(raw),false)
  }
  assert.equal(entry.isConcurrencySafe({action:'list'}),true)
  assert.equal(entry.isConcurrencySafe({action:'describe',tool:'background'}),true)
  assert.equal(entry.isConcurrencySafe(invoke('concerns')),false)
  assert.deepEqual(counts(),[0,0])
  host.stop()
})

test('legacy DSH registers only companions, honours when, and clears the handle on registration failure',async()=>{
  for(const fail of [false,true]) {
    const {group}=fixture()
    const registered=new Map()
    const tools={register(tool,{when}){
      if (fail) throw Error('host unavailable')
      registered.set(tool.name,{tool,when})
      return ()=>registered.delete(tool.name)
    }}
    const ctx={inject(_,start){return {dispose:start({tools})}}}
    if (fail) assert.throws(()=>group.mount(ctx),/host unavailable/)
    else {
      const stop=group.mount(ctx)
      assert.deepEqual([...registered.keys()],['companions'])
      const {tool,when}=registered.get('companions')
      assert.equal(when({agent:owner}),true)
      assert.equal(when({agent:other}),false)
      await assert.rejects(tool.execute(invoke('background'),{...call,agent:other}),/授权/)
      stop()
    }
    assert.equal(registered.size,0)
    assert.equal(group.guidance(owner),undefined)
  }
})
test('a partial host can start without tools and attach them later without duplicate listeners',()=>{
  const {group}=fixture()
  let attach,off,removed=0
  const stop=group.mount({inject(_,bind){
    attach=bind
    assert.equal(bind({}),undefined)
    return {dispose(){off()}}
  }})
  assert.equal(group.guidance(owner),undefined)
  off=attach({tools:{include(){return ()=>{removed++}}}})
  assert.match(group.guidance(owner),/使用关注工具/)
  stop()
  stop()
  assert.equal(attach({tools:{include(){assert.fail('closed registry reattached')}}}),undefined)
  assert.equal(removed,1)
  assert.equal(group.guidance(owner),undefined)
})

test('direct effect disposers are supported and revoked exactly once',()=>{
  const {group}=fixture()
  let removed=0
  const tools={include(){return ()=>{removed++}}}
  const stop=group.mount({inject(_,bind){return bind({tools})}})
  assert.match(group.guidance(owner),/使用关注工具/)
  stop()
  stop()
  assert.equal(removed,1)
  assert.equal(group.guidance(owner),undefined)
})

test('a failed disposer cannot strand remaining resources on a hot unload',()=>{
  const closed=[]
  const cleanup=cleanupStack()
  cleanup.add(()=>closed.push('storage'))
  cleanup.add(()=>{closed.push('network');throw Error('already disconnected')})
  cleanup.add(()=>closed.push('tools'))
  assert.throws(cleanup.close,AggregateError)
  cleanup.close()
  assert.deepEqual(closed,['tools','network','storage'])
})
