import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

type Pin = { version:string; commit:string; sha256:string }
declare const ANIMA_RUNTIMES: Readonly<Record<string,Pin>>
export type Environment = {
  platform:string
  source:'bundled'|'existing'|'missing'
  version?:string
  error?:string
}
const run = promisify(execFile)
const digest = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex')
const binary = process.platform==='win32' ? 'python/python.exe' : 'python/bin/python3'
export const pythonPath = (root:string) => join(root,binary)
export const script = (file:'worker'|'update') => fileURLToPath(new URL('../anima/'+file+'.py',import.meta.url))

export function childEnv(root:string) {
  const env:NodeJS.ProcessEnv = { HOME:root, LANG:'C.UTF-8', PATH:'/usr/local/bin:/usr/bin:/bin' }
  if (process.platform==='win32') {
    const system = process.env.SystemRoot
    if (system) { env.SystemRoot=system; env.PATH=join(system,'System32') }
    for (const name of ['TEMP','TMP']) if (process.env[name]) env[name]=process.env[name]
  }
  return env
}

function platformName() {
  const pair = process.platform+'-'+process.arch
  if (process.platform!=='linux') return pair
  try {
    const header = (process.report.getReport() as {header:{glibcVersionRuntime?:string}}).header
    return pair + (header.glibcVersionRuntime ? '-gnu' : '-musl')
  } catch { return pair }
}
let system:string|undefined
const pending = new Map<string,Promise<Environment>>()
const rootPackage = fileURLToPath(new URL('../runtime/', import.meta.url))

async function present(file:string) {
  try { await lstat(file); return true }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code==='ENOENT') return false
    throw err
  }
}
async function locate(platform:string) {
  // Offline packages carry the same pinned tree. A registry install resolves
  // the optional dependency relative to the server bundle, including pnpm.
  if (await present(join(rootPackage,'runtime.json'))) return rootPackage
  try {
    return dirname(createRequire(import.meta.url).resolve('@lemoncat7/dsh-companions-runtime-'+platform+'/runtime.json'))
  } catch { return }
}

async function verified(file:string, hash:string, max:number) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size>max) throw Error('Invalid runtime file')
  const bytes = await readFile(file)
  if (digest(bytes)!==hash) throw Error('Invalid runtime checksum')
  return bytes
}

async function provision(source:string, stage:string, platform:string, pin:Pin) {
  const folder=await realpath(source)
  const raw=await verified(join(folder,'runtime.json'),pin.sha256,2_000_000)
  const manifest=JSON.parse(raw.toString('utf8'))
  if (manifest.format!==1 || manifest.platform!==platform || manifest.version!==pin.version ||
      manifest.commit!==pin.commit || !manifest.files?.[binary] || !manifest.files['active.json'])
    throw Error('Wrong runtime')
  const files=Object.entries(manifest.files as Record<string,string>)
  if (files.length>10_000) throw Error('Unexpected file count')
  // Only materialize listed bytes, never link an executable or state directory
  // to node_modules. Reinstalling a plugin can remove its previous pnpm path.
  const copy=async () => {
    while (files.length) {
      const [file, hash]=files.pop()!
      if (!(file==='active.json' || file.startsWith('deps/') || file.startsWith('python/') ||
            file.startsWith('versions/'+pin.commit+'/')) ||
          file.includes('\\') || file.includes(':') || file.split('/').some(x=>!x || x==='.' || x==='..'))
        throw Error('Invalid runtime path')
      const src=join(folder,file), dest=join(stage,file)
      if (relative(folder,await realpath(src)).split(/[\\/]/)[0]==='..') throw Error('Invalid runtime link')
      const bytes=await verified(src,hash,80_000_000)
      if (file==='active.json' && JSON.parse(bytes.toString()).commit!==pin.commit) throw Error('Invalid SDK')
      await mkdir(dirname(dest),{recursive:true,mode:0o700})
      await writeFile(dest,bytes,{flag:'wx',mode:file===binary?0o700:0o600})
    }
  }
  // Wait for all outstanding writes before deleting a failed staging tree.
  const copies=await Promise.allSettled(Array.from({length:4},copy))
  if (copies.some(x=>x.status==='rejected')) throw Error('Runtime copy failed')
  const options={cwd:stage,env:childEnv(stage),windowsHide:true,timeout:30_000,maxBuffer:64_000}
  const {stdout}=await run(pythonPath(stage),['-I','-B',script('update'),'--root',stage,'status'],options)
  if (JSON.parse(stdout).commit!==pin.commit) throw Error('Updater cannot read this SDK')
  await run(pythonPath(stage),['-I','-B',script('worker'),'--check',stage,pin.commit],options)
  await writeFile(join(stage,'installed.json'),JSON.stringify({...pin,platform}),{flag:'wx',mode:0o600})
}

async function existing(root:string,platform:string):Promise<Environment> {
  const base:Environment={platform,source:'existing'}
  try {
    const marker=JSON.parse(await readFile(join(root,'installed.json'),'utf8'))
    if (marker.platform===platform && typeof marker.version==='string')
      return {platform,source:'bundled',version:marker.version}
  } catch {}
  return base
}

async function ensure(root:string,platform:string):Promise<Environment> {
  const missing=(error:string):Environment=>({platform,source:'missing',error})
  let stage:string|undefined
  try {
    if (await present(join(root,'active.json'))) return existing(root,platform)
    const pin=ANIMA_RUNTIMES[platform]
    if (!pin) return missing('当前系统还没有匹配的运行包，基础功能可用。')
    const source=await locate(platform)
    if (!source) return missing('未找到对应的平台包。请允许安装可选依赖，或使用含运行环境的离线包。')
    if (await present(root)) {
      if (!(await lstat(root)).isDirectory() || (await readdir(root)).length)
        return missing('已检测到旧引擎文件，已停止安装以保留数据。请检查原环境。')
    }
    await mkdir(dirname(root),{recursive:true,mode:0o700})
    stage=await mkdtemp(join(dirname(root),'.companions-install-'))
    await provision(source,stage,platform,pin)
    if (await present(join(root,'active.json'))) return existing(root,platform)
    // rename() cannot replace a populated directory. Concurrent initializers
    // keep the first completed install and discard their private staging tree.
    await rename(stage,root)
    stage=undefined
    return {platform,source:'bundled',version:pin.version}
  } catch {
    if (await present(join(root,'active.json')).catch(()=>false)) return existing(root,platform)
    return missing('运行包校验或自检失败。请检查磁盘空间、执行权限和平台包版本后重试。')
  } finally {
    if (stage) await rm(stage,{recursive:true,force:true}).catch(()=>{})
  }
}

export function ensureEnvironment(root:string):Promise<Environment> {
  const running=pending.get(root)
  if (running) return running
  const task=ensure(root,system??=platformName()).finally(()=>pending.delete(root))
  pending.set(root,task)
  return task
}
