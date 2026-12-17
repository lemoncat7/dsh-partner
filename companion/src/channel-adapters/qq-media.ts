import { createHash } from 'node:crypto'
import { PARTNER_MEDIA_MAX_BYTES, type PartnerInboundAttachment } from '../../../src/channel-message.js'
import { DIRECT_MEDIA_MAX_COUNT, type DirectMedia } from '../../../src/channels/direct/media.js'
import type { OneBotConnection } from '../../../src/channels/qq/connection.js'
import { qqMediaPart } from '../../../src/channels/qq/message.js'
import { qqMediaUrl, receiveQqMedia } from '../../../src/channels/qq/transport.js'
import type { ChannelConfig, IncomingMedia } from '../channel-types.js'
import { belongs, qqIdText, qqObject } from '../qq-scope.js'
import { fileMediaType, identifier } from './protocol.js'

const hints={image:'[图片]',file:'[文件]',video:'[视频]',record:'[语音]'}
export type QQMediaPart=DirectMedia & {kind:keyof typeof hints}

export function groupUpload(raw:any):boolean {
  return raw?.post_type==='notice' && raw.notice_type==='group_upload'
}

// SnowLuma may report the same upload as both an event and a file message.
// Never expose the opaque file handle itself as a message ID.
export function uploadId(ref:QQMediaPart,sender:string,time:number) {
  if (ref.kind==='file' && ref.fileId)
    return 'upload-'+createHash('sha256').update(JSON.stringify([sender,ref.fileId,time])).digest('hex').slice(0,32)
}

export function incomingPart(part:any,id:unknown,index:number,senderId:string):QQMediaPart|undefined {
  const data=part?.data
  if (!qqObject(data)) return
  const messageId=Number(id)
  const origin=Number.isSafeInteger(messageId) && messageId!==0 ? {messageId,index,senderId} : undefined
  const media=qqMediaPart(part,origin)
  if (!media?.kind) return
  const size=data.file_size??data.size
  if (size!==undefined) {
    if ((typeof size!=='number' && typeof size!=='string') || !/^\d{1,9}$/.test(String(size))) return
    media.size=Number(size)
  }
  if (data.url!=null && data.url!=='') {
    if (!identifier(media.source,8192)) return
    try { qqMediaUrl(media.source) } catch { return }
  }
  if (media.kind==='file') {
    if (!media.source && !identifier(media.fileId,4096)) return
    if (typeof data.busid==='string' && /^\d{1,9}$/.test(data.busid)) media.busid=Number(data.busid)
    if (media.name && (media.name.length>1024 || /[\\/:?\p{Cc}\p{Bidi_Control}]/u.test(media.name) ||
        media.name===media.fileId || media.name===media.fileHash)) delete media.name
  } else {
    // file is an opaque OneBot media key, never a local path or a fetch URL.
    if (!media.source && (!origin || !(media.fileId ||
        (identifier(data.file,4096) && !/[\\/:]/.test(data.file))))) return
    delete media.name
  }
  return {...media,kind:media.kind}
}

function describe(file:PartnerInboundAttachment,ref:QQMediaPart) {
  if (!file.data.length || (ref.kind==='image' && file.kind!=='image')) throw Error('无效的 QQ 附件。')
  if (file.kind==='image') return
  if (ref.kind==='record') {
    // QQ voice clips often carry no MIME header. Preserve raw SILK/AMR
    // and label the original codec without pretending it was transcoded.
    const header=Buffer.from(file.data.subarray(0,16)).toString('latin1')
    const codec=/^\x02?#!SILK_V3/.test(header)?'silk':header.startsWith('#!AMR')?'amr':
      header.startsWith('OggS')?'ogg':header.startsWith('ID3')?'mp3':
      header.startsWith('RIFF') && header.slice(8,12)==='WAVE'?'wav':
      file.mediaType==='audio/mpeg'?'mp3':file.mediaType?.match(/^audio\/(silk|amr|wav|ogg|mp3|flac)$/i)?.[1]??'bin'
    file.name='QQ语音.'+codec
    if (codec!=='bin') file.mediaType=codec==='mp3'?'audio/mpeg':'audio/'+codec
  }
  if (file.mediaType==='application/octet-stream') file.mediaType=fileMediaType(file.name)
}

export function offerMedia(refs:QQMediaPart[],connection:OneBotConnection,config:ChannelConfig,accountId:string,
  senderId:string,groupId:string|undefined,valid:()=>boolean):IncomingMedia {
  const sender=groupId?'group:'+groupId+':'+senderId:senderId
  const room=groupId?{group_id:groupId}:{user_id:senderId}
  return Object.freeze({
    async receive(signal:AbortSignal,guard:()=>void) {
      const lifetime=AbortSignal.any([signal,AbortSignal.timeout(120_000)])
      const active=()=>{
        lifetime.throwIfAborted()
        if (!valid()) throw Error('QQ 连接或授权已变更。')
      }
      const check=()=>{ active(); guard() }
      check()
      try {
        const files=await receiveQqMedia({sender,media:refs},lifetime,{
          accountId,check,active,
          async call(action,params) {
            const response=await connection.call(action,params,lifetime,check)
            check()
            if (action==='get_msg' && (!belongs(config,response,room,false) ||
                (response?.user_id!==undefined && qqIdText(response.user_id)!==senderId)))
              throw Error('无法核对 QQ 附件原会话。')
            return response
          },
        })
        check()
        files.forEach((file,i)=>describe(file,refs[i]!))
        return files
      } catch {
        check()
        throw Error('QQ 附件下载或校验失败，请确认附件有效且总大小不超过 64 MB。')
      }
    },
  })
}

export function mediaHint(refs:QQMediaPart[]) {
  if (refs.length>DIRECT_MEDIA_MAX_COUNT || refs.reduce((sum,ref)=>sum+(ref.size??0),0)>PARTNER_MEDIA_MAX_BYTES) return
  return refs.map(ref=>hints[ref.kind]).join(' ')
}
