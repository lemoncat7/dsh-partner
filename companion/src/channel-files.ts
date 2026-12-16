import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PARTNER_MEDIA_MAX_BYTES, safeMediaName } from '../../src/channel-message.js'
import { DIRECT_MEDIA_MAX_COUNT, imageType } from '../../src/channels/direct/media.js'
import { extractOutboundAttachments } from '../../src/channels/outbound-media.js'
import type { ChannelAttachment } from './channel-types.js'

// Only expose confirmed counts. Never put local paths, platform errors or
// untrusted file names into the status shown to the user.
export class ChannelDeliveryError extends Error {
  constructor(message:string, readonly sentText=0, readonly sentAttachments=0) {
    super(message)
    this.name='ChannelDeliveryError'
  }
}

function rejected() {
  return new ChannelDeliveryError('附件不可用或格式不支持，请在 DSH 查看原文件。')
}

// A local Markdown preview is not an attachment. Never pass a stale image
// link or a script's transfer marker to a channel as a successful delivery.
export function hasLocalAttachment(reply:string) {
  return /(?:^|\n)[ \t]*ATTACHMENT:|!?\[[^\]\n]*\]\(\s*<?(?:\/(?!\/)|file:|sandbox:|(?:\.\/)?(?:generated|new-[a-z0-9-]+)\/)/iu.test(reply)
}

// Project only the known outputs. A path in a model's prose cannot request
// another upload. Keep the original text and links in the DSH transcript.
export function deliveryText(root:string, reply:string, files:readonly string[], upload:boolean) {
  if (!files.length) return reply
  const paths=new Set<string>()
  for (const name of files) {
    const path=resolve(root,name)
    const local=relative(root,path)
    for (const value of [path,local,'./'+local]) {
      paths.add(value)
      paths.add(encodeURI(value))
      paths.add(encodeURIComponent(value))
    }
    paths.add(pathToFileURL(path).href)
  }
  // Native replies exclude NUL. Replace full paths before relative ones, so
  // brackets, parentheses and spaces in a filename never break the matcher.
  const ordered=[...paths].filter(Boolean).sort((a,b)=>b.length-a.length)
  const text=reply.split(/(https?:\/\/[^\s<>"')\]]+)/gi).map((part,i)=>{
    if (i%2) return part
    for (const path of ordered) part=part.replaceAll(path,'\0')
    return part.replace(/(?:sandbox:\/?|file:\/\/)?\0/gi,'\0')
      .replace(/!?\[[^\]\n]*\]\(\s*<?\0>?(?:\s+"[^"\n]*")?\s*\)/g,'\0')
      .replace(/[`<]?\0[`>]?/g,'\0')
      .replace(/^[ \t]*(?:(?:[-*+]|\d+\.)[ \t]+)?\0[ \t]*$/gm,'')
      .replaceAll('\0','')
  }).join('').trim()
  if (upload) return text
  return [text.slice(0,15950).replace(/[\uD800-\uDBFF]$/u,''),'当前渠道暂不支持附件，请在 DSH 会话中查看。'].filter(Boolean).join('\n')
}

// The caller authorizes specific outputs from this turn, not prose from the
// model. Keep filenames literal when passing them to the legacy MIME allowlist.
async function select(root:string, names:readonly string[]) {
  const base=resolve(root)
  if (!root || await realpath(base)!==base) throw rejected()
  const paths=new Set<string>()
  for (const name of names) {
    if (!name || name.length>4096 || /[\p{Cc}\p{Bidi_Control}]/u.test(name) ||
        name.split(/[\\/]/).includes('..')) throw rejected()
    const path=resolve(base,name)
    const local=relative(base,path)
    if (!local || isAbsolute(local) ||
        local.split(sep).some(part=>part.startsWith('.') || /^(?:node_modules|__pycache__|companions-anima)$/i.test(part)))
      throw rejected()
    paths.add(path)
  }
  const items=[...paths]
  const manifest=items.map(path=>'[文件](<'+encodeURIComponent(path)+'>)').join('\n')
  const files=await extractOutboundAttachments(manifest,base)
  if (files.length!==items.length || files.some((file,i)=>file.path!==items[i])) throw rejected()
  return files
}

async function snapshot(file:ChannelAttachment, path:string, remaining:number, signal:AbortSignal) {
  signal.throwIfAborted()
  const source=await open(file.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const before=await source.stat({bigint:true})
    if (!before.isFile() || before.nlink!==1n || !before.size || await realpath(file.path)!==file.path) throw rejected()
    if (before.size>remaining) throw new ChannelDeliveryError('一轮附件总大小不能超过 64 MB。')
    const size=Number(before.size)
    const hash=createHash('sha256')
    const target=await open(path,'wx',0o600)
    try {
      // A growing file cannot force an unbounded allocation or overflow the
      // per-reply budget. Hold at most one copy buffer while staging.
      const buffer=Buffer.allocUnsafe(Math.min(size,1024*1024))
      let offset=0
      while (offset<size) {
        signal.throwIfAborted()
        const {bytesRead}=await source.read(buffer,0,Math.min(buffer.length,size-offset),offset)
        if (!bytesRead) throw rejected()
        const chunk=buffer.subarray(0,bytesRead)
        if (!offset && file.kind==='image' && imageType(chunk)!==file.mediaType) throw rejected()
        hash.update(chunk)
        await target.writeFile(chunk,{signal})
        offset+=bytesRead
      }
    } finally { await target.close() }
    const after=await lstat(file.path,{bigint:true})
    if (!after.isFile() || after.dev!==before.dev || after.ino!==before.ino || after.nlink!==1n ||
        after.size!==before.size || after.mtimeNs!==before.mtimeNs || after.ctimeNs!==before.ctimeNs ||
        await realpath(file.path)!==file.path) throw rejected()
    return {size,file:{...file,path,name:safeMediaName(file.name),contentHash:hash.digest('hex')}}
  } finally { await source.close() }
}

// All inputs are staged before any side effect on the channel. Only this
// callback can use the snapshots and a caller's failed send is never retried.
export async function withDeliveryFiles<T>(root:string, files:readonly string[], signal:AbortSignal,
    send:(files:readonly ChannelAttachment[])=>Promise<T>):Promise<T> {
  signal.throwIfAborted()
  if (!files.length) return send([])
  if (files.length>DIRECT_MEDIA_MAX_COUNT) throw new ChannelDeliveryError('一轮最多发送 8 个附件。')
  let directory:string|undefined
  const prepared:ChannelAttachment[]=[]
  try {
    try {
      const selected=await select(root,files)
      signal.throwIfAborted()
      directory=await mkdtemp(join(tmpdir(),'.companions-delivery-'))
      let remaining=PARTNER_MEDIA_MAX_BYTES
      for (const item of selected) {
        const result=await snapshot(item,join(directory,String(prepared.length)),remaining,signal)
        prepared.push(result.file)
        remaining-=result.size
      }
    } catch (error) {
      signal.throwIfAborted()
      throw error instanceof ChannelDeliveryError?error:rejected()
    }
    signal.throwIfAborted()
    return await send(prepared)
  } finally {
    if (directory) await rm(directory,{recursive:true,force:true})
  }
}
