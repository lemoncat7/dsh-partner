import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const built=await build({
  entryPoints:[fileURLToPath(new URL('../src/activity-npm.ts',import.meta.url))],
  bundle:true,platform:'node',format:'esm',write:false,
})
const {validNpmSubject,inspectNpm}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
const day='2026-12-15',yesterday='2026-12-16',today='2026-12-17'
const ssh='@demo/dsh-ssh',docs='@demo/dsh-docs',prefix='@demo/dsh-*'
const list=(...names)=>({total:names.length,objects:names.map(name=>({package:{name,description:'PRIVATE'}}))})
const plugin=(name,patch={})=>({name,'dist-tags':{latest:'1.0.0'},description:'PRIVATE',
  versions:{'1.0.0':{dsh:{bundle:{patch:'./plugin.yml'}}}},
  time:{created:'2026-01-01T00:00:00Z',modified:day+'T23:59:59Z','1.0.0':'2026-03-10T00:01:00.123Z'},...patch})
const daily=(name,n,...tail)=>({package:name,start:day,end:[day,yesterday,today][tail.length],
  downloads:[n,...tail].map((downloads,i)=>({day:[day,yesterday,today][i],downloads}))})
const failed={kind:'failed'}
function fixture(t){
  const calls=[],meta=new Map(),stats=new Map()
  let running=0,peak=0
  const state={calls,meta,stats,search:list(ssh,docs),peak:()=>peak}
  t.mock.method(Date,'now',()=>Date.parse(today+'T02:00:00Z'))
  t.mock.method(globalThis,'fetch',async (address,init)=>{
    const url=new URL(address)
    calls.push({url,init})
    peak=Math.max(++running,peak)
    try {
      await tick()
      init.signal.throwIfAborted()
      const page=url.pathname==='/-/v1/search'?state.search:url.host==='registry.npmjs.org'?
        meta.get(decodeURIComponent(url.pathname.slice(1))):stats.get(url.pathname.split('/last-month/')[1])
      if(page instanceof Error)throw page
      if(typeof page==='function')return page(init)
      return page instanceof Response?page:Response.json(page)
    } finally {running--}
  })
  t.after(()=>{
    for(const {url,init} of calls){
      assert.ok(['https://registry.npmjs.org','https://api.npmjs.org'].includes(url.origin))
      assert.equal(init.credentials,'omit')
      assert.equal(init.redirect,'error')
      assert.equal(init.method??'GET','GET')
      assert.deepEqual(Object.keys(init.headers),['accept'])
      assert.ok(init.signal instanceof AbortSignal)
      assert.equal(init.body,undefined)
    }
  })
  const add=(name,n,...tail)=>{meta.set(name,plugin(name));stats.set(name,daily(name,n,...tail))}
  const check=(subject=ssh,fingerprint,signal=new AbortController().signal)=>inspectNpm({subject,fingerprint},signal)
  return Object.assign(state,{add,check})
}

test('public package names, scoped ranges and explicit comma lists are bounded and never interpreted as URLs',async t=>{
  const {calls,check}=fixture(t)
  for(const value of ['a','pkg.test_2-3','@demo','@demo/*',ssh,prefix,ssh+', '+docs,'abc,def,@demo/xyz','x'.repeat(180)])
    assert.equal(validNpmSubject(value),true,value)
  for(const value of [null,{},'', 'a b','a,','a,,b',ssh+','+ssh,ssh+','+prefix,'@demo,*','@demo/','@',
    '/a','a*','@a/b/x','@demo/..','@demo/.','../x','*','https://invalid.example','a%2fb',
    'a:b','test@1','a\n','@demo/*x','@demo/**','a?b','a#b','x'.repeat(181)]){
    assert.equal(validNpmSubject(value),false,String(value))
    assert.deepEqual(await check(value),failed)
  }
  assert.equal(calls.length,0)
})

test('explicit packages count downloads once by actual UTC release day, ignoring modified, future and duplicate publishes',async t=>{
  const f=fixture(t)
  const names=[ssh,docs,'@demo/dsh-web-search','@demo/dsh-partner']
  for(const [i,name] of names.entries())f.add(name,[1113,698,97,441][i])
  f.meta.get(ssh).time={'1.0.0':day+'T00:00:00Z','1.0.1':day+'T23:59:59.999Z','1.1.0':yesterday+'T12:00:00Z'}
  const first=await f.check(names.join(','))
  assert.equal(first.kind,'change')
  assert.match(first.text,/2026-12-15 UTC · 4 包共 2,349 次下载/)
  assert.match(first.text,/发版日（可能含存量更新） 1,113 次\ndsh-ssh 1,113\n/)
  assert.match(first.text,/非发版日（粗估新下载） 1,236 次\ndsh-docs 698、dsh-partner 441、dsh-web-search 97/)
  assert.match(first.text,/不等于独立用户数/)
  assert.match(first.fingerprint,/^npm:2026-12-15:[0-9a-f]{64}$/)
  assert.equal(f.calls.length,8)
  assert.equal(f.peak(),2)
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE|https?:|\.yml/)
  assert.deepEqual(await f.check(names.reverse().join(', '),first.fingerprint),first)
})

