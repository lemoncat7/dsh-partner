import {build} from 'esbuild'
import assert from 'node:assert/strict'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export * from './scoped-tool.ts';export * from './tools/names.ts';export * from './cleanup.ts'"},
  bundle:true,platform:'node',format:'esm',write:false,
})
const {SessionTools,scopedTool,toolNames,parentTools,cleanupStack}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const owner={session:{id:'one'}},other={session:{id:'one'}}
const call={agent:owner,signal:new AbortController().signal}
function fixture() {
  const group=new SessionTools()
  let receipt=true,invocations=0,declarations=0
  const read=(agent,phase)=>{
    if (agent!==owner) return
    if (phase==='execute') {
      invocations++
      if (!receipt) return
    } else declarations++
    return {name:agent.session.id}
  }
  const base={title:'测试',description:'测试',parameters:{type:'object',properties:{}},denied:'没有授权'}
  group.add(scopedTool(read,{...base,name:toolNames.concerns,guidance:'使用关注工具',output:'object',execute:grant=>grant}))
  group.add(scopedTool(read,{...base,name:toolNames.background,output:'string',execute:grant=>grant.name}))
  return {group,revoke:()=>{receipt=false},counts:()=>[declarations,invocations]}
}

test('one DSH 0.3 source owns declarations and prompt hints, with fresh execution checks and revocable handles',async()=>{
  const {group,counts,revoke}=fixture()
  let attach,detach,registry,removed=0
  const ctx={inject(keys,start){
    assert.deepEqual(keys,['tools'])
    attach=()=>{detach=start({tools:{include(source){registry=source;return ()=>{removed++}}}})}
    return {dispose(){detach()}}
  }}
  const stop=group.mount(ctx)
  assert.equal(group.guidance(owner),undefined)
  attach()
  assert.deepEqual(registry.getAll(),[])
  assert.deepEqual(registry.getAll(other),[])
  assert.equal(group.guidance(other),'')
  assert.equal(registry.get(toolNames.concerns,other),undefined)
  assert.equal(registry.get('unrelated',owner),undefined)
  const [tool,bg]=registry.getAll(owner)
  assert.deepEqual([tool.name,bg.name],['companions_concerns','companions_background'])
  assert.equal(registry.get(tool.name,owner),tool)
  assert.equal(group.guidance(owner),'使用关注工具')
  assert.deepEqual(counts(),[4,0])
  await assert.rejects(tool.execute({},{...call,agent:other}),/没有授权/)
  await assert.rejects(tool.execute({},{...call,signal:AbortSignal.abort()}),{name:'AbortError'})
  assert.deepEqual(counts(),[4,0])
  assert.deepEqual(await tool.execute({},call),{name:'one'})
  assert.equal((await bg.execute({},call)),'one')
  assert.deepEqual(counts(),[4,2])
  const stale=registry
  detach()
  assert.deepEqual(stale.getAll(owner),[])
  assert.equal(group.guidance(owner),undefined)
  attach()
  assert.equal(group.guidance(owner),'使用关注工具')
  await assert.rejects(tool.execute({},call),/重新加载/)
  const current=registry.get(tool.name,owner)
  revoke()
  await assert.rejects(current.execute({},call),/没有授权/)
  stop()
  assert.equal(removed,2)
  assert.deepEqual(registry.getAll(owner),[])
  assert.equal(group.guidance(owner),undefined)
})

test('legacy DSH uses per-tool when, removes both registrations, and rolls back failed registration',async()=>{
  for(const fail of [false,true]) {
    const {group}=fixture()
    const registered=new Map()
    const tools={register(tool,{when}){
      if (fail && registered.size) throw Error('host unavailable')
      registered.set(tool.name,{tool,when})
      return ()=>registered.delete(tool.name)
    }}
    const ctx={inject(_,start){return {dispose:start({tools})}}}
    if (fail) assert.throws(()=>group.mount(ctx),/host unavailable/)
    else {
      const stop=group.mount(ctx)
      assert.equal(registered.size,2)
      for(const {tool,when} of registered.values()){
        assert.equal(when({agent:owner}),true)
        assert.equal(when({agent:other}),false)
        await assert.rejects(tool.execute({},{...call,agent:other}),/没有授权/)
      }
      stop()
    }
    assert.equal(registered.size,0)
    assert.equal(group.guidance(owner),undefined)
  }
})

test('one parent-only tool policy is shared by foreground accounting and child dispatch',()=>{
  assert.deepEqual(new Set(Object.values(toolNames)),new Set([
    'companions_reflect','companions_background','companions_concerns','companions_qq',
    'companions_bilibili','companions_voice_reply',
  ]))
  assert.deepEqual([...parentTools].sort(),['companions_background','companions_concerns','companions_reflect','companions_voice_reply'])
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
  assert.equal(group.guidance(owner),'使用关注工具')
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
  assert.equal(group.guidance(owner),'使用关注工具')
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
