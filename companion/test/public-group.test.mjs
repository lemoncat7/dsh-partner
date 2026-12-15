import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../dist/index.js'

test('public room opens directly, survives restarts and refreshes membership without leaking identities',async t=>{
  const path=await mkdtemp(join(tmpdir(),'group-direct-'))
  const workspace={id:'test',path,title:'相伴',sessionIds:['unrelated'],async setTitle(name){this.title=name}}
  const archivedSessionIds=[],titles=[]
  let release,handler,failed=false
  const mount=async()=>{
    const effects=[]
    const ctx={
      workspaceRegistry:{get:()=>workspace,create:async()=>workspace,archivedSessionIds},
      inject(_,setup){setup(ctx)},effect(fn){effects.push(fn())},on(){return ()=>{}},
      systemPrompt:{section(){return ()=>{}}},
      get(key){if(key==='webServer')return {register(route){handler=route.handler;return ()=>{}}}},
      sessionController:{
        async create({sessionId}){
          await new Promise(resolve=>setTimeout(resolve,10))
          workspace.sessionIds.push(sessionId)
          return {sessionId}
        },
        async rename({sessionId,title}){
          if(failed)throw Error('simulated failure')
          titles.push({sessionId,title})
        },
      },
    }
    apply(ctx,{workspacePath:path})
    const stops=await Promise.all(effects)
    release=()=>stops.reverse().forEach(stop=>stop?.())
  }
  t.after(async()=>{release?.();await rm(path,{recursive:true,force:true})})
  async function call(action,body,expected=200,kind='owner'){
    const request=Object.assign(Readable.from(body?[JSON.stringify(body)]:[]),{
      method:body?'POST':'GET',url:'/api/companions/v1/'+action,
      headers:{'x-dsh-companions-request':'1','content-type':'application/json'},
    })
    let result,status
    await handler(request,{writeHead(s){status=s},end(value){result=JSON.parse(value)}},
      {principal:{kind},signal:new AbortController().signal})
    assert.equal(status,expected,action+' '+JSON.stringify(result))
    return result
  }
  const open=async(expected=200)=>(await call('room-chat',{id:'room-public',version:1},expected)).session
  await mount()
  assert.equal(workspace.title,'同伴')
  assert.equal(workspace.sessionIds.length,1,'no startup writes to session list')
  await call('room-chat',{id:'room-public'},403,'share-viewer')
  failed=true
  await open(500)
  assert.equal(workspace.sessionIds.length,2)
  failed=false
  const sid=await open()
  assert.deepEqual(titles,[{sessionId:sid,title:'群聊'}])
  assert.equal(workspace.sessionIds.length,2,'retry adopts the blank session')
  const mentions='rooms/mentions/'+sid
  assert.deepEqual(await call(mentions),{kind:'public',workspaceId:'test',members:[]})
  await call(mentions,null,403,'share-viewer')
  assert.equal((await call('rooms/mentions/unrelated')).kind,null)
  const a={name:'知行',id:'new-test-a',group:'male'}
  const add=entry=>call('save',{entry,creating:true,identity:{roleText:'不可见私聊',groupPersona:'公开爱好'}})
  await add(a)
  assert.deepEqual((await call(mentions)).members,[{id:a.id,name:a.name}])
  const names=['知行','全体','😊','知 行','知行_1','同名❄','同名','ALL','这里有一个非常长的名字超过十六个中文字符']
  for(const [i,name] of names.entries())await add({...a,name,id:'new-extra-'+i})
  const before=(await call(mentions)).members
  assert.equal(before.length,10)
  assert.equal(new Set(before.map(m=>m.name.toLowerCase())).size,10)
  assert.doesNotMatch(JSON.stringify(before),/不可见私聊|公开爱好|"全体"|"知行"/)
  await call('pin',{id:'new-extra-0'})
  const after=(await call(mentions)).members
  assert.equal(after[0].id,'new-extra-0')
  assert.deepEqual(before.find(m=>m.id==='new-extra-0'),after[0])
  const reads=t.mock.method(DatabaseSync.prototype,'prepare')
  for(let i=0;i<10;i++)await call(mentions)
  assert.equal(reads.mock.callCount(),0)
  reads.mock.restore()
  await call('save',{entry:a,version:1,identity:{enabled:false}})
  assert.equal((await call(mentions)).members.length,9)
  await call('remove',{id:'new-extra-2'})
  assert.equal((await call(mentions)).members.length,8)
  assert.equal(await open(),sid)
  await call('import',{entry:{...a,id:'new-browser'},session:sid})
  assert.deepEqual((await call('state')).links,[])
  release()
  workspace.title='我的空间'
  await mount()
  assert.equal(workspace.title,'我的空间')
  assert.equal(await open(),sid)
  archivedSessionIds.push(sid)
  assert.equal((await call(mentions)).kind,null)
  const concurrent=await Promise.all(Array.from({length:9},()=>open()))
  assert.equal(new Set(concurrent).size,1)
  assert.notEqual(concurrent[0],sid)
  assert.equal(workspace.sessionIds.length,3)
  assert.equal(titles.length,2)
  assert.equal((await call('state')).links.length,0)
})