test('a scoped search rechecks exact names and DSH declarations and does not count helper packages',async t=>{
  const f=fixture(t)
  const model='@demo/dsh-extra-model',runtime='@demo/dsh-runtime',ui='@demo/dsh-ui'
  f.search=list(ssh,docs,model,ui,runtime,'@demo/other','@demo-other/dsh-ssh','unrelated')
  f.add(ssh,19)
  f.add(docs,7)
  for(const name of [model,ui,runtime])f.meta.set(name,plugin(name,{versions:{'1.0.0':{}}}))
  const report=await f.check(prefix)
  assert.equal(report.kind,'change')
  assert.match(report.text,/2 包共 26 次下载/)
  assert.doesNotMatch(report.text,/model|ui|runtime|other|PRIVATE/)
  assert.equal(f.calls.length,8)
  assert.equal(f.calls[0].url.searchParams.get('text'),'@demo')
  assert.equal(f.calls[0].url.searchParams.get('size'),'250')
  assert.equal(f.calls.filter(c=>c.url.host==='api.npmjs.org').length,2)
  f.add('@demo/other',3)
  const all=await f.check('@demo')
  assert.match(all.text,/3 包共 29 次下载/)
})

test('selects the newest shared closed day despite lag, zero is valid only when explicitly published, and days cannot regress',async t=>{
  const f=fixture(t)
  const pair=docs+','+ssh
  f.add(ssh,0,4,900)
  f.add(docs,9)
  const a=await f.check(pair)
  assert.match(a.text,/2026-12-15 UTC.*9 次/)
  assert.match(a.text,/dsh-ssh 0/)
  f.add(docs,9,7,999)
  const b=await f.check(pair,a.fingerprint)
  assert.match(b.text,/2026-12-16 UTC.*11 次/)
  assert.doesNotMatch(b.text,/900|999/)
  assert.notEqual(a.fingerprint,b.fingerprint)
  f.add(docs,9)
  assert.deepEqual(await f.check(pair,b.fingerprint),failed)
  f.add(docs,9,8)
  const corrected=await f.check(pair,b.fingerprint)
  assert.notEqual(corrected.fingerprint,b.fingerprint)
  assert.match(corrected.text,/12 次/)
})

test('no partial report or baseline overwrite on missing, malformed or unavailable metadata and counts',async t=>{
  const f=fixture(t)
  f.add(ssh,1)
  f.add(docs,2)
  const subject=ssh+','+docs
  const good=await f.check(subject)
  const watch={subject,fingerprint:good.fingerprint}
  for(const bad of [new Error('PRIVATE'),new Response('PRIVATE',{status:429}),new Response('not-json'),
    new Response('[]',{headers:{'content-length':5*1024*1024}}),new Response('x'.repeat(4*1024*1024+1)),
    plugin(ssh),plugin(docs,{private:true}),plugin(docs,{time:{}}),
    plugin(docs,{time:{'1.0.0':'2026-02-30T00:00:00Z'}}),plugin(docs,{time:{'1.0.0':today+'T00:00:00Z'}})]){
    f.meta.set(docs,bad)
    assert.deepEqual(await inspectNpm(watch,new AbortController().signal),failed)
    assert.equal(watch.fingerprint,good.fingerprint)
  }
  f.add(docs,2)
  for(const bad of [daily(ssh,2),daily(docs,-1),daily(docs,null),daily(docs,1.5),daily(docs,Number.MAX_SAFE_INTEGER+1),
    {...daily(docs,1),end:yesterday},{...daily(docs,1),downloads:[]},{...daily(docs,1,2),downloads:[{day:yesterday,downloads:2}]},
    new Response('PRIVATE',{status:404}),new Response('PRIVATE',{status:503})]){
    f.stats.set(docs,bad)
    assert.deepEqual(await inspectNpm(watch,new AbortController().signal),failed)
  }
  f.add(docs,2)
  assert.deepEqual(await f.check(subject,good.fingerprint),good)
})

test('concurrent requests share a bounded sweep and cancellation stops without a partial snapshot',async t=>{
  const f=fixture(t)
  f.add(ssh,3)
  f.add(docs,4)
  const a=await Promise.all(Array.from({length:20},()=>f.check(prefix)))
  assert.equal(a[0].kind,'change')
  assert.ok(a.every(r=>r.fingerprint===a[0].fingerprint))
  assert.equal(f.calls.length,5)
  assert.equal(f.peak(),2)
  const stop=new AbortController()
  stop.abort()
  assert.deepEqual(await f.check(ssh,undefined,stop.signal),failed)
  assert.equal(f.calls.length,5)
  const timeout=new AbortController(),original=AbortSignal.timeout
  t.mock.method(AbortSignal,'timeout',ms=>ms===8000?timeout.signal:original(ms))
  f.meta.set(ssh,({signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
    setImmediate(()=>timeout.abort(new DOMException('deadline','TimeoutError')))
  }))
  assert.deepEqual(await f.check(ssh),failed)
  assert.equal(f.calls.length,6)
})

test('incomplete directories, repeated names, invalid package names and empty scopes never look like a zero-download day',async t=>{
  const f=fixture(t)
  for(const page of [list(),list('@other/example'),list(ssh,ssh),list('@demo/dsh-evil?ref'),
      {...list(ssh),total:2},list(...Array.from({length:21},(_,i)=>'@demo/dsh-'+i))]){
    f.search=page
    assert.deepEqual(await f.check(prefix),failed)
  }
  assert.equal(f.calls.length,6)
})
