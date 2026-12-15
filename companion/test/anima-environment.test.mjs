import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rename, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'

const project = fileURLToPath(new URL('../',import.meta.url))
const pins = JSON.parse(await readFile(join(project,'anima/runtimes.json'),'utf8'))
const runtime=process.env.DSH_ANIMA_BUNDLE_ROOT
const skip=runtime?false:'Set DSH_ANIMA_BUNDLE_ROOT to a packed runtime tree'
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'anima-environment-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const abs=join(base,'plugin/dist/index.mjs')
  await build({ entryPoints:[join(project,'src/anima-environment.ts')], outfile:abs,
    bundle:true, platform:'node', target:'node22', format:'esm', define:{ANIMA_RUNTIMES:JSON.stringify(pins)} })
  await cp(join(project,'anima'),join(base,'plugin/anima'),{recursive:true})
  const {ensureEnvironment}=await import(pathToFileURL(abs))
  const root=join(base,'私人名册','companions-anima')
  const ensure=()=>ensureEnvironment(root)
  const packaged=join(base,'plugin/runtime')
  return {base,root,ensure,packaged}
}

test('no platform package leaves a fresh DSH home untouched and old files are never adopted as an installer',async t=>{
  const {root,ensure,packaged}=await fixture(t)
  const result=await ensure()
  assert.equal(result.source,'missing')
  assert.ok(result.error)
  await assert.rejects(stat(root),{code:'ENOENT'})
  await mkdir(packaged,{recursive:true})
  await writeFile(join(packaged,'runtime.json'),'{}')
  await mkdir(root,{recursive:true})
  await writeFile(join(root,'original'),'unchanged')
  assert.equal((await ensure()).source,'missing')
  assert.deepEqual(await readdir(root),['original'])
  await writeFile(join(root,'active.json'),'legacy')
  assert.equal((await ensure()).source,'existing')
  assert.equal(await readFile(join(root,'active.json'),'utf8'),'legacy')
})

test('tamper protection, retry, concurrent initialization and durable install when the package disappears',{skip},async t=>{
  const {base,root,ensure,packaged}=await fixture(t)
  await cp(runtime,packaged,{recursive:true})
  const {platform,commit,version}=JSON.parse(await readFile(join(packaged,'runtime.json'),'utf8'))
  const active=join(packaged,'active.json')
  const saved=await readFile(active)
  await writeFile(active,'bad')
  assert.equal((await ensure()).source,'missing')
  await assert.rejects(stat(root),{code:'ENOENT'})
  assert.deepEqual(await readdir(join(base,'私人名册')),[])
  await writeFile(active,saved)
  const tasks=[ensure(),ensure(),ensure()]
  assert.equal(tasks[0],tasks[1])
  for (const result of await Promise.all(tasks)) assert.deepEqual(result,{platform,source:'bundled',version})
  await rename(packaged,packaged+'-removed')
  const cfg=join(root,'active.json')
  const upgraded={...JSON.parse(saved),previous:commit,version:'newer'}
  await writeFile(cfg,JSON.stringify(upgraded))
  const sentinel=join(root,'data')
  await mkdir(sentinel)
  await writeFile(join(sentinel,'keep'),'private')
  assert.deepEqual(await ensure(),{platform,source:'bundled',version})
  assert.deepEqual(JSON.parse(await readFile(cfg,'utf8')),upgraded)
  assert.equal(await readFile(join(sentinel,'keep'),'utf8'),'private')
  const exe=join(root,process.platform==='win32'?'python/python.exe':'python/bin/python3')
  assert.ok((await stat(exe)).isFile())
})

test('resolve the optional dependency via pnpm link and reject a bad updater before activating it',{skip},async t=>{
  const {base,root,ensure}=await fixture(t)
  const {platform}=JSON.parse(await readFile(join(runtime,'runtime.json'),'utf8'))
  const scope=join(base,'plugin/node_modules/@lemoncat7')
  await mkdir(scope,{recursive:true})
  const dest=join(scope,'dsh-companions-runtime-'+platform)
  await symlink(runtime,dest,process.platform==='win32'?'junction':'dir')
  const update=join(base,'plugin/anima/update.py')
  await rename(update,update+'.moved')
  assert.equal((await ensure()).source,'missing')
  await assert.rejects(stat(root),{code:'ENOENT'})
  await rename(update+'.moved',update)
  assert.equal((await ensure()).source,'bundled')
  assert.equal((await readdir(join(base,'私人名册'))).length,1)
})
