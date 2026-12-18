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
export type QQMediaPart=DirectMedia & {kind:keyof typeof hints;sticker?:true}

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
  const sticker=part.type==='mface' || (part.type==='image' &&
    (data.sub_type===1 || data.sub_type==='1' || data.subType===1 || !!data.emoji_id))
  const media=qqMediaPart(part.type==='mface'?{type:'image',data}:part,origin)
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
  return {...media,kind:media.kind,...(sticker && {sticker:true})}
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
  return refs.map(ref=>ref.sticker?'[表情包]':hints[ref.kind]).join(' ')
}

// The optional group window holds positions and types only. Do not retain
// signed URLs, filenames, bytes or quote-supplied metadata for passive posts.
export function referenceMedia(parts:QQMediaPart[],connection:OneBotConnection,config:ChannelConfig,account:string,
  sender:string,group:string,valid:()=>boolean,id:string,time:number):IncomingMedia|undefined {
  const positions=parts.flatMap(({qq,kind})=>qq?[{index:qq.index,kind}]:[])
  if (positions.length!==parts.length) return
  return {
    async receive(signal,guard) {
      const live=AbortSignal.any([signal,AbortSignal.timeout(12000)])
      const check=()=>{
        live.throwIfAborted()
        guard()
        if (!valid() || !config.attentionGroups?.includes(group) ||
            (sender!==config.senderId && !config.communityGroups?.includes(group))) throw Error('群附件来源已失效。')
      }
      check()
      // The ordinary admission already checks the owner and current sender.
      // A referenced guest can be a third person, so check the original author.
      if (sender!==config.senderId) {
        const member=await connection.call('get_group_member_info',{group_id:Number(group),user_id:Number(sender)},live,check)
        check()
        if (qqIdText(member?.user_id)!==sender || qqIdText(member?.group_id)!==group) throw Error('群成员已变更。')
      }
      const row=await connection.call('get_msg',{message_id:Number(id)},live,check)
      check()
      if (!belongs(config,row,{group_id:group},true) || qqIdText(row?.message_id)!==id ||
          (row.time!==undefined && row.time!==time) || row.anonymous || row.anonymous_flag ||
          qqIdText(row.user_id??row.sender?.user_id)!==sender ||
          (row.sender?.user_id!==undefined && qqIdText(row.sender.user_id)!==sender) ||
          !Array.isArray(row.message)) throw Error('群附件原消息已变更。')
      const refs=positions.map(({index,kind})=>{
        const item=incomingPart(row.message[index],id,index,sender)
        if (!item || item.kind!==kind) throw Error('原附件已变更。')
        return item
      })
      return offerMedia(refs,connection,config,account,sender,group,valid).receive(signal,guard)
    },
  }
}
