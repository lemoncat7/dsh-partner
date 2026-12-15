import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import test from 'node:test'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export { Roster } from './roster.ts'; export { Channels } from './channels.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,Channels}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-first'
const senderId='222222'
const config={id,channel:'qq',senderId,groups:[],allowDirect:true,baseUrl:'ws://localhost:3001',token:'test',version:0}
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'companion-cleanup-'))
  const file=join(dir,'check.sqlite')
  const roster=new Roster(file)
  roster.change('save',{entry:{id,name:'测试',group:'female'},creating:true},'')
  const records=new Map()
  let refuse=false, started=0
  const ctx={get:name=>name==='credentials'?{
    readRecord:k=>records.get(k),
    async modifyRecord(k,f){records.set(k,await f(records.get(k)))},
    async deleteRecord(k){if(refuse)throw Error('fixture');records.delete(k)},
  }:{}}
  const adapters={
    createTransport(){return {
      validate:async()=>'333333',close(){},
      async poll(_,signal){started++;await once(signal,'abort');throw Error('aborted')},
    }},
  }
  const create=()=>new Channels(ctx,roster,adapters)
  const service=create()
  t.after(async()=>{service.close();roster.close();await rm(dir,{recursive:true,force:true})})
  const call=(op,version=0)=>service.manage({...config,op,version},new AbortController().signal)
  const saved=await call('save')
  await call('enable',saved.channels[0].version)
  return {roster,service,call,create,records,file,started:()=>started,refuse:v=>{refuse=v}}
}
test('a failed partner removal resumes the same connection and preserves the grant',async t=>{
  const {service,roster,records,started}=await fixture(t)
  await assert.rejects(service.deleting(id,async()=>{
    assert.equal(service.isRemoving(id),true)
    throw Error('engine offline')
  }),/engine offline/)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(service.isRemoving(id),false)
  assert.equal(records.size,1)
  assert.equal(roster.channels.list()[0].enabled,true)
  assert.equal(started(),2)
})
test('a retired partner cannot restart during credential cleanup recovery',async t=>{
  const {service,roster,records,started,refuse,create}=await fixture(t)
  refuse(true)
  await service.deleting(id,async()=>roster.change('remove',{id},''))
  service.close()
  assert.equal(records.size,1)
  refuse(false)
  const restored=create()
  restored.start()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(records.size,0)
  assert.equal(roster.channels.list().length,0)
  assert.equal(started(),1)
  restored.close()
})
test('two consumers can claim a delivery only once and stale settings cannot authorize a reply',async t=>{
  const {roster,file,call}=await fixture(t)
  const other=new Roster(file)
  t.after(()=>other.close())
  const [active]=roster.channels.list()
  assert.equal(roster.channels.claim(active,'receipt'),true)
  assert.equal(other.channels.claim(active,'receipt'),false)
  await call('disable',active.version)
  assert.equal(other.channels.active(active),false)
  assert.equal(other.channels.claim(active,'stale'),false)
})

test('a local legacy bot is not started again on reload or a direct enable request',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const {roster,service,file,started}=await fixture(t)
  service.close()
  const dir=join(file,'..','partner')
  await mkdir(dir)
  await writeFile(join(dir,'state.json'),JSON.stringify({schemaVersion:14,companions:[],channels:[{enabled:true,platform:'qq',accountId:'333333'}]}))
  let reads=0
  const ctx={get:key=>key==='credentials'?{readRecord(){reads++}}:{}}
  const reboot=new Channels(ctx,roster,undefined,join(file,'..','dsh-companions'))
  t.after(()=>reboot.close())
  reboot.start()
  const call=async(op,version)=>reboot.manage({id,channel:'qq',op,version},new AbortController().signal)
  await t.waitFor(async()=>assert.equal((await call('list')).channels[0].status,'error'))
  let [row]=(await call('list')).channels
  assert.match(row.message,/原连接/)
  const [off]=(await call('disable',row.version)).channels
  await assert.rejects(call('enable',off.version),/已在旧/)
  await writeFile(join(dir,'state.json'),JSON.stringify({schemaVersion:14,companions:[],channels:[{enabled:true,platform:'qq',accountId:senderId}]}))
  await assert.rejects(call('enable',off.version),/本人 QQ 号/)
  assert.equal(started(),1)
  assert.equal(reads,0)
})
