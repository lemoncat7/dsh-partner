import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  entryPoints:[fileURLToPath(new URL('../src/turn-files.ts',import.meta.url))],
  bundle:true,packages:'external',platform:'node',format:'esm',write:false,
})
const {TurnFiles}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-test-user'
async function fixture(t) {
  const tmp=await mkdtemp(join(tmpdir(),'turn-files-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const root=join(tmp,'.dsh','workspace')
  await mkdir(root,{recursive:true})
  const file=async (path,data='fixture')=>{
    const full=join(root,path)
    await mkdir(dirname(full),{recursive:true})
    await writeFile(full,data)
    return full
  }
  const outputs=new TurnFiles(root,id)
  return {root,file,outputs}
}
const marker=path=>'ATTACHMENT: '+path
const records=(...paths)=>({files:paths.map(path=>({path}))})
const present=(...paths)=>({turn:4,...records(...paths)})
const write=path=>({path,operation:'create',before:null,after:'fixture'})

test('only successful structured generator results authorize the actual media, not references, diagnostics or prose',async t=>{
  const {file,outputs}=await fixture(t)
  const old=await file('generated/old.png')
  const other=await file('new-other-user/media.png')
  const outside=await file('notes.png')
  const image=await file('generated/new.png')
  const video=await file('generated/b.mp4')
  const music=await file('generated/c.mp3')
  const doc=await file('generated/d.docx')
  const speech=await file('generated/e.wav')
  const secret=await file(id+'/.companion-references-turn/owner.png')
  for(const tool of ['read_image','read','bash','run_code','write_file','random_generator','document_render'])
    outputs.record(tool,{...records(old),path:old})
  outputs.record('present',present(old))
  outputs.record('generate_image',JSON.stringify({status:'failed',...records(old)}))
  outputs.record('generate_image',{success:false,...records(old)})
  outputs.record('generate_image','Created '+old)
  outputs.record('generate_image',records(other,outside,secret,doc))
  outputs.record('generate_video',records(old))
  assert.equal(outputs.hasOutputs(),false)
  assert.deepEqual(await outputs.selected(old+'\n'+marker('generated/old.png')),[])
  outputs.record('generate_image',JSON.stringify({...records(image,image),diagnosticPath:old,referenceImages:[old]}))
  outputs.record('generate_video',{outputPath:video,status:'completed'})
  outputs.record('generate_music',{files:[music]})
  outputs.record('generate_document',records(doc))
  outputs.record('generate_audio',{file:speech})
  assert.equal(outputs.hasOutputs(),true)
  assert.deepEqual(await outputs.selected('已完成。'),[image,video,music,doc,speech])
  assert.equal(outputs.includesImage([video,doc,old]),false)
  assert.equal(outputs.includesImage([image]),true)
  assert.ok(outputs.relativePaths().every(path=>path.startsWith('generated/')))
})

test('write outputs need an exact selection, a valid present result, or an explicit relative marker',async t=>{
  const {file,outputs}=await fixture(t)
  const local=id+'/计划 100% (1).md', path=await file(local)
  const other=await file(id+'/memo.txt')
  for (const p of [path,other]) outputs.record('write',write(p))
  for (const text of ['已完成。','https://example.invalid/'+local,local+'.old','folder/'+local,marker('../'+local)])
    assert.deepEqual(await outputs.selected(text),[],text)
  assert.deepEqual(await outputs.selected('[计划](<'+encodeURI(path)+'>)'),[path])
  assert.deepEqual(await outputs.selected('资料 '+local+' 。'),[path])
  assert.deepEqual(await outputs.selected('已完成。',[local]),[path])
  assert.deepEqual(await outputs.selected('已完成。',[path]),[])
  outputs.record('present',{files:[{path:other}]})
  assert.deepEqual(await outputs.selected(''),[])
  outputs.record('present',present(other))
  assert.deepEqual(await outputs.selected(''),[other])
  assert.deepEqual(await outputs.selected(marker(local)),[path,other])
  assert.deepEqual(await outputs.verified([local,other,other]),[path,other])
})

test('scripts may hand over only fresh outputs in the random turn directory, with explicit present or markers',async t=>{
  const {root,file,outputs}=await fixture(t)
  assert.deepEqual(await readdir(root),[])
  assert.match(outputs.outputDir,/^generated\/[0-9a-f-]+$/)
  const local=outputs.outputDir+'/周报 10.zip'
  const path=await file(local)
  const second=await file(outputs.outputDir+'/voice.ogg')
  const third=await file(outputs.outputDir+'/slides.pptx')
  assert.deepEqual(await outputs.selected('请看 [成品](<'+local+'>)'),[])
  assert.deepEqual(await outputs.selected('',[local]),[])
  assert.deepEqual(await outputs.verified([path]),[])
  const selected=await outputs.selected('汇报\n'+marker(local)+'\n'+marker(local))
  assert.deepEqual(selected,[path])
  outputs.record('present',present(second,third))
  assert.deepEqual(await outputs.selected(''),[path,second,third])
  assert.deepEqual(await outputs.verified([second]),[second])
  const next=new TurnFiles(root,id)
  assert.notEqual(next.outputDir,outputs.outputDir)
  next.record('present',present(path))
  assert.deepEqual(await next.selected(marker(local)),[])
})

test('handoff copies verified metadata and the output folder only for the same partner and workspace',async t=>{
  const {root,file,outputs}=await fixture(t)
  const doc=await file(id+'/notes.md')
  const image=await file('generated/portrait.png')
  const first=await file(outputs.outputDir+'/table.xlsx')
  outputs.record('write',write(doc))
  outputs.record('generate_image',records(image))
  for (const bad of [new TurnFiles(root,'new-someone-else'),new TurnFiles(dirname(root),id)]) {
    bad.inherit(outputs)
    assert.notEqual(bad.outputDir,outputs.outputDir)
    assert.equal(bad.hasOutputs(),false)
  }
  const child=new TurnFiles(root,id)
  child.inherit(outputs)
  assert.equal(child.outputDir,outputs.outputDir)
  assert.deepEqual(child.relativePaths(),[id+'/notes.md','generated/portrait.png'])
  assert.deepEqual(await child.selected(marker(child.outputDir+'/table.xlsx'),[id+'/notes.md']),[doc,image,first])
  assert.deepEqual(await child.verified([first,image,first]),[first,image])
  assert.deepEqual(await outputs.verified([first]),[])
  await writeFile(doc,'changed')
  assert.deepEqual(await child.verified([doc,image]),[image])
  assert.deepEqual(await outputs.verified([doc]),[])
})

test('renames, links, hidden entries, traversal and replaced results never become attachments',async t=>{
  const {file,root}=await fixture(t)
  const old=await file('generated/old.pdf')
  await delay(15)
  const job=new TurnFiles(root,id)
  const folder=job.outputDir
  const moved=join(root,folder,'moved.pdf')
  await mkdir(dirname(moved))
  await rename(old,moved)
  const source=await file('new-different/secret.pdf')
  const hard=join(root,folder,'hard.pdf'), alias=join(root,folder,'alias.pdf')
  await link(source,hard)
  await symlink(source,alias)
  await symlink(dirname(source),join(root,folder,'other'))
  const blocked=[folder+'/moved.pdf',folder+'/other/secret.pdf',folder+'/alias.pdf',folder+'/hard.pdf']
  for (const name of ['.hidden','node_modules','__pycache__','companions-anima','.companion-references-old']){
    const path=folder+'/'+name+'/thing.json'
    await file(path)
    blocked.push(path)
  }
  await file(folder+'/inner.pdf')
  blocked.push(folder+'/other/../inner.pdf','generated/../'+folder+'/inner.pdf','../file.txt')
  assert.deepEqual(await job.selected(blocked.map(marker).join('\n')),[])
  const image=await file('generated/portrait.png')
  job.record('generate_image',records(image))
  assert.deepEqual(await job.selected(''),[image])
  await rm(image)
  await writeFile(image,'replaced')
  assert.deepEqual(await job.selected(''),[])
})

test('document results never expose the input, and patch records authorize only completed creations and their edits',async t=>{
  const {file,outputs}=await fixture(t)
  const input=await file(id+'/original.docx')
  const converted=await file(outputs.outputDir+'/output.pdf')
  const notes=await file(id+'/notes.md')
  const scratch=await file(id+'/draft.md')
  const old=await file(id+'/old.md')
  outputs.record('document_convert',{path:input,operation:'convert',format:'pdf',file:converted,bytes:7})
  outputs.record('edit',{path:old,after:'changed',before:'old'})
  outputs.record('apply_patch',{phase:'commit',cancelled:false,operations:[
    {kind:'add',status:'completed',changes:[{path:notes,before:null,after:'new'}]},
    {kind:'add',status:'failed',changes:[{path:scratch,before:null,after:'not applied'}]},
    {kind:'move',status:'completed',changes:[{path:scratch,before:null,after:'moved'}]},
  ]})
  await writeFile(notes,'new text')
  outputs.record('edit',{path:notes,before:'new',after:'new text'})
  assert.deepEqual(await outputs.selected([input,notes,scratch,old].join('\n')),[converted,notes])
})
