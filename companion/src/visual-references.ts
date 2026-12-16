import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { localPortraits } from './portrait-library.js'
import { isPartnerId, isUpload, maxImageBytes, type Entry } from './shared-state.js'
import type { Roster } from './roster.js'

declare const PORTRAIT_REVISION: string
declare const PORTRAIT_HASHES: Record<string,string>

type Picture = { bytes:Uint8Array; mime:string }
export interface VisualSubjects { card?:boolean; owner?:boolean }
export interface VisualReferences { card?:string; owner?:string; valid():Promise<boolean>; dispose():Promise<void> }

// Keep the same card for pre-catalogue entries as the gallery's legacy draw.
function catalogueId(entry:Entry) {
  if (entry.portrait) return entry.portrait
  const group=entry.group==='child'?'boy':entry.group
  const pool=Object.keys(PORTRAIT_HASHES).filter(key=>key.startsWith(group+'-')).sort()
  let hash=2166136261
  for (const char of entry.id) hash=Math.imul(hash^char.charCodeAt(0),16777619)
  return pool[(hash>>>0)%pool.length]
}

async function cardImage(store:Roster, root:string, entry:Entry, signal:AbortSignal):Promise<Picture> {
  if (isUpload(entry.portrait)) return store.image(entry.portrait)
  const key=catalogueId(entry)
  if (!key || !Object.hasOwn(PORTRAIT_HASHES,key)) throw Error('找不到伙伴当前的卡面。')
  const library=await localPortraits(root)
  const local=await library?.read(PORTRAIT_REVISION+'/'+key,signal)
  if (local) return {bytes:local,mime:'image/webp'}

  // Installations without a local mirror fetch only this pinned public card.
  // No user IDs, uploads, or private URLs are sent to the catalogue.
  const url='https://raw.githubusercontent.com/lemoncat7/dsh-partner/'+PORTRAIT_REVISION+'/companion/portraits/'+key.replace('-','/')+'.webp'
  const timeout=AbortSignal.timeout(8000)
  try {
    const response=await fetch(url,{signal:AbortSignal.any([signal,timeout]),redirect:'error',credentials:'omit'})
    if (response.ok && response.body) {
      const chunks:Uint8Array[]=[]
      let size=0
      for await (const chunk of response.body) {
        size+=chunk.byteLength
        if (size>maxImageBytes) break
        chunks.push(chunk)
      }
      if (size && size<=maxImageBytes) {
        const bytes=Buffer.concat(chunks)
        if (createHash('sha256').update(bytes).digest('base64')===PORTRAIT_HASHES[key]) return {bytes,mime:'image/webp'}
      }
    } else await response.body?.cancel()
  } catch { signal.throwIfAborted() }
  throw Error('伙伴卡面暂时无法读取，请核对图库后再生成。')
}

// The turn policy selects the subjects. No path, filename or user-supplied
// image identifier is accepted from the model. Each invocation owns a
// separate directory and removes only its own newly created files.
export async function prepareVisualReferences(workspacePath:string, store:Roster, id:string,
  subjects:VisualSubjects, signal:AbortSignal):Promise<VisualReferences> {
  signal.throwIfAborted()
  if (!isPartnerId(id) || !(subjects.card || subjects.owner)) throw Error('未指定有效的伙伴参考图。')
  const {entry,identity,version}=store.channelProfile(id)
  if (identity.enabled===false || entry.id!==id) throw Error('伙伴设定已暂停或已更改。')
  const root=await realpath(workspacePath)
  const card=subjects.card?await cardImage(store,root,entry,signal):undefined
  const owner=subjects.owner?store.ownerPhoto(id):undefined
  signal.throwIfAborted()
  const home=join(root,id)
  await mkdir(home,{mode:0o700,recursive:true})
  const unsafe=()=>Error('伙伴参考图目录不可用，请检查工作区。')
  if (!(await lstat(home)).isDirectory() || await realpath(home)!==home) throw unsafe()
  const directory=await mkdtemp(join(home,'.companion-references-'))
  const created:string[]=[]
  let cleanup:Promise<void>|undefined
  const dispose=()=>cleanup??=(async()=>{
    if (await realpath(directory).catch(()=>undefined)!==directory) return
    await Promise.all(created.map(file=>unlink(file).catch(()=>{})))
    await rmdir(directory).catch(()=>{})
  })()
  const checks:Array<()=>Promise<boolean>>=[]
  const result:VisualReferences={dispose,async valid(){
    return !cleanup && (await Promise.all(checks.map(check=>check().catch(()=>false)))).every(Boolean)
  }}
  async function write(name:'card'|'owner', picture:Picture) {
    const path=join(directory,name+(picture.mime==='image/webp'?'.webp':'.png'))
    const file=await open(path,'wx',0o600)
    created.push(path)
    try {
      const stat=await file.stat()
      if (!stat.isFile() || stat.nlink!==1 || await realpath(path)!==path) throw unsafe()
      await file.writeFile(picture.bytes,{signal})
      const current=await lstat(path)
      if (current.ino!==stat.ino || current.dev!==stat.dev || current.nlink!==1) throw unsafe()
      // A second call may reuse these files after a foreground hand-off.
      // Verify metadata and the directory chain without rereading pictures.
      checks.push(async()=>{
        const info=await lstat(path)
        return info.isFile() && info.nlink===1 && info.ino===current.ino && info.dev===current.dev &&
          info.size===current.size && info.ctimeMs===current.ctimeMs && await realpath(path)===path
      })
      result[name]=path
    } finally { await file.close() }
  }
  try {
    if (await realpath(directory)!==directory) throw unsafe()
    if (card) await write('card',card)
    if (owner) await write('owner',owner)
    signal.throwIfAborted()
    if (store.channelProfile(id).version!==version) throw Error('伙伴资料已变更，请重新生成。')
    return result
  } catch(error) {
    await dispose()
    throw error
  }
}
