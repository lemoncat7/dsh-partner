import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const result = await build({
  stdin:{contents:"export { Roster } from './roster.ts'; export * from './account-memory.ts'; export { projectFacts, presentNotes } from './memory.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,write:false,
})
const {Roster,ownerAudience,channelMemories,projectFacts,presentNotes} =
  await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const id='new-first'
const account={channel:'qq',connectionId:'qa-installation',senderId:'dedicated-qa'}
const bind={...account,database:'qa-roster',partner:id,groups:['test-group'],enabled:true,allowDirect:true}
const direct={...account,kind:'direct',admitted:true,authorVerified:true}
const group={...direct,kind:'group',groupId:'test-group'}
const scope=(event,binding=bind)=>ownerAudience(bind.database,id,binding,event)
test('the dedicated sender is independent of room id, nickname and claims in message text',()=>{
  assert.equal(scope(direct),'direct')
  assert.equal(scope(group),'group')
  for(const patch of [{admitted:false},{authorVerified:false},{kind:'unknown'},{channel:'wechat'},
    {connectionId:'different-bot'},{senderId:'else',name:account.senderId,quote:account.senderId},
    {senderId:' '},{groupId:'another-group'},{groupId:''},{kind:'direct'}])
    assert.equal(scope({...group,...patch}),undefined)
  for(const patch of [{partner:'new-other'},{database:'another-roster'},{enabled:false},{groups:[]}])
    assert.equal(scope(group,{...bind,...patch}),undefined)
  assert.equal(scope(direct,{...bind,allowDirect:false}),undefined)
  assert.equal(ownerAudience(bind.database,id,undefined,direct),undefined)
})
test('one partner stores one memory with a revocable group grant, and authorizes before projecting',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'companion-test-account-'))
  const file=join(dir,'test.sqlite')
  let roster=new Roster(file)
  t.after(async()=>{roster.close();await rm(dir,{recursive:true,force:true})})
  const binding={...bind,database:roster.database}
  for(const key of [id,'new-other'])roster.change('save',{creating:true,entry:{id:key,name:'合成角色',group:'female'}},'test')
  const edit=fields=>roster.change('mind',{id,version:roster.mind(id).summary.version,...fields},'test')
  const read=event=>roster.accountNotes(id,binding,event)
  const text='我爱喝乌龙茶'
  edit({op:'add',kind:'preference',text:'我正准备一场演出'})
  const noteId=edit({op:'add',kind:'preference',text,groupAllowed:true}).notes.find(n=>n.text===text).id
  assert.deepEqual(read(group),[])
  assert.equal(read(direct).length,2)
  const allow={op:'group',noteId,enabled:true}
  const active=edit(allow)
  const rev=roster.revision
  assert.deepEqual(edit(allow),active)
  assert.equal(roster.revision,rev)
  const allowed=[{kind:'preference',text}]
  assert.deepEqual(read(group),allowed)
  assert.deepEqual(read({...group,senderId:'someone-else'}),[])
  assert.deepEqual(roster.accountNotes('new-other',binding,group),[])
  roster.close();roster=new Roster(file)
  assert.deepEqual(read(group),allowed)
  edit({op:'policy',policy:'paused'})
  assert.deepEqual(read(direct),[])
  assert.deepEqual(read(group),[])
  edit({op:'policy',policy:'review'})
  edit({op:'pin',noteId})
  assert.deepEqual(read(group),allowed)
  edit({...allow,enabled:false})
  assert.deepEqual(read(group),[])
  edit(allow)
  edit({op:'edit',kind:'preference',text,noteId,lifetime:'week'})
  assert.deepEqual(read(group),[])
  edit(allow)
  edit({op:'edit',kind:'preference',text:'改喝红茶了',noteId})
  assert.deepEqual(read(group),[])
  assert.ok(read(direct).some(n=>n.text==='改喝红茶了'))
  edit(allow)
  edit({op:'remove',noteId})
  assert.deepEqual(read(group),[])
  assert.equal(read(direct).length,1)
})
test('group views exclude raw evidence, stale items, pending items and changed source material',()=>{
  const entry={id:'a',text:'我喜欢晴天',kind:'preference',at:50,status:'active',source:'conversation',
    quote:'不公开的原话',turn:'session-one:4',groupAllowed:true}
  const notes=[entry,{...entry,id:'b',expiresAt:100},{...entry,id:'c',status:'pending'},
    {...entry,id:'d',text:'请保密这个细节'},{...entry,id:'e',groupAllowed:false}]
  assert.deepEqual(channelMemories(notes,'review','group',100),[{kind:'preference',text:entry.text}])
  assert.deepEqual(channelMemories(notes,'review',undefined,100),[])
  const updated=projectFacts([entry],[{id:'a',category:'preference',text:'我更喜欢阴天',source_quote:'我更喜欢阴天'}],'session-one:8',75)
  assert.deepEqual(channelMemories(updated,'automatic','group',100),[])
  assert.equal(presentNotes(updated,'session-one')[0].turnSeq,8)
  assert.equal(presentNotes(updated,'session-two')[0].turnSeq,undefined)
  assert.equal(presentNotes(updated,'session-one')[0].turn,undefined)
})

test('a reviewed DSH turn belongs to its owner across approved rooms and respects the role switch',t=>{
  const roster=new Roster(':memory:')
  t.after(()=>roster.close())
  const entry={id,name:'合成角色',group:'male'}
  roster.change('save',{creating:true,entry},'test')
  const {session}=roster.reserveChat(id,'test')
  roster.finishChat(id,session,'test')
  const binding={...bind,database:roster.database,groups:['test-group','second']}
  const read=event=>roster.accountNotes(id,binding,event)
  const change=patch=>roster.change('mind',{id,version:roster.mindVersion(id),...patch},'test')
  const text='我喜欢听海浪声'
  roster.complete({sessionId:session,key:session+':12',prompt:text+'。',reply:'记下了。',at:Date.now()})
  const [pending]=roster.mind(id).notes
  assert.equal(pending.turnSeq,12)
  assert.equal(pending.status,'pending')
  assert.deepEqual(read(direct),[])
  assert.throws(()=>change({op:'group',noteId:pending.id,enabled:true}))
  change({op:'confirm',noteId:pending.id})
  const expected=[{kind:'preference',text}]
  assert.deepEqual(read(direct),expected)
  assert.deepEqual(read(group),[])
  change({op:'group',noteId:pending.id,enabled:true})
  const revision=roster.revision
  for(const event of [direct,group,{...group,groupId:'second'}])assert.deepEqual(read(event),expected)
  assert.deepEqual(read({...group,groupId:'third'}),[])
  assert.equal(roster.revision,revision)
  roster.change('save',{entry,version:1,identity:{enabled:false}},'test')
  assert.deepEqual(read(direct),[])
  assert.deepEqual(read(group),[])
  roster.change('save',{entry,version:2,identity:{enabled:true}},'test')
  assert.deepEqual(read(group),expected)
  roster.change('remove',{id},'test')
  assert.deepEqual(read(group),[])
  assert.deepEqual(read(direct),[])
})
