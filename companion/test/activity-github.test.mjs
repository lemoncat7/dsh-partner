import assert from 'node:assert/strict'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const built=await build({
  entryPoints:[fileURLToPath(new URL('../src/activity-github.ts',import.meta.url))],
  bundle:true,platform:'node',format:'esm',write:false,
})
const {validIssueSubject,inspectIssues}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))

const host='https://api.github.com',repo='user/dsh-demo',prefix='user/dsh-*'
const at=n=>'2026-01-01T00:00:'+String(n).padStart(2,'0')+'Z'
const item=(number,patch={})=>({id:200+number,number,state:'open',comments:0,created_at:at(1),updated_at:at(2),
  title:'PRIVATE_TITLE',body:'PRIVATE_BODY',user:{login:'PRIVATE_USER'},...patch})
const comment=(id,number,patch={})=>({id,issue_url:host+'/repos/User/DSH-Demo/issues/'+number,
  body:'PRIVATE_COMMENT',created_at:at(1),updated_at:at(2),...patch})
const project=(id,name)=>({id,name,full_name:'USER/'+name,private:false,description:'PRIVATE_DESC'})
const pull_request={merged_at:null}
const next='<https://invalid.example/should-not-be-followed>; rel="next"'
const page=(rows,etag='"one"',date=10,link)=>Response.json(rows,{headers:{
  etag,date:new Date(at(date)).toUTCString(),...(link&&{link}),
}})
const cached=()=>new Response(null,{status:304,headers:{date:new Date(at(20)).toUTCString()}})
const failure=/^Error: GitHub 公开动态读取未完成。$/
function fixture(t){
  const calls=[],responses=[]
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    calls.push({url:new URL(url),init})
    const res=responses.shift()
    if(res instanceof Error)throw res
    if(!res)throw Error('unexpected request')
    return typeof res==='function'?res():res
  })
  const check=(github,subject=repo,signal=new AbortController().signal)=>inspectIssues({subject,github},signal)
  const send=(...queue)=>responses.push(...queue)
  t.after(()=>{
    assert.equal(responses.length,0)
    for(const {url,init} of calls){
      assert.equal(url.origin,host)
      assert.equal(url.searchParams.get('per_page'),'100')
      assert.equal(init.method??'GET','GET')
      assert.equal(init.credentials,'omit')
      assert.equal(init.redirect,'error')
      assert.equal(init.body,undefined)
      assert.ok(init.signal instanceof AbortSignal)
      assert.ok(Object.keys(init.headers).every(key=>['accept','user-agent','if-none-match'].includes(key)))
    }
  })
  return {calls,send,check}
}

test('a GitHub watch takes one repository or a nonempty prefix within an owner',async t=>{
  const {check,calls}=fixture(t)
  for(const value of [repo,prefix,'org-5/.github','Owner/dsh_kit.*','u/r','a'.repeat(39)+'/'+'b'.repeat(100)])
    assert.equal(validIssueSubject(value),true,value)
  for(const value of [null,2,'','org','-owner/repo','a-/r','u/','u/*','u/*x','u/x**','u/x*/x','u/.','u/..','u/..*',
    'u/r?i','u/repo#','u/é','u/a b','u/b\n','u/x%2fy','https://github.com/a/b','x'.repeat(40)+'/r','a/'+'x'.repeat(101)]){
    assert.equal(validIssueSubject(value),false,String(value))
    await assert.rejects(check(undefined,value),failure)
  }
  assert.equal(calls.length,0)
})

