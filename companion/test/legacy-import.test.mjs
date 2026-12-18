import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {Roster} from './roster.ts';export {legacyImport,legacyOccupancy} from './legacy-import.ts';export {importedNotes} from './memory.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,legacyImport,legacyOccupancy,importedNotes}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

async function put(path,value) {
  await mkdir(dirname(path),{recursive:true})
  await writeFile(path,JSON.stringify(value))
}
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'companions-migrate-'))
  const workspace=join(root,'data/dsh-companions')
  const cwd=process.cwd()
  const roster=new Roster(':memory:')
  process.chdir(root)
  t.after(async()=>{
    roster.close()
    process.chdir(cwd)
    await rm(root,{recursive:true,force:true})
  })
  const id='companion-local'
  const config=join(root,'data/partner/storage-config.json')
  const folder=join(root,'data/partner/storage-v1')
  const directory=join(root,'partners',id,'.partner')
  const dbFile=join(directory,'memory/memory.sqlite')
  const state=join(folder,'state.json')
  const now=Date.now()-100
  const person={
    id,name:'青禾',role:'图书管理员',description:'住在海边',instructions:'先听完再回答',
    relationshipText:'从小认识\n专属称呼：小雨',
    identityDraft:{name:'历史草稿'},affection:{score:56},automation:{memory:{enabled:true}},
    idleContact:{habitsEnabled:true},capabilities:['工具授权'],model:'原模型',
    characterCard:{enabled:true,roleText:'喜欢收集书签',voice:'废弃语气',motivation:'废弃动机',
      examples:[{user:'过时示例',assistant:'过时回复'}],greeting:'旧问候',
      relationship:'旧关系',length:'short',chatStyle:'简洁',segmentedReplies:true,
      exclusivePrompt:true,lore:[{title:'节日',keywords:['元宵'],content:'提灯'}]},
  }
  const habit={kind:'expression',status:'active',scope:'local:route',text:'先听我说完',updatedAt:now,
    baseline:JSON.stringify([person.name,person.role,person.description,person.instructions,person.characterCard,person.relationshipText])}
  person.habits=[habit,{...habit,text:'群里说的话',scope:'group:1'},{...habit,text:'过期习惯',updatedAt:1}]
  const commit=async(channels=[{token:'虚构测试值'}])=>{
    const value={companions:[person],channels,sessions:[{kind:'local',companionId:id,id:'route',sessionId:'old-session'}]}
    const hash=createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const file=join(directory,'state',hash+'.json')
    await put(file,value)
    await put(state,{version:1,privateRefs:[{id,hash}]})
    return file
  }
  await put(config,{storageVersion:1,workspaceRoot:root,transactionId:'migration'})
  await put(join(folder,'migration-owner.json'),{transactionId:'migration'})
  const file=await commit()
  await mkdir(dirname(dbFile),{recursive:true})
  const db=new DatabaseSync(dbFile)
  db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY,companion_id,scope_id,kind,content,updated_at,expires_at,importance,locked,status)')
  const add=(text,{owner=id,scope='@local:owner:'+id,kind='preference',at=now,expires=null,locked=1,status='active'}={})=>
    db.prepare('INSERT INTO memories VALUES(NULL,?,?,?,?,?,?,?,?,?)').run(owner,scope,kind,text,at,expires,0.85,locked,status)
  add('我喜欢蓝莓')
  add('我喜欢蓝莓')
  add('我常去看海',{kind:'event',expires:now+1000000})
  add('我去过南方',{scope:'someone-else'})
  add('别人的记忆',{owner:'different-person'})
  add('失效',{expires:now-5})
  add('未确认',{locked:0})
  add('已更正',{status:'superseded'})
  add('清单',{kind:'task'})
  add('口令是测试值')
  db.close()
  const invoke=(body,signal=new AbortController().signal)=>legacyImport(workspace,roster,body,'test',signal)
  const preview=()=>invoke({op:'preview',id})
  const copy=(token,args={})=>invoke({op:'copy',id,name:person.name,token,group:'child',withMemory:true,confirm:true,...args})
  return {workspace,id,person,config,file,roster,commit,state,invoke,preview,copy,dbFile,directory}
}

