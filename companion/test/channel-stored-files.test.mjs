import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {ChannelStore} from './channel-store.ts'; export {Roster} from './roster.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,ChannelStore}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-first',session='session-1'
const c={partner:id,channel:'wechat',enabled:true,nativeDirect:true,allowDirect:true,groups:[],version:1,
  key:'link-1',accountId:'bot',senderId:'owner',targetId:'',baseUrl:'https://example.invalid'}
const digest=text=>createHash('sha256').update(String(text)).digest('hex')
const first=digest('first'),second=digest('second')
const one=[{path:'generated/本周 100%.pdf',hash:digest('document')},{path:id+'/音乐/周末.mp3',hash:digest('audio')}]
const two=[{path:'generated/folder/result.png',hash:digest('picture')}]
function fixture(t,standalone=false) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  if(!standalone){
    db.exec('CREATE TABLE partners(id TEXT PRIMARY KEY,session TEXT,ready INTEGER)')
    db.prepare('INSERT INTO partners VALUES(?,?,1)').run(id,session)
  }
  const store=new ChannelStore(db)
  store.save(c)
  const hasTable=()=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='companion_channel_files'").get()
  return {db,store,hasTable}
}

test('an old standalone channel DB needs no migrations or file queries for ordinary traffic',t=>{
  const {store,hasTable}=fixture(t,true)
  assert.equal(store.claim(c,first),true)
  assert.equal(store.claimed(c,first),true)
  assert.equal(store.active(c),true)
  assert.deepEqual(store.list(),[c])
  assert.equal(store.lastFiles(c,session),undefined)
  store.rememberFiles(c,session,first,one)
  assert.equal(hasTable(),false)
})

test('only an active, claimed native WeChat request for a ready main session creates a file table',t=>{
  const {store,hasTable}=fixture(t)
  store.claim(c,'wrong-format')
  store.rememberFiles(c,session,'wrong-format',one)
  store.rememberFiles(c,session,first,one)
  assert.equal(store.claim(c,first),true)
  store.rememberFiles(c,'another-session',first,one)
  store.rememberFiles({...c,version:2},session,first,one)
  for (const change of [{channel:'qq'},{nativeDirect:false},{nativeDirect:'false'},{allowDirect:false},{enabled:false},{senderId:''}]) {
    const other={...c,...change}
    store.save(other)
    store.claim(other,first)
    store.rememberFiles(other,session,first,one)
    assert.equal(store.lastFiles(other,session),undefined)
  }
  assert.equal(hasTable(),false)
})

test('one batch survives restart and is erased when the conversation is archived or companion removed',async t=>{
  const root=await mkdtemp(join(tmpdir(),'companions-receipt-'))
  const file=join(root,'test.sqlite')
  let roster=new Roster(file)
  t.after(async()=>{roster.close();await rm(root,{recursive:true,force:true})})
  roster.change('save',{entry:{id,name:'测试',group:'male'},creating:true},'test')
  roster.finishChat(id,session,'test')
  roster.channels.save(c)
  roster.channels.claim(c,first)
  roster.channels.rememberFiles(c,session,first,one.map(item=>({...item,body:'not stored'})))
  roster.close()
  roster=new Roster(file)
  const store=roster.channels
  assert.deepEqual(store.lastFiles(c,session),one)
  assert.deepEqual(store.list(id),[c])
  const {session:next}=roster.reserveChat(id,'test',[session])
  assert.equal(store.lastFiles(c,session),undefined)
  assert.equal(store.lastFiles(c,next),undefined)
  store.claim(c,second)
  store.rememberFiles(c,next,second,two)
  roster.finishChat(id,next,'test')
  assert.equal(store.lastFiles(c,next),undefined)
  store.rememberFiles(c,next,second,two)
  assert.deepEqual(store.lastFiles(c,next),two)
  roster.change('remove',{id},'test')
  assert.equal(store.lastFiles(c,next),undefined)
})

