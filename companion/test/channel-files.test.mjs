import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/channel-files.ts',import.meta.url))],
  bundle:true,packages:'external',write:false,platform:'node',format:'esm',target:'node22',
})
const {withDeliveryFiles,ChannelDeliveryError,deliveryText}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const signal=()=>AbortSignal.timeout(5000)
const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAHJ5V84AAAAASUVORK5CYII=', 'base64')

test('only confirmed local file references are suppressed, never the same path on an external site',()=>{
  const link='[说明](https://example.invalid/generated/example.png)'
  const body=[link,'- ![图片](sandbox:/generated/example.png)','1. `generated/example.png`',
    '[查看](<file:///workspace/generated/example.png>)','./generated/example.png'].join('\n')
  assert.equal(deliveryText('/workspace',body,['/workspace/generated/example.png'],true),link)
  assert.equal(deliveryText('/workspace',body,[],true),body)
})

async function fixture(t) {
  const base=await mkdtemp(join(tmpdir(),'companions-files-'))
  const root=join(base,'room'), cache=join(base,'temporary')
  const original=process.env.TMPDIR
  t.after(async()=>{
    if(original===undefined)delete process.env.TMPDIR
    else process.env.TMPDIR=original
    await rm(base,{recursive:true,force:true})
  })
  await mkdir(cache)
  process.env.TMPDIR=cache
  await mkdir(join(root,'generated'),{recursive:true})
  const image=join(root,'generated','周末 100% (1).PNG')
  await writeFile(image,photo)
  return {root,cache,image,base}
}

test('delivery snapshots exact local outputs once, preserves image MIME and removes private copies after use', async t=>{
  const {root,cache,image}=await fixture(t)
  const note=Buffer.alloc(2*1024*1024+13,'A')
  note[note.length-1]=66
  await writeFile(join(root,'notes.txt'),note)
  const value=await withDeliveryFiles(root,[image,'./notes.txt','generated/周末 100% (1).PNG'],signal(),async files=>{
    assert.deepEqual(files.map(f=>[f.kind,f.mediaType,f.name]),[
      ['image','image/png','周末 100% (1).PNG'],['file','text/plain','notes.txt'],
    ])
    await writeFile(image,'replaced')
    for (const [i,data] of [photo,note].entries()){
      const copy=files[i]
      assert.ok(copy.path.startsWith(cache+'/'))
      assert.equal((await stat(copy.path)).mode & 0o077,0)
      assert.deepEqual(await readFile(copy.path),data)
      assert.equal(copy.contentHash,createHash('sha256').update(data).digest('hex'))
    }
    return 'sent'
  })
  assert.equal(value,'sent')
  assert.equal(await readFile(image,'utf8'),'replaced')
  assert.deepEqual(await readdir(cache),[])
})

test('only ordinary authorized files under the workspace can enter the callback',async t=>{
  const {root,cache,image,base}=await fixture(t)
  const outside=join(base,'room2')
  await mkdir(outside)
  await writeFile(join(outside,'note.txt'),'private')
  await symlink(outside,join(root,'link'))
  await symlink(image,join(root,'alias.png'))
  await symlink(join(root,'generated'),join(root,'same-root'))
  await link(join(outside,'note.txt'),join(root,'hard.txt'))
  for(const name of ['.companions','node_modules','companions-anima','.companion-references-private']){
    await mkdir(join(root,'generated',name))
    await writeFile(join(root,'generated',name,'note.txt'),'private')
  }
  for(const name of ['empty.txt','.private.txt','bad.png','wrong.jpg','run.sh'])
    await writeFile(join(root,name),name==='empty.txt'?'':name==='wrong.jpg'?photo:'invalid')
  let calls=0
  const send=async()=>{calls++}
  for(const name of ['missing.txt','empty.txt','alias.png','bad.png','wrong.jpg','run.sh','hard.txt','link/note.txt',
    'same-root/周末 100% (1).PNG','../room2/note.txt',join(outside,'note.txt'),'.private.txt',
    'generated/.companion-references-private/note.txt','generated/.companions/note.txt',
    'generated/node_modules/note.txt','generated/companions-anima/note.txt','https://test.invalid/file.png']){
    await assert.rejects(withDeliveryFiles(root,[name],signal(),send),error=>{
      assert.ok(error instanceof ChannelDeliveryError)
      assert.ok(!error.message.includes(base))
      return true
    })
  }
  await assert.rejects(withDeliveryFiles(root,Array(9).fill(image),signal(),send),ChannelDeliveryError)
  const large=join(root,'large.pdf')
  await writeFile(large,'pdf')
  await truncate(large,64*1024*1024)
  await assert.rejects(withDeliveryFiles(root,[image,large],signal(),send),/64 MB/)
  assert.equal(calls,0)
  assert.deepEqual(await readdir(cache),[])
})

test('text-only sends bypass file work, cancellation and a failed delivery leave no snapshots or retries',async t=>{
  const {root,cache,image}=await fixture(t)
  assert.deepEqual(await withDeliveryFiles('missing',[],signal(),async files=>files),[])
  let calls=0
  const failure=Error('unconfirmed')
  const send=async()=>{calls++;throw failure}
  await assert.rejects(withDeliveryFiles(root,[image],AbortSignal.abort(),send),{name:'AbortError'})
  assert.equal(calls,0)
  await assert.rejects(withDeliveryFiles(root,[image],signal(),send),error=>error===failure)
  assert.equal(calls,1)
  assert.deepEqual(await readdir(cache),[])
})