test('read-only list and preview, opt-in atomic copy and exposed fields are restricted',async t=>{
  const {roster,invoke,id,preview,copy,dbFile,file}=await fixture(t)
  const before=await Promise.all([readFile(dbFile),readFile(file)])
  assert.deepEqual(await invoke({op:'list'}),{items:[{id,name:'青禾',duplicate:false,nameTaken:false}]})
  const shown=await preview()
  assert.equal(shown.score,56)
  assert.equal(shown.policy,'review')
  assert.equal(shown.identity.address,'小雨')
  assert.equal(shown.identity.initialRelation,'从小认识\n专属称呼：小雨')
  assert.equal(shown.identity.lore[0].title,'节日')
  assert.equal(shown.identity.segmentedReplies,true)
  assert.match(shown.identity.roleText,/喜欢收集书签/)
  assert.doesNotMatch(JSON.stringify(shown),/虚构测试值|旧问候|旧关系|废弃|群里说的话|未确认|过期习惯|过时|别人的记忆|测试值|旧会话|old-session|历史草稿|工具授权|原模型/)
  assert.deepEqual(shown.notes.map(n=>n.text),['先听我说完','我喜欢蓝莓','我常去看海'])
  assert.equal(roster.revision,0)
  const result=await copy(shown.token,{session:'hijack',seed:{score:90},identity:{roleText:'伪造'}})
  assert.equal(roster.revision,1)
  const current=roster.snapshot()
  assert.deepEqual(current.links,[])
  assert.match(current.created[0].portrait,/^(girl|boy)-\d\d$/)
  assert.deepEqual(current.preferences[result.id],{identity:shown.identity})
  const mind=roster.mind(result.id)
  assert.equal(mind.summary.habits,1)
  assert.equal(mind.summary.score,56)
  assert.equal(mind.notes.length,3)
  assert.ok(mind.notes.every(n=>n.source==='import' && !n.quote && !n.groupAllowed && n.status==='active'))
  assert.equal((await preview()).duplicate,true)
  await assert.rejects(copy(shown.token,{name:'另一个名字'}),/已有迁入/)
  assert.equal(roster.revision,1)
  assert.deepEqual(await Promise.all([readFile(dbFile),readFile(file)]),before)
})

test('no implicit copy, stale previews, name conflicts, duplicate submissions, pause and memory exclusion',async t=>{
  const {roster,person,commit,preview,copy}=await fixture(t)
  const first=await preview()
  await assert.rejects(copy(first.token,{confirm:false}),/确认/)
  await assert.rejects(copy(first.token,{withMemory:undefined}),/确认/)
  await assert.rejects(copy(first.token,{name:'字'.repeat(21)}),/名字/)
  person.automation.memory.enabled=false
  await commit()
  await assert.rejects(copy(first.token),/预览/)
  assert.equal(roster.revision,0)
  roster.change('save',{entry:{id:'new-existing',name:'青禾',group:'male'},creating:true},'test')
  const changed=await preview()
  assert.equal(changed.nameTaken,true)
  assert.equal(changed.duplicate,false)
  await assert.rejects(copy(changed.token),/同名/)
  const requests=await Promise.allSettled(['晴雨','明明'].map(name=>copy(changed.token,{name,withMemory:false})))
  assert.equal(requests.filter(r=>r.status==='fulfilled').length,1)
  const next=roster.snapshot().created[1]
  assert.equal(next.mind.policy,'paused')
  assert.equal(next.mind.count,0)
  assert.equal(next.mind.habits,0)
  assert.equal(roster.revision,2)
})

test('rejects foreign paths, symlinks, invalid manifests, unverified revisions, stale state and cancellation',async t=>{
  const {roster,id,invoke,preview,file,state,config,commit}=await fixture(t)
  await assert.rejects(invoke({op:'preview',id:'../x'}),/请选择/)
  await assert.rejects(invoke({op:'copy',id},AbortSignal.abort()),{name:'AbortError'})
  await put(file,{companions:[{id,name:'替换'}]})
  await assert.rejects(preview(),/旧伙伴资料/)
  await commit()
  await rm(file)
  await symlink(state,file)
  await assert.rejects(preview(),/旧伙伴资料/)
  await put(state,{version:1,privateRefs:[{id:'../bad',hash:'a'.repeat(64)}]})
  await assert.rejects(invoke({op:'list'}),/旧伙伴资料/)
  await put(config,{storageVersion:1,workspaceRoot:dirname(process.cwd()),transactionId:'migration'})
  await assert.rejects(preview(),/旧伙伴资料/)
  await rm(config)
  await assert.rejects(preview(),/旧伙伴资料/)
  assert.equal(roster.revision,0)
})

test('style entries keep the same limits during import as manual entries',()=>{
  const notes=Array.from({length:17},(_,i)=>({kind:'style',text:'习惯'+i,at:1,status:'active',importance:8,pinned:false}))
  assert.equal(importedNotes(notes.slice(0,16),2).length,16)
  assert.throws(()=>importedNotes(notes,2),/16 条/)
  assert.throws(()=>importedNotes([{...notes[0],text:'长'.repeat(121)}],2),/120/)
})

