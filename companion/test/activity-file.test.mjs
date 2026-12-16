import assert from 'node:assert/strict'
import {link,mkdir,mkdtemp,rename,rm,symlink,truncate,unlink,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

// A metadata-only probe needs neither file contents nor event listeners.
const built=await build({
  entryPoints:[fileURLToPath(new URL('../src/activity-file.ts',import.meta.url))],
  bundle:true,platform:'node',packages:'external',format:'esm',write:false,
  plugins:[{name:'stat-only',setup(build){
    build.onResolve({filter:/^node:fs\/promises$/},args=>({path:args.path,namespace:'metadata'}))
    build.onLoad({filter:/.*/,namespace:'metadata'},()=>({
      contents:"import { promises } from 'node:fs'; export const {lstat,realpath}=promises",
    }))
  }}],
})
const {validWatchPath,readActivityFile}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].contents).toString('base64'))
const partner='new-person-a',other='new-person-b',subject='计划/周末安排.md'
async function fixture(t){
  const workspace=await mkdtemp(join(tmpdir(),'activity-file-'))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const home=join(workspace,partner),file=join(home,subject)
  await mkdir(join(home,'计划'),{recursive:true})
  await mkdir(join(workspace,other))
  const read=(name=subject,signal=AbortSignal.timeout(2000),id=partner)=>readActivityFile(workspace,id,name,signal)
  return {workspace,home,file,read}
}

test('file watches accept canonical, visible paths relative to just the selected role',()=>{
  for(const path of [subject,'草稿 01.txt','资料/项目（二）/图片.webp','README','图'.repeat(180),'🌱'.repeat(180)])
    assert.equal(validWatchPath(path),true,path)
  for(const path of [null,undefined,7,'',' ','a'.repeat(181),'🌱'.repeat(181),'./doc','docs/','d//f.md',
    '../d','d/../a','d/.git/config','．env','..／secret','d/%2e%2e/x','/etc/passwd','file:///tmp/a','C:\\d\\file',
    'a.txt ',' d/abc','foo/ bar','note.','a\0b','a\nb','a\u202eb','/','notes/./readme','x:*',
    partner+'/a',other+'/b','nested/'+other+'/doc','node_modules/pkg/index.js','companions-anima/history.md',
    'storage-v1/state.json','__pycache__/a.py','ssh/id_rsa','known_hosts','authorized_keys','secret.pem',
    'credentials.json','token.txt','cookies.sqlite','sessions.db-shm','db.sqlite3-wal','API_KEY.txt','密码.txt'])
    assert.equal(validWatchPath(path),false,String(path))
})

test('versioning uses only file metadata and ignores changes to the surrounding folder',async t=>{
  const {home,file,read}=await fixture(t)
  await writeFile(file,'hidden-content')
  const then=new Date('2026-04-03T05:06:07Z')
  await utimes(file,then,then)
  const a=await read()
  assert.match(a.fingerprint,/^[a-f0-9]{64}$/)
  assert.match(a.text,/14 字节/)
  assert.match(a.text,/2026-04-03 05:06:07 UTC/)
  assert.doesNotMatch(JSON.stringify(a),/hidden|周末安排|new-person|activity-file-/)
  await writeFile(join(home,'计划','新文件.md'),'unchanged target')
  assert.deepEqual(await read(),a)
  await truncate(file,0)
  const b=await read()
  assert.notEqual(a.fingerprint,b.fingerprint)
  assert.match(b.text,/0 字节/)
  await truncate(file,100*1024*1024)
  assert.match((await read()).text,/104857600 字节/)
})

test('genuine disappearance has an explicit code and a same-size, timestamp-preserving replacement changes the fingerprint',async t=>{
  const {home,file,read}=await fixture(t)
  const missing=error=>error.code==='ENOENT' && !/new-person|activity-file-|周末安排/.test(error.message)
  await assert.rejects(read(),missing)
  const modified=new Date('2026-01-01T00:00:00Z')
  await writeFile(file,'abc')
  await utimes(file,modified,modified)
  const a=await read()
  const temp=join(home,'new.txt')
  await writeFile(temp,'xyz')
  await utimes(temp,modified,modified)
  await unlink(file)
  await assert.rejects(read(),missing)
  await rename(temp,file)
  const b=await read()
  assert.notEqual(a.fingerprint,b.fingerprint)
  assert.equal(a.text,b.text)
  await writeFile(temp,'abc')
  await utimes(temp,modified,modified)
  await rename(temp,file)
  assert.notEqual((await read()).fingerprint,b.fingerprint)
})

test('hidden paths, unverified directories and symlinks are never classified as missing files',async t=>{
  const {workspace,home,file,read}=await fixture(t)
  const foreign=join(workspace,other,'foreign.txt')
  await writeFile(foreign,'other')
  await writeFile(file,'local')
  await symlink(foreign,join(home,'leaf'))
  await symlink(file,join(home,'local-link'))
  await symlink(join(home,'计划'),join(home,'local-dir'))
  await symlink(join(workspace,other),join(home,'outside'))
  await symlink(join(home,'nothing'),join(home,'broken'))
  await symlink(join(workspace,other),join(workspace,'new-false-role'))
  await link(foreign,join(home,'hardlink'))
  const invalid=error=>error.code!=='ENOENT' && !/new-person|activity-file-|foreign|hidden/.test(error.message)
  for(const path of ['计划','leaf','local-link','local-dir/周末安排.md','outside/foreign.txt','outside/missing',
    'broken','hardlink','nonexistent/f.txt','.hidden','../'+other+'/foreign.txt','/tmp/foreign.txt'])
    await assert.rejects(read(path),invalid)
  for(const id of ['..','new-false-role','new-missing-role',partner+'/../'+other])
    await assert.rejects(read('foreign.txt',undefined,id),invalid)
  await assert.rejects(readActivityFile('',partner,subject,AbortSignal.timeout(500)),invalid)
})

test('abort before or during metadata lookup always suppresses the result',async t=>{
  const {read,file}=await fixture(t)
  await writeFile(file,'private')
  await assert.rejects(read(subject,AbortSignal.abort()),{name:'AbortError'})
  const cancel=new AbortController()
  const pending=read(subject,cancel.signal)
  cancel.abort()
  await assert.rejects(pending,{name:'AbortError'})
})