test('first sample is silent and metadata only, repeated samples revalidate all relevant feeds',async t=>{
  const {check,send,calls}=fixture(t)
  const issues=[item(9,{comments:1}),item(3,{pull_request}),item(1,{state:'closed'})]
  send(page(issues,'W/"issues"'),page([comment(15,9)],'"comments"'),page([],'"reviews"'))
  const first=await check(undefined,repo.toUpperCase())
  assert.equal(first.kind,'issues')
  assert.equal(first.github.subject,repo)
  assert.equal(first.github.at,Date.parse(at(10)))
  assert.match(first.text,/1 个公开仓库.*Issue 1 个.*PR 1 个/)
  assert.equal(first.update,undefined)
  assert.doesNotMatch(JSON.stringify(first),/PRIVATE|https:|issue_url/)
  assert.deepEqual(calls.map(c=>c.url.pathname),['issues','issues/comments','pulls/comments'].map(s=>'/repos/'+repo+'/'+s))
  assert.equal(calls[0].url.searchParams.get('state'),'all')
  for(const c of calls){
    assert.equal(c.url.searchParams.get('sort'),'updated')
    assert.equal(c.url.searchParams.get('direction'),'desc')
  }
  send(cached(),cached(),cached())
  const repeated=await check(first.github)
  assert.equal(repeated.update,undefined)
  assert.equal(repeated.github.at,Date.parse(at(20)))
  assert.deepEqual(repeated.github.projects,first.github.projects)
  assert.deepEqual(calls.slice(3).map(c=>c.init.headers['if-none-match']),['W/"issues"','"comments"','"reviews"'])
})

test('prefix discovery is paged and keeps looking for new projects without replaying history',async t=>{
  const {check,send,calls}=fixture(t)
  send(page([project(1,'unrelated')],'"dir1"',10,next),page([],'"dir2"'))
  const a=await check(undefined,prefix)
  assert.match(a.text,/暂未找到/)
  assert.doesNotMatch(JSON.stringify(a),/unrelated|PRIVATE/)
  assert.equal(calls.length,2)
  assert.equal(calls[0].url.pathname,'/users/user/repos')
  assert.equal(calls[1].url.searchParams.get('page'),'2')
  send(cached(),page([project(2,'DSH-Future'),project(3,'dshy')]),page([item(1),item(2,{created_at:at(12),updated_at:at(12)})]))
  const b=await check(a.github,prefix)
  assert.equal(b.update,'user/dsh-future Issue #2 新建。')
  assert.equal(calls[4].url.pathname,'/repos/user/dsh-future/issues')
  assert.equal(calls.length,5)
  send(cached(),cached(),cached())
  assert.equal((await check(b.github,prefix)).update,undefined)
  assert.deepEqual(calls.slice(2,5).map(c=>c.init.headers['if-none-match']),['"dir1"','"dir2"',undefined])
  send(page([item(10)]))
  assert.equal((await check(b.github,'user/new')).update,undefined)
  assert.equal(calls.at(-1).init.headers['if-none-match'],undefined)
})

test('state changes, PR merges and conversation comments are grouped per item',async t=>{
  const {check,send}=fixture(t)
  send(page([item(1),item(2,{state:'closed'}),item(3,{pull_request}),item(4)]),page([]))
  const a=await check()
  const changed=[item(1,{state:'closed',comments:1,updated_at:at(14)}),item(2,{updated_at:at(13)}),
    item(3,{state:'closed',pull_request:{merged_at:at(12)},updated_at:at(12)}),item(4,{updated_at:at(11)})]
  send(page(changed),page([comment(11,1,{created_at:at(14),updated_at:at(14)})]),page([]))
  const b=await check(a.github)
  assert.equal(b.update,'user/dsh-demo Issue #1 新增评论、已关闭；user/dsh-demo Issue #2 已重新打开；user/dsh-demo PR #3 已合并；user/dsh-demo Issue #4 有更新。')
  assert.doesNotMatch(JSON.stringify(b),/PRIVATE|http/)
  send(page([item(1,{state:'closed',updated_at:at(15)}),...changed.slice(1)]),cached())
  assert.equal((await check(b.github)).update,'user/dsh-demo Issue #1 评论减少。')
})

test('a 304 on issues still detects comment edits and PR line comments once',async t=>{
  const {check,send}=fixture(t)
  send(page([item(1,{comments:1}),item(2,{pull_request})]),page([comment(9,1)]),page([]))
  const a=await check()
  const review={id:9,pull_request_url:host+'/repos/'+repo+'/pulls/2',created_at:at(13),updated_at:at(13)}
  send(cached(),page([comment(9,1,{updated_at:at(12)})]),page([review]))
  const b=await check(a.github)
  assert.equal(b.update,'user/dsh-demo PR #2 新增行内评论；user/dsh-demo Issue #1 编辑了评论。')
  send(cached(),cached(),page([{...review,updated_at:at(21)}]))
  const c=await check(b.github)
  assert.equal(c.update,'user/dsh-demo PR #2 编辑了行内评论。')
  send(cached(),cached(),cached())
  assert.equal((await check(c.github)).update,undefined)
})

