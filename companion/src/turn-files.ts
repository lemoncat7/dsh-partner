import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const image=/\.(?:png|webp|jpe?g|gif)$/i
const video=/\.(?:mp4|webm|mov)$/i
const audio=/\.(?:mp3|wav|ogg|opus|m4a|flac)$/i
const document=/\.(?:pdf|docx?|xlsx?|pptx?|txt|md|csv|json|zip)$/i
const generators=new Map([
  ['generate_image',image],['edit_image',image],
  ['generate_video',video],['render_video',video],
  ['generate_music',audio],['generate_audio',audio],['generate_voice',audio],['text_to_speech',audio],
  ['generate_document',document],['generate_pdf',/\.pdf$/i],['generate_spreadsheet',/\.(?:xlsx?|csv)$/i],
  ['generate_presentation',/\.pptx?$/i],['generate_archive',/\.zip$/i],
])

type Output={kind:'image'|'generated'|'write'|'presented'; stamp:Promise<string|undefined>}
type Fields=Record<string,unknown>
function fields(value:unknown):value is Fields {
  return !!value && typeof value==='object' && !Array.isArray(value)
}

// Capture identity at the tool receipt, then recheck it before hand-off. No
// file contents, prompts, input files or diagnostic objects live in this map.
async function stamp(path:string,since?:number) {
  const info=await lstat(path,{bigint:true}).catch(()=>undefined)
  if (!info?.isFile() || info.nlink!==1n || !info.size) return
  if (since!==undefined) {
    // Linux file timestamps use a coarse clock. Compare file and directory
    // births on the same clock, allowing a tick of skew from Date.now().
    const dir=await lstat(dirname(path),{bigint:true}).catch(()=>undefined)
    if (!dir?.isDirectory() || !dir.birthtimeNs || dir.birthtimeMs<BigInt(since-16) ||
        !info.birthtimeNs || info.birthtimeNs<dir.birthtimeNs) return
  }
  return [info.dev,info.ino,info.size,info.ctimeNs,info.mtimeNs].join(':')
}

function mentioned(text:string,full:string,local:string) {
  const names=new Set([pathToFileURL(full).href])
  for (const name of [full,local,'./'+local]) {
    names.add(name)
    names.add(encodeURI(name))
    names.add(encodeURIComponent(name))
  }
  for (const name of names) {
    let start=0
    while ((start=text.indexOf(name,start))>=0) {
      const end=start+name.length
      if ((!start || !/[\w./\\%+-]/u.test(text[start-1]!)) &&
        (end===text.length || !/[\w./\\%+-]/u.test(text[end]!))) return true
      start=end
    }
  }
  return false
}

// A trusted result from this turn is the source of authority. The only
// exception for tools without a receipt is a newly created file in this
// turn's random output directory, explicitly selected by present or marker.
export class TurnFiles {
  private readonly outputs=new Map<string,Output>()
  private folder='generated/'+randomUUID()
  private since=Date.now()
  private readonly root:string|undefined
  constructor(cwd?:string, private readonly partner?:string) {
    this.root=cwd?resolve(cwd):undefined
  }
  get outputDir() { return this.folder }
  hasOutputs() { return this.outputs.size>0 }
  relativePaths() { return [...this.outputs.keys()] }
  inherit(source:TurnFiles) {
    if (source===this || !this.root || this.root!==source.root || this.partner!==source.partner) return
    this.folder=source.folder
    this.since=source.since
    for (const [file,output] of source.outputs) if (!this.outputs.has(file)) this.outputs.set(file,output)
  }
  includesImage(files:readonly string[]) {
    return files.some(file=>this.outputs.get(this.local(file)??'')?.kind==='image')
  }

  private local(path:unknown,relativeOnly=false) {
    if (!this.root || typeof path!=='string' || !path || path.length>4096 || path.trim()!==path ||
        /[\p{Cc}\p{Bidi_Control}]/u.test(path) || (relativeOnly && isAbsolute(path)) ||
        path.split(/[\\/]/).includes('..')) return
    const local=relative(this.root,resolve(this.root,path))
    const parts=local.split(sep)
    if (isAbsolute(local) || parts.length<2 || (parts[0]!=='generated' && parts[0]!==this.partner) ||
        parts.some(part=>part.startsWith('.') || /^(?:node_modules|__pycache__|companions-anima)$/i.test(part))) return
    return parts.join('/')
  }

  private add(local:string,kind:Output['kind'],fresh=false) {
    if (!this.root || (this.outputs.size>=64 && !this.outputs.has(local))) return
    this.outputs.set(local,{kind,stamp:stamp(resolve(this.root,local),fresh?this.since:undefined)})
  }

