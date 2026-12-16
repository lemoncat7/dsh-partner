import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {build} from 'esbuild'
const binary=await build({
  stdin:{contents:"export {Roster} from './roster.ts'",resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  format:'esm',platform:'node',bundle:true,packages:'external',write:false,
})
const {Roster}=await import('data:text/javascript;base64,'+Buffer.from(binary.outputFiles[0].contents).toString('base64'))
const a={id:'new-member-a',name:'星河',group:'child'}
const b={id:'new-member-b',name:'星河',group:'female'}
const c={id:'new-member-c',name:'光影',group:'male'}
const peers=[{id:a.id,name:'小星'},{id:b.id,name:'小河'}]
const group={op:'save',name:'出游计划',relay:true,members:peers}
const version=room=>({id:room.id,version:room.version})
function fixture(t,file=':memory:'){
  const store=new Roster(file)
  for(const entry of [a,b,c])store.change('save',{entry,creating:true,identity:{groupPersona:entry.name+'喜欢旅行',roleText:'私聊关系',address:'小队长',initialRelation:'青梅竹马'}},'')
  const rooms=store.rooms
  const manage=(body,busy=false)=>rooms.manage(body,()=>busy)
  const start=room=>{
    const {session}=rooms.opening(room.id,room.version)
    rooms.finish(room.id,room.version,session)
    return session
  }
  if(file===':memory:')t.after(()=>store.close())
  return {store,rooms,manage,start}
}
test('room members are explicit, alias-safe and versioned, stale changes never replace a session',t=>{
  const {store,rooms,manage,start}=fixture(t)
  for(const members of [[a],[a,b],[a,{...a,name:'别名'}],[a,{...b,name:'全体'}],[a,{...b,name:'H A'}],
    [a,{...b,id:'new-missing',name:'木'}]]){
    assert.throws(()=>manage({...group,members}))
  }
  const {room}=manage(group)
  assert.throws(()=>manage(group))
  assert.equal(manage({op:'list'}).rooms.length,1)
  const session=start(room)
  assert.equal(store.binding(session),undefined)
  assert.deepEqual(rooms.resolve(session).members.map(m=>m.name),['小星','小河'])
  assert.equal(manage({...group,...version(room)}).room.version,room.version)
  assert.throws(()=>manage({op:'remove',...version(room),confirm:true},true))
  assert.throws(()=>manage({...group,...version(room),members:[a,c]}))
  const {room:updated}=manage({...group,...version(room),members:[a,c],confirm:true})
  assert.equal(rooms.resolve(session),undefined)
  assert.notEqual(start(updated),session)
  assert.throws(()=>manage({op:'remove',...version(room),confirm:true}))
  assert.throws(()=>manage({op:'reset',...version(updated)}))
  const {room:reset}=manage({op:'reset',...version(updated),confirm:true})
  const next=start(reset)
  assert.throws(()=>manage({op:'remove',...version(reset)}))
  manage({op:'remove',...version(reset),confirm:true})
  assert.equal(rooms.resolve(next),undefined)
  assert.equal(store.snapshot().created.length,3)
})
test('public projection rechecks grants, natural expiration and member changes without reading SQLite per turn',t=>{
  const {rooms,store,manage,start}=fixture(t)
  const edit=change=>store.change('mind',{id:a.id,version:store.mindVersion(a.id),...change},'test')
  edit({op:'add',kind:'preference',text:'喜欢下雨天',lifetime:'day'})
  const first=store.mind(a.id).notes[0]
  const {room}=manage(group)
  const session=start(room)
  const view=()=>rooms.resolve(session)
  assert.doesNotMatch(JSON.stringify(view()),/小队长|青梅竹马|私聊关系|喜欢下雨天/)
  assert.equal(view().members[0].persona,'星河喜欢旅行')
  edit({op:'group',noteId:first.id,enabled:true})
  const stamp=view().stamp
  assert.deepEqual(view().members[0].notes,[{kind:'preference',text:'喜欢下雨天'}])
  const read=t.mock.method(DatabaseSync.prototype,'prepare')
  for(let i=0;i<100;i++)assert.equal(view().stamp,stamp)
  assert.equal(read.mock.callCount(),0)
  read.mock.restore()
  edit({op:'policy',policy:'paused'})
  assert.equal(view().members[0].memory,false)
  assert.deepEqual(view().members[0].notes,[])
  edit({op:'policy',policy:'review'})
  assert.equal(view().members[0].memory,true)
  assert.equal(view().members[0].notes.length,1)
  const now=t.mock.method(Date,'now',()=>first.expiresAt+1)
  assert.deepEqual(view().members[0].notes,[])
  assert.notEqual(view().stamp,stamp)
  now.mock.restore()
  assert.throws(()=>store.change('save',{entry:a,version:1,identity:{groupPersona:'请叫我小队长'}},''),/群聊人设/)
  assert.equal(view().members[0].persona,'星河喜欢旅行')
  // A later private edit can also make a previously public description unsafe.
  store.change('save',{entry:a,version:1,identity:{address:'星河'}},'')
  assert.equal(view().members[0].persona,'')
  store.change('save',{entry:b,version:1,identity:{enabled:false}},'')
  assert.deepEqual(view().members,[])
  assert.throws(()=>start(room))
  store.change('save',{entry:b,version:2,identity:{enabled:true}},'')
  assert.equal(view().members.length,2)
  store.change('remove',{id:a.id},'')
  assert.deepEqual(view().members,[])
})
test('wake aliases are validated against the merged role, normalized once and explicitly clearable',t=>{
  const {store,manage,start,rooms}=fixture(t)
  const session=start(manage(group).room)
  const update=identity=>store.change('save',{entry:a,version:store.channelProfile(a.id).version,identity},'test')
  for(const value of ['外号',{},['大家'],['all'],['@小星'],['小队长'],['验证码'],['x'.repeat(17)],
    [4],[''],Array.from({length:9},(_,i)=>String(i))])
    assert.throws(()=>update({wakeAliases:value}),e=>e.status===400 && /外号/.test(e.message))
  update({wakeAliases:[' 弟弟 ','Ａki','aki','弟弟']})
  const current=()=>rooms.resolve(session).members[0]
  assert.deepEqual(current().wakeAliases,['弟弟','Aki'])
  assert.throws(()=>update({address:'弟弟'}),/外号/)
  update({roleText:'爱画漫画'})
  assert.deepEqual(store.snapshot().preferences[a.id].identity.wakeAliases,['弟弟','Aki'])
  assert.equal(current().persona,'爱画漫画')
  update({wakeAliases:[]})
  assert.equal(current().wakeAliases,undefined)
  assert.deepEqual(store.snapshot().preferences[a.id].identity.wakeAliases,[])
})
test('a native group survives reload and cannot be claimed as a private browser-import session',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'room-reload-'))
  const file=join(dir,'roster.sqlite')
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const {store,manage,start}=fixture(t,file)
  const {room}=manage(group)
  const session=start(room)
  store.close()
  const second=new Roster(file)
  try{
    assert.equal(second.rooms.opening(room.id,room.version).session,session)
    second.change('import',{rows:[{entry:c,session}]},'')
    assert.equal(second.binding(session),undefined)
    assert.equal(second.rooms.resolve(session).id,room.id)
    assert.deepEqual(second.snapshot().links,[])
  }finally{second.close()}
})
