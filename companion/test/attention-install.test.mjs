import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const model='@lemoncat7/dsh-companions-bge-small-zh'
const payload={'model.onnx':'offline test bytes','tokenizer.json':'{"test":true}'}
const manifest={
  npm:{name:model,version:'1.0.0'},
  files:Object.entries(payload).map(([path,data])=>({path,bytes:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')})),
}
const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/attention-install.ts',import.meta.url))],
  bundle:true,platform:'node',target:'node22',format:'esm',write:false,define:{BGE_MANIFEST:JSON.stringify(manifest)},
})
const {prepareAttention,cachedAttention}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))

// An isolated CLI writes inert packages. No real npm, network, model or native
// library is used. Child probes still perform Node's actual module resolution.
async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'companions-bge-'))
  const root=join(base,'数据 & settings','群聊')
  const cli=join(base,'npm-cli.js'),log=join(base,'calls'),mode=join(base,'mode')
  const env={npm_execpath:process.env.npm_execpath,PATH:process.env.PATH}
  t.after(async()=>{
    for (const [key,value] of Object.entries(env)) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    await rm(base,{recursive:true,force:true})
  })
  await writeFile(mode,'ok')
  await writeFile(cli,`
    const {appendFileSync,mkdirSync,readFileSync,writeFileSync}=require('node:fs')
    if (process.env.ELECTRON_RUN_AS_NODE!=='1') process.exit(1)
    const {join}=require('node:path')
    const read=()=>readFileSync(join(__dirname,'mode'),'utf8')
    appendFileSync(join(__dirname,'calls'),JSON.stringify(process.argv.slice(2))+'\\n')
    async function main(){
      while (read()==='wait') await new Promise(done=>setTimeout(done,15))
      if (read()==='offline') process.exit(1)
      for (const spec of process.argv.slice(-3)) {
        const split=spec.lastIndexOf('@')
        const name=spec.slice(0,split),version=spec.slice(split+1)
        const dir=join('node_modules',name)
        mkdirSync(dir,{recursive:true})
        writeFileSync(join(dir,'package.json'),JSON.stringify({name,version}))
        if (name===${JSON.stringify(model)}) {
          for (const [file,bytes] of Object.entries(${JSON.stringify(payload)})) {
            writeFileSync(join(dir,file),read()==='wrong'?'X'+bytes.slice(1):bytes)
          }
        } else writeFileSync(join(dir,'index.js'),name==='onnxruntime-node'
          ?'exports.InferenceSession={create(){}}':'exports.Tokenizer=class {}')
      }
    }
    main()
  `)
  process.env.npm_execpath=cli
  process.env.PATH=base
  const calls=async()=>readFile(log,'utf8').then(text=>text.trim().split('\n').map(row=>JSON.parse(row)),()=>[])
  return {
    root,calls,setMode:value=>writeFile(mode,value),
    ensure:(signal=AbortSignal.timeout(30_000))=>prepareAttention(root,signal),
    async started() {
      for(let i=0;i<600;i++) {
        if ((await calls()).length) return
        await delay(15)
      }
      assert.fail('fake npm did not start')
    },
  }
}

test('concurrent callers share one isolated install and the verified tree works offline',async t=>{
  const {ensure,calls,setMode}=await fixture(t)
  const [first,second]=await Promise.all([ensure(),ensure()])
  assert.deepEqual(first,second)
  assert.equal(basename(first.packages),'node_modules')
  assert.equal(first.modelDir,join(first.packages,model))
  assert.equal(await readFile(join(first.modelDir,'model.onnx'),'utf8'),payload['model.onnx'])
  const [args]=await calls()
  assert.equal(args[0],'install')
  for (const flag of ['--ignore-scripts','--prefer-offline','--no-audit','--no-package-lock']) assert.ok(args.includes(flag))
  assert.deepEqual(args.slice(-3),[model+'@1.0.0','onnxruntime-node@1.31.1','@huggingface/tokenizers@0.2.0'])
  await setMode('offline')
  assert.deepEqual(await ensure(),first)
  assert.equal((await calls()).length,1)
  assert.deepEqual(await readdir(dirname(first.packages)),['node_modules'])
})

