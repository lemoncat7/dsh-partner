import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

type Manifest = {
  npm:{ name:string; version:string }
  files:readonly { path:string; sha256:string; bytes:number }[]
}
declare const BGE_MANIFEST: Manifest
type Installation = { modelDir:string; packages:string }
type Command = [string,...string[]]
const ort = '1.31.1', tokenizers = '0.2.0'
const pending = new Map<string, { signal:AbortSignal; task:Promise<Installation> }>()

// Use npm's JS entry on Windows. Spawning a .cmd through a shell would leave
// the actual installer running after cancellation and can misparse DSH paths.
function npmCommand():Command {
  const cli = process.env.npm_execpath
  if (cli && isAbsolute(cli) && basename(cli)==='npm-cli.js' && existsSync(cli)) return [process.execPath, cli]
  if (process.platform!=='win32') return ['npm']
  const folders = [dirname(process.execPath), ...(process.env.PATH??'').split(delimiter)]
  for (const folder of folders) {
    const path = join(folder,'node_modules/npm/bin/npm-cli.js')
    if (isAbsolute(path) && existsSync(path)) return [process.execPath,path]
  }
  throw Error('未找到 npm，无法安装群聊识别模型。')
}

async function run([file,...args]:Command,cwd:string,parent:AbortSignal,timeout:number,env:NodeJS.ProcessEnv) {
  const signal = AbortSignal.any([parent,AbortSignal.timeout(timeout)])
  signal.throwIfAborted()
  // Wait for close before deleting the staging directory, even on abort.
  const ok = await new Promise<boolean>(done=>{
    const child = spawn(file,args,{cwd,stdio:'ignore',windowsHide:true,env})
    const abort = () => child.kill('SIGKILL')
    signal.addEventListener('abort',abort,{once:true})
    child.once('error',()=>{}) // close follows a failed spawn
    child.once('close',code=>{
      signal.removeEventListener('abort',abort)
      done(code===0)
    })
  })
  parent.throwIfAborted()
  return ok && !signal.aborted
}

// Keep native loading out of the DSH process. A missing or incompatible
// platform binary cannot be detected from package.json alone.
const probe = `
  const ort = require('onnxruntime-node')
  const tok = require('@huggingface/tokenizers')
  if (typeof ort.InferenceSession?.create !== 'function' || typeof tok.Tokenizer !== 'function') process.exit(1)
`
async function valid(packages:string,manifest:Manifest,signal:AbortSignal) {
  try {
    if (!(await lstat(packages)).isDirectory()) return false
    for (const [name,version] of [[manifest.npm.name,manifest.npm.version],['onnxruntime-node',ort],['@huggingface/tokenizers',tokenizers]] as const) {
      const dir=join(packages,name)
      if (!(await lstat(dir)).isDirectory()) return false
      const pkg=JSON.parse(await readFile(join(dir,'package.json'),{encoding:'utf8',signal}))
      if (pkg.name!==name || pkg.version!==version) return false
    }
    for (const entry of manifest.files) {
      const file=join(packages,manifest.npm.name,entry.path)
      const info=await lstat(file)
      if (!info.isFile() || info.size!==entry.bytes) return false
      const hash=createHash('sha256')
      for await (const chunk of createReadStream(file,{signal})) hash.update(chunk)
      if (hash.digest('hex')!==entry.sha256) return false
    }
    const env:NodeJS.ProcessEnv={ELECTRON_RUN_AS_NODE:'1'}
    for (const key of ['PATH','SystemRoot','TMPDIR','TEMP','TMP','LD_LIBRARY_PATH']) {
      if (process.env[key]) env[key]=process.env[key]
    }
    return await run([process.execPath,'-e',probe],dirname(packages),signal,20_000,env)
  } catch {
    signal.throwIfAborted()
    return false
  }
}

async function install(folder:string,manifest:Manifest,signal:AbortSignal,refresh:boolean):Promise<Installation> {
  const packages=join(folder,'node_modules')
  const result={packages,modelDir:join(packages,manifest.npm.name)}
  if (!refresh && await valid(packages,manifest,signal)) return result
  signal.throwIfAborted()
  await mkdir(folder,{recursive:true,mode:0o700})
  const stage=await mkdtemp(join(folder,'.prepare-'))
  try {
    await writeFile(join(stage,'package.json'),'{"private":true}',{flag:'wx',mode:0o600,signal})
    const args:Command=[...npmCommand(),'install','--prefix','.','--workspaces=false','--ignore-scripts',refresh?'--prefer-online':'--prefer-offline',
      '--no-audit','--no-fund','--no-save','--no-package-lock','--no-progress',
      manifest.npm.name+'@'+manifest.npm.version,'onnxruntime-node@'+ort,'@huggingface/tokenizers@'+tokenizers]
    if (!await run(args,stage,signal,300_000,{...process.env,ELECTRON_RUN_AS_NODE:'1'})) {
      throw Error('群聊识别依赖安装失败，请检查 npm、网络和磁盘空间。')
    }
    const fresh=join(stage,'node_modules')
    if (!await valid(fresh,manifest,signal)) throw Error('群聊识别模型校验或运行环境自检失败。')
    // Another DSH process may have completed the same install meanwhile.
    if (await valid(packages,manifest,signal)) return result
    signal.throwIfAborted()
    const damaged=join(stage,'damaged')
    try { await rename(packages,damaged) }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error }
    try { await rename(fresh,packages) }
    catch (error) {
      if (await valid(packages,manifest,signal)) return result
      await rename(damaged,packages).catch(()=>{})
      throw error
    }
    return result
  } finally {
    await rm(stage,{recursive:true,force:true,maxRetries:3}).catch(()=>{})
  }
}

function cacheFolder(root:string,manifest:Manifest) {
  return resolve(root,'bge-'+manifest.npm.version+'-ort-'+ort+'-tokenizers-'+tokenizers+'-'+process.platform+'-'+process.arch)
}

// A cheap startup hint for the inactive settings page. Full hash and runtime
// checks remain mandatory before inference or training.
export async function cachedAttention(root:string) {
  if(typeof BGE_MANIFEST==='undefined')return false
  const dir=join(cacheFolder(root,BGE_MANIFEST),'node_modules',BGE_MANIFEST.npm.name)
  try {
    for(const {path,bytes} of BGE_MANIFEST.files) {
      const info=await lstat(join(dir,path))
      if(!info.isFile() || info.size!==bytes)return false
    }
    return true
  } catch {return false}
}

export async function prepareAttention(root:string,signal:AbortSignal,manifest:Manifest=BGE_MANIFEST,refresh=false):Promise<Installation> {
  signal.throwIfAborted()
  const folder=cacheFolder(root,manifest)
  const active=pending.get(folder)
  if (active && !active.signal.aborted) {
    return new Promise((done,fail)=>{
      const abort=()=>fail(signal.reason)
      signal.addEventListener('abort',abort,{once:true})
      active.task.then(done,fail).finally(()=>signal.removeEventListener('abort',abort))
    })
  }
  // A quick disable/re-enable can start a new generation before a cancelled
  // npm process has finished exiting. Never share or erase that new task.
  const task=install(folder,manifest,signal,refresh).finally(()=>{
    if (pending.get(folder)?.signal===signal) pending.delete(folder)
  })
  pending.set(folder,{signal,task})
  return task
}