test('pre-migration schema respects disabled or superseded character fields and keeps old examples private',async t=>{
  const {person,config,state,copy,preview,roster}=await fixture(t)
  await rm(config)
  await rm(state)
  const save=()=>put(join(dirname(config),'state.json'),{schemaVersion:14,companions:[person]})
  person.characterCard.enabled=false
  await save()
  const disabled=await preview()
  assert.equal(disabled.identity.initialRelation,'')
  assert.doesNotMatch(JSON.stringify(disabled.identity),/书签|废弃|小雨|元宵/)
  person.characterCard.enabled=true
  delete person.characterCard.roleText
  person.relationshipText=''
  person.description='简介'.repeat(100)
  await save()
  const {identity,token,bio}=await preview()
  assert.equal(identity.initialRelation,'')
  assert.equal(identity.voice,undefined)
  assert.equal(bio,'')
  assert.match(identity.roleText,/废弃语气/)
  assert.match(identity.roleText,/过时示例/)
  assert.doesNotMatch(identity.roleText,/旧问候/)
  assert.ok(identity.roleText.includes(person.description))
  const result=await copy(token)
  assert.equal(roster.snapshot().preferences[result.id].identity.roleText,identity.roleText)
})

test('excess rows and temporarily unavailable memory SQLite never override the selected role',async t=>{
  const {preview,copy,dbFile,id,roster}=await fixture(t)
  const db=new DatabaseSync(dbFile)
  try {
    const add=db.prepare('INSERT INTO memories VALUES(NULL,?,?,?,?,?,?,?,?,?)')
    const at=Date.now()
    for (let i=0;i<260;i++) add.run(id,'@local:owner:'+id,'event','散步第'+i+'天',at,null,0.75,1,'active')
  } finally { db.close() }
  const full=await preview()
  assert.equal(full.notes.length,256)
  assert.equal(full.notes.filter(n=>n.pinned).length,6)
  assert.ok(full.warnings.some(s=>s.includes('256')))
  await writeFile(dbFile+'-journal','test')
  await assert.rejects(copy(full.token),/重新核对/)
  const busy=await preview()
  assert.ok(busy.warnings.some(s=>s.includes('无法安全读取')))
  assert.equal(busy.notes.length,1)
  const {id:key}=await copy(busy.token,{withMemory:false})
  assert.equal(roster.mind(key).notes.length,0)
})

test('startup can share one verified occupancy snapshot, then recheck on manual enable',async t=>{
  const {workspace,roster,commit}=await fixture(t)
  const rows=[
    {platform:'qq',accountId:'123456',enabled:true,token:'fake'},
    {platform:'qq',accountId:'654321',enabled:false},
    {accountId:'legacy-bot',enabled:true},
    {platform:'weixin',accountId:'wechat-bot',enabled:true},
    {platform:'matrix',accountId:'@bot:example.org',enabled:true},
    {platform:'mattermost',accountId:'other-bot',enabled:true},
    {platform:'bilibili',accountId:'654321',enabled:true},
  ]
  const file=await commit(rows)
  const before=await readFile(file)
  const signal=new AbortController().signal
  const occupied=await legacyOccupancy(workspace,signal)
  const qq={channel:'qq',accountId:'123456'}
  assert.ok(occupied(qq))
  assert.ok(!occupied({channel:'matrix',accountId:'123456'}))
  assert.ok(!occupied({channel:'qq',accountId:'654321'}))
  assert.ok(occupied({channel:'wechat',accountId:'legacy-bot'}))
  assert.ok(occupied({channel:'wechat',accountId:'wechat-bot'}))
  assert.ok(occupied({channel:'matrix',accountId:'@bot:example.org'}))
  assert.ok(occupied({channel:'mattermost',accountId:'other-bot'}))
  assert.deepEqual(await readFile(file),before)
  await commit([])
  assert.ok(occupied(qq))
  assert.equal((await legacyOccupancy(workspace,signal))(qq),false)
  assert.equal(roster.revision,0)
})

test('occupancy handles absent and custom installations but never trusts broken or partial legacy storage',async t=>{
  const {workspace,config,state,commit}=await fixture(t)
  const current={channel:'qq',accountId:'123456'}
  const signal=new AbortController().signal
  const check=()=>legacyOccupancy(workspace,signal)
  await assert.rejects(check(),/无法核对旧/)
  await assert.rejects(legacyOccupancy(workspace,AbortSignal.abort()),{name:'AbortError'})
  for (const path of [undefined,join(dirname(workspace),'custom-workspace')])
    assert.equal((await legacyOccupancy(path,signal))(current),false)
  const valid=[{platform:'qq',accountId:'123456',enabled:true}]
  const file=await commit(valid)
  await rm(file)
  await assert.rejects(check(),/无法核对旧/)
  await rm(config)
  await assert.rejects(check(),/无法核对旧/)
  await rm(state)
  assert.equal((await check())(current),false)
  const old=join(dirname(config),'state.json')
  await put(old,{schemaVersion:14,channels:valid})
  assert.equal((await check())(current),true)
  await put(old,{schemaVersion:14,channels:[{platform:'qq',enabled:true}]})
  await assert.rejects(check(),/无法核对旧/)
})