test('late completions cannot replace newer outputs and evicted receipts grant no access',t=>{
  const {db,store}=fixture(t)
  store.claim(c,first)
  store.claim(c,second)
  store.rememberFiles(c,session,second,two)
  store.rememberFiles(c,session,first,one)
  assert.deepEqual(store.lastFiles(c,session,second),two)
  assert.equal(store.lastFiles(c,session,first),undefined)
  assert.deepEqual(store.lastFiles(c,session),two)
  store.rememberFiles(c,session,second,one)
  assert.deepEqual(store.lastFiles(c,session),one)
  assert.equal(db.prepare('SELECT count(*) AS n FROM companion_channel_files').get().n,1)
  for(let i=0;i<256;i++)assert.ok(store.claim(c,digest(i)))
  assert.equal(store.lastFiles(c,session),undefined)
  store.rememberFiles(c,session,second,one)
  assert.equal(store.lastFiles(c,session),undefined)
  store.rememberFiles(c,session,digest(255),two)
  assert.deepEqual(store.lastFiles(c,session),two)
})

test('no revoked, replaced or deleted binding can inherit or revive an earlier file batch',t=>{
  const {db,store}=fixture(t)
  for(const change of [{nativeDirect:false},{allowDirect:false},{enabled:false},{senderId:'stranger'},
    {key:'another-key'},{accountId:'another-bot'},{baseUrl:'https://other.invalid'},null]){
    store.claim(c,first)
    store.rememberFiles(c,session,first,one)
    assert.deepEqual(store.lastFiles(c,session),one)
    if (change) store.save({...c,...change})
    else store.remove(id,'wechat')
    assert.equal(store.lastFiles(c,session),undefined)
    store.rememberFiles(c,session,first,two)
    store.save(c)
    store.claim(c,first)
    assert.equal(store.lastFiles(c,session),undefined)
    assert.equal(db.prepare('SELECT count(*) AS n FROM companion_channel_files').get().n,0)
  }
})

test('companions cannot share file receipts, including when a legacy session is ambiguous',t=>{
  const {db,store}=fixture(t)
  const other={...c,partner:'new-other',senderId:'second-owner',accountId:'second-bot',key:'link-2'}
  store.save(other)
  db.prepare('INSERT INTO partners VALUES(?,?,1)').run(other.partner,'session-2')
  store.claim(c,first)
  store.rememberFiles(c,session,first,one)
  store.rememberFiles(other,'session-2',first,two)
  assert.equal(store.lastFiles(other,'session-2'),undefined)
  assert.equal(store.lastFiles(other,session),undefined)
  assert.equal(store.lastFiles(c,'session-2'),undefined)
  store.claim(other,second)
  store.rememberFiles(other,'session-2',second,two)
  assert.deepEqual(store.lastFiles(other,'session-2'),two)
  assert.deepEqual(store.lastFiles(c,session),one)
  db.prepare('UPDATE partners SET session=? WHERE id=?').run(session,other.partner)
  assert.equal(store.lastFiles(c,session),undefined)
  store.rememberFiles(c,session,first,two)
  db.prepare('UPDATE partners SET session=? WHERE id=?').run('session-2',other.partner)
  assert.deepEqual(store.lastFiles(c,session),one)
  assert.equal(store.lastFiles(other,'session-2'),undefined)
})

test('invalid paths, hashes, duplicates and oversized batches neither replace nor expose trusted outputs',t=>{
  const {db,store}=fixture(t)
  const eight=Array.from({length:8},(_,i)=>({path:'generated/'+i+'.txt',hash:digest(i)}))
  store.claim(c,first)
  store.rememberFiles(c,session,first,eight)
  const invalid=['/generated/file.txt','../private.txt','file.txt','new-other/file.txt',
    'generated/../file.txt','generated/new-other/file.txt','generated/.private/file.txt',
    'generated/.companion-references-private/card.webp','generated/node_modules/a.txt',
    'generated/companions-anima/a.txt','generated/a\\b.txt','generated/a\u202etxt','generated//file.txt']
  for(const files of [[],[...eight,...two],[...two,...two],[{path:one[0].path,hash:'bad'}],
    ...invalid.map(path=>[...two,{path,hash:first}])]) {
    store.rememberFiles(c,session,first,files)
    assert.deepEqual(store.lastFiles(c,session),eight)
  }
  const update=db.prepare('UPDATE companion_channel_files SET files=?')
  for(const damaged of ['not json',JSON.stringify([{path:'new-other/a.txt',hash:first}]),JSON.stringify([{path:one[0].path,hash:0}])]){
    update.run(damaged)
    assert.equal(store.lastFiles(c,session),undefined)
  }
})