test('explicit re-download verifies a staged fresh package without replacing the working copy on failure',async t=>{
  const {root,ensure,calls,setMode}=await fixture(t)
  assert.equal(await cachedAttention(root),false)
  const paths=await ensure()
  assert.equal(await cachedAttention(root),true)
  const refresh=()=>prepareAttention(root,AbortSignal.timeout(15_000),manifest,true)
  await setMode('offline')
  await assert.rejects(refresh(),/安装失败/)
  assert.deepEqual(await ensure(),paths)
  await setMode('wrong')
  await assert.rejects(refresh(),/校验/)
  assert.deepEqual(await ensure(),paths)
  await setMode('ok')
  assert.deepEqual(await refresh(),paths)
  const commands=await calls()
  assert.equal(commands.length,4)
  assert.ok(commands.slice(1).every(args=>args.includes('--prefer-online')))
  assert.deepEqual(await readdir(dirname(paths.packages)),['node_modules'])
})

test('same-size corruption cannot activate a new tree or discard the old one on a failed repair',async t=>{
  const {ensure,calls,setMode}=await fixture(t)
  const first=await ensure()
  const file=join(first.modelDir,'tokenizer.json')
  const bad=payload['tokenizer.json'].replace('test','fake')
  await writeFile(file,bad)
  await setMode('wrong')
  await assert.rejects(ensure(),/校验/)
  assert.equal(await readFile(file,'utf8'),bad)
  assert.deepEqual(await readdir(dirname(first.packages)),['node_modules'])
  await setMode('ok')
  assert.deepEqual(await ensure(),first)
  assert.equal(await readFile(file,'utf8'),payload['tokenizer.json'])
  assert.equal((await calls()).length,3)
})

test('a broken runtime, wrong package version and truncated model each trigger repair',async t=>{
  const {ensure,calls}=await fixture(t)
  const first=await ensure()
  await writeFile(join(first.packages,'onnxruntime-node/index.js'),'throw Error("missing native module")')
  assert.deepEqual(await ensure(),first)
  await writeFile(join(first.packages,'@huggingface/tokenizers/package.json'),'{"name":"@huggingface/tokenizers","version":"9"}')
  assert.deepEqual(await ensure(),first)
  await writeFile(join(first.modelDir,'model.onnx'),'')
  assert.deepEqual(await ensure(),first)
  assert.equal((await calls()).length,4)
})

test('an aborted install leaves no partial cache, a later attempt can retry',async t=>{
  const {ensure,root,setMode,calls,started}=await fixture(t)
  await assert.rejects(ensure(AbortSignal.abort()),{name:'AbortError'})
  assert.deepEqual(await calls(),[])
  await setMode('wait')
  const stop=new AbortController()
  const work=ensure(stop.signal)
  await started()
  stop.abort()
  await assert.rejects(work,{name:'AbortError'})
  const [folder]=await readdir(root)
  assert.deepEqual(await readdir(join(root,folder)),[])
  await setMode('offline')
  await assert.rejects(ensure(),/安装失败/)
  assert.deepEqual(await readdir(join(root,folder)),[])
  await setMode('ok')
  await ensure()
  assert.equal((await calls()).length,3)
})

test('cancelling a waiter does not stop the active install or expose its staging tree',async t=>{
  const {ensure,setMode,started,root}=await fixture(t)
  await setMode('wait')
  const work=ensure()
  await started()
  const stop=new AbortController()
  const waiter=ensure(stop.signal)
  stop.abort()
  await assert.rejects(waiter,{name:'AbortError'})
  const [folder]=await readdir(root)
  assert.ok(!(await readdir(join(root,folder))).includes('node_modules'))
  await setMode('ok')
  await work
  assert.deepEqual(await readdir(join(root,folder)),['node_modules'])
})

test('re-enabling during cancellation starts a fresh install immediately',async t=>{
  const {ensure,setMode,started,calls}=await fixture(t)
  await setMode('wait')
  const stop=new AbortController()
  const old=ensure(stop.signal)
  await started()
  stop.abort()
  const replacement=ensure()
  await assert.rejects(old,{name:'AbortError'})
  await setMode('ok')
  const [first,second]=await Promise.all([replacement,ensure()])
  assert.deepEqual(first,second)
  assert.equal((await calls()).length,2)
})