  private present(local:string) {
    const output=this.outputs.get(local)
    if (output) {
      if (output.kind==='write') this.outputs.set(local,{...output,kind:'presented'})
    } else if (local.startsWith(this.folder+'/')) this.add(local,'presented',true)
  }

  record(name:string,value:unknown) {
    if (!this.root) return
    const generator=generators.get(name)
    if (generator && typeof value==='string') {
      try {value=JSON.parse(value)} catch {return}
    }
    if (!fields(value) || value.error || value.isError || value.success===false || value.ok===false) return
    if (generator) {
      if (value.status!==undefined && !/^(?:done|success|succeeded|complete|completed)$/i.test(String(value.status))) return
      const files=Array.isArray(value.files)?value.files:[value.outputPath??value.file??value.path]
      for (const file of files.slice(0,64)) {
        const local=this.local(fields(file)?file.path:file)
        if (!local || !generator.test(local) || (!/^generated\/[^/]+$/u.test(local) && !local.startsWith(this.folder+'/'))) continue
        this.add(local,generator===image?'image':'generated')
      }
      return
    }
    if (name==='present' && Number.isSafeInteger(value.turn) && Array.isArray(value.files)) {
      for (const file of value.files.slice(0,8)) {
        const local=fields(file) && this.local(file.path)
        if (local) this.present(local)
      }
      return
    }
    // DSH's document_convert and document_recalculate report the input as
    // path and an Office Kit temporary result as file. Never attach the input
    // or an out-of-workspace temp path. Copy the final file into outputDir.
    if ((name==='document_convert' || name==='document_recalculate') && value.operation===name.slice(9) &&
        typeof value.format==='string' && typeof value.bytes==='number' && value.bytes>0) {
      const local=this.local(value.file)
      if (local?.startsWith(this.folder+'/') && document.test(local) && local.endsWith('.'+value.format) &&
          local!==this.local(value.path)) this.add(local,'generated',true)
      return
    }
    if (name==='apply_patch' && value.phase==='commit' && value.cancelled===false && Array.isArray(value.operations)) {
      for (const operation of value.operations.slice(0,64)) {
        if (!fields(operation) || operation.status!=='completed' || !Array.isArray(operation.changes)) continue
        for (const change of operation.changes) {
          const local=fields(change) && this.local(change.path)
          if (!local) continue
          if (change.after===null) this.outputs.delete(local)
          else if (typeof change.after==='string' && ((operation.kind==='add' && change.before===null) ||
            (operation.kind==='update' && this.outputs.has(local)))) this.add(local,'write')
        }
      }
      return
    }
    const local=this.local(value.path)
    if (!local) return
    if (name==='write' && (value.operation==='create' || value.operation==='update')) this.add(local,'write')
    if (name==='edit' && this.outputs.has(local) && typeof value.after==='string') this.add(local,'write')
  }

  // Revalidate only already recorded paths selected by a foreground reply.
  // Carry the same receipt through a background hand-off, never re-authorize
  // the path merely because the parent/child echoed it in a reply.
  async verified(paths:readonly string[]) {
    const root=this.root
    if (!root || !this.outputs.size || !paths.length) return []
    const selected=new Set<string>()
    for (const path of paths) {
      const local=this.local(path)
      if (local && this.outputs.has(local)) selected.add(local)
    }
    if (!selected.size || await realpath(root).catch(()=>undefined)!==root) return []
    const files:string[]=[]
    for (const local of selected) {
      const output=this.outputs.get(local)!
      const first=await output.stamp
      const path=resolve(root,local)
      if (first && await realpath(path).catch(()=>undefined)===path && await stamp(path)===first) files.push(path)
    }
    return files
  }

  async selected(text:string,relativePaths:readonly string[]=[]) {
    if (!this.root || (!this.outputs.size && !text.includes('ATTACHMENT:'))) return []
    const picks=new Set(relativePaths.map(path=>this.local(path,true)))
    const prose=text.replace(/^[ \t]*ATTACHMENT:[ \t]*([^\r\n]*)$/gm,(_,name:string)=>{
      const local=this.local(name.trim().replace(/^<(.*)>$/u,'$1'),true)
      if (local) {
        this.present(local)
        picks.add(local)
      }
      return ''
    }).replace(/https?:\/\/[^\s<>"')\]]+/giu,'')
    const selected:string[]=[]
    for (const [local,output] of this.outputs) {
      if (output.kind!=='write' || picks.has(local) || mentioned(prose,resolve(this.root,local),local)) selected.push(local)
    }
    return this.verified(selected)
  }
}