test('reordered pages, new ETags and old backfill are quiet, many actual changes are bounded',async t=>{
  const {check,send,calls}=fixture(t)
  const rows=Array.from({length:100},(_,i)=>item(i+1))
  send(page(rows),page([item(101)]))
  const first=await check()
  assert.equal(calls[1].url.searchParams.get('page'),'2')
  send(page([item(101),item(102)],'"a"',11,next),page(rows.slice().reverse(),'"b"',11,'<a>; rel="prev"'))
  const second=await check(first.github)
  assert.equal(second.update,undefined)
  send(page(rows.map((_,i)=>item(i+1,{updated_at:at(i?12:15)})),'Rejected-Tag'),page([]))
  const third=await check(second.github)
  assert.ok(third.update.length<=320)
  assert.match(third.update,/^user\/dsh-demo Issue #1 有更新；.*另有 \d+ 项变化。$/)
  assert.equal(third.github.projects[0].issues[0].etag,undefined)
})

test('invalid metadata, partial pages, stale reads and provider errors cannot advance the snapshot',async t=>{
  const {check,send}=fixture(t)
  send(page([item(1,{comments:1})]),page([comment(1,1)]))
  const a=await check(),snapshot=structuredClone(a.github)
  for(const queue of [
    [new Error('PRIVATE')],[new Response('PRIVATE',{status:403})],[new Response('PRIVATE',{status:429})],
    [new Response('not-json')],[new Response('[]',{headers:{'content-length':4*1024*1024}})],
    [new Response('x'.repeat(3*1024*1024+1))],[page({})],[page(Array(101).fill(item(1)))],
    [page([item(1,{updated_at:at(1)})])],[page([item(1,{state:'unknown'})])],[page([item(1,{comments:-1})])],
    [page([item(1,{updated_at:'2026-02-30T00:00:02Z'})])],[page([item(1,{id:0})])],
    [page([item(1)],'"first"',10,'bad link')],[page([item(1)],'"first"',10,next),page([item(1)])],
    [page([item(1)],'"first"',10,next),new Response('PRIVATE',{status:502})],
    [cached(),page([comment(3,2)])],[cached(),page([comment(1,1,{issue_url:host+'/repos/user/other/issues/1'})])],
    [cached(),page([comment(1,1,{issue_url:host+'/repos/'+repo+'/issues/1?bad'})])],
    [page([item(1,{pull_request})]),page([comment(1,1)])],
  ]){
    send(...queue)
    await assert.rejects(check(a.github),failure)
    assert.deepEqual(a.github,snapshot)
  }
  send(cached())
  await assert.rejects(check(),failure)
  for(const row of [{...project(1,'dsh-a'),private:true},{...project(1,'dsh-a'),full_name:'else/dsh-a'},project(1,'dsh-../x')]){
    send(page([row]))
    await assert.rejects(check(undefined,prefix),failure)
  }
})

test('requests are capped per endpoint and per sweep, abort is preserved before or during a read',async t=>{
  const {check,send,calls}=fixture(t)
  const controller=new AbortController()
  const abort=new Error('stop')
  controller.abort(abort)
  await assert.rejects(check(undefined,repo,controller.signal),e=>e===abort)
  assert.equal(calls.length,0)
  const mid=new AbortController()
  send(()=>{mid.abort(abort);return page([])})
  await assert.rejects(check(undefined,repo,mid.signal),e=>e===abort)
  send(...Array.from({length:4},(_,i)=>page([item(i+1)],'"page"',10,next)))
  await assert.rejects(check(),failure)
  assert.equal(calls.length,5)
  send(page(Array.from({length:26},(_,i)=>project(i+1,'dsh-'+i))),...Array.from({length:25},()=>page([])))
  await assert.rejects(check(undefined,prefix),failure)
  assert.equal(calls.length,5+26)
})
