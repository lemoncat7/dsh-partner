import { PARTNER_MEDIA_MAX_BYTES, type PartnerInboundAttachment } from '../../../src/channel-message.js'
import { DIRECT_MEDIA_MAX_COUNT } from '../../../src/channels/direct/media.js'
import { prepareWeixinMedia } from '../../../src/channels/weixin/media.js'
import type { WeixinRawItem } from '../../../src/channels/weixin/types.js'
import type { Incoming, IncomingMedia } from '../channel-types.js'
import { fileMediaType, identifier, plain } from './protocol.js'

type Reader = NonNullable<ReturnType<typeof prepareWeixinMedia>>
const fields = ['text_item', 'image_item', 'voice_item', 'file_item', 'video_item'] as const
const labels = ['', '[图片]', '[语音]', '[文件]', '[视频]']
// iLink VoiceItem.encode_type. Preserve the actual codec, including raw SILK.
const codecs = ['bin', 'pcm', 'adpcm', 'bin', 'speex', 'amr', 'silk', 'mp3', 'ogg']

function validName(name:unknown):name is string {
  return typeof name==='string' && name.length<=1024 && !/[\p{Cc}\p{Bidi_Control}]/u.test(name)
}

function reader(item:WeixinRawItem): Reader|undefined {
  const {image_item:image, file_item:file, voice_item:voice, video_item:video} = item
  const media = (image ?? file ?? voice ?? video)?.media
  if (!media || (!media.full_url && !media.encrypt_query_param) ||
      (media.full_url !== undefined && media.full_url !== '' && !identifier(media.full_url,8192)) ||
      (media.encrypt_query_param !== undefined && media.encrypt_query_param !== '' && !identifier(media.encrypt_query_param,8192)) ||
      (media.encrypt_type !== undefined && media.encrypt_type !== 0 && media.encrypt_type !== 1) ||
      (media.aes_key !== undefined && typeof media.aes_key !== 'string') ||
      (image?.aeskey !== undefined && typeof image.aeskey !== 'string') ||
      (!image && !media.aes_key)) return

  if (image) {
    if (image.filename !== undefined && !validName(image.filename)) return
    return prepareWeixinMedia(item)
  }
  let name:string, contentType:string
  if (file) {
    name=file.file_name || file.filename || '微信文件.bin'
    if (!validName(name)) return
    contentType=file.content_type || ''
    if (typeof contentType!=='string' || contentType.length>128 || contentType==='application/octet-stream' ||
        !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)) contentType=fileMediaType(name)
  } else if (voice) {
    const type=voice.encode_type ?? 6
    if (!Number.isInteger(type) || type<0 || type>=codecs.length) return
    const codec=codecs[type]!
    name='微信语音.'+codec
    contentType=codec==='mp3' ? 'audio/mpeg' : codec==='bin' ? 'application/octet-stream' : 'audio/'+codec
  } else {
    name='微信视频.mp4'
    contentType='video/mp4'
  }
  return prepareWeixinMedia({type:4,file_item:{media,file_name:name,content_type:contentType}})
}

function deferred(readers:Reader[],lifetime:AbortSignal):IncomingMedia {
  return Object.freeze({
    async receive(signal:AbortSignal,guard:()=>void) {
      const active=AbortSignal.any([signal,lifetime,AbortSignal.timeout(120_000)])
      const check=()=>{ active.throwIfAborted(); guard() }
      const files:PartnerInboundAttachment[]=[]
      let remaining=PARTNER_MEDIA_MAX_BYTES
      check()
      for (const read of readers) {
        // Reject the whole batch on failure. CDN descriptors and crypto errors
        // must never become part of the model prompt or the reply.
        let file:PartnerInboundAttachment
        try { file=await read(active,remaining) }
        catch { check(); throw Error('微信附件下载或解密失败，请确认附件有效且总大小不超过 64 MB。') }
        check()
        files.push(file)
        remaining-=file.data.byteLength
      }
      return files
    },
  })
}

// Validate the complete message before queuing any work. No CDN access occurs
// during polling, deduplication, pairing or direct-message authorization.
export function wechatItems(items:WeixinRawItem[],lifetime:AbortSignal):Pick<Incoming,'text'|'media'>|undefined {
  const texts:string[]=[], hints:string[]=[], readers:Reader[]=[]
  let declared=0
  for (const item of items) {
    if (!item || typeof item!=='object' || !item.type || !Number.isInteger(item.type) ||
        (item.is_completed!==undefined && item.is_completed!==true) || 'ref_msg' in item ||
        'tool_call_start_item' in item || 'tool_call_result_item' in item) return
    const field=fields[item.type-1]
    if (!field || !item[field] || fields.some(other=>other!==field && other in item)) return
    const text=item.text_item?.text ?? item.voice_item?.text
    if (field==='text_item' || text!==undefined) {
      if (typeof text!=='string') return
      texts.push(text)
    }
    if (field==='text_item') continue
    if (readers.length>=DIRECT_MEDIA_MAX_COUNT) return
    const length=item.file_item?.len ?? item.image_item?.mid_size ?? item.video_item?.video_size
    if (length!==undefined) {
      if ((typeof length!=='string' && typeof length!=='number') || !/^\d{1,9}$/.test(String(length))) return
      // File lengths are plaintext, while mid_size/video_size include up to
      // one AES block of padding. The reader enforces actual cumulative bytes.
      const encrypted=item.video_item || item.image_item?.aeskey || item.image_item?.media?.aes_key
      declared+=Math.max(0,Number(length)-(encrypted?16:0))
      if (declared>PARTNER_MEDIA_MAX_BYTES) return
    }
    let read:Reader|undefined
    try { read=reader(item) } catch { return }
    if (!read) return
    readers.push(read)
    hints.push(labels[item.type-1]!)
  }
  const body=texts.join('\n')
  const text=plain(body)
  if (!text && (!/^[ \r\n\t]*$/.test(body) || !readers.length || body.length>16_000)) return
  return { text:text || hints.join(' '), ...(readers.length && {media:deferred(readers,lifetime)}) }
}
