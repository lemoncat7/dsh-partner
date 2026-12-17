import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { PARTNER_MEDIA_MAX_BYTES, safeMediaName } from '../../../src/channel-message.js'
import { DIRECT_MEDIA_MAX_COUNT } from '../../../src/channels/direct/media.js'
import { WeixinApi } from '../../../src/channels/weixin/api.js'
import { ChannelDeliveryError } from '../channel-files.js'
import type { ChannelAttachment, Incoming } from '../channel-types.js'
import { identifier, type ProtocolFactory } from './protocol.js'
import { wechatItems } from './wechat-media.js'

// The caller selects trusted files for this turn. Reject malformed snapshots
// before delivering the first text bubble, including attachment-only answers.
async function wechatFiles(files:readonly ChannelAttachment[],signal:AbortSignal) {
  if (files.length>DIRECT_MEDIA_MAX_COUNT) throw new ChannelDeliveryError('一轮最多发送 8 个附件，未发送本轮回复。')
  const batch=files.map(file=>({...file}))
  let remaining=PARTNER_MEDIA_MAX_BYTES
  for (const file of batch) {
    signal.throwIfAborted()
    if (!file.path || !isAbsolute(file.path) || !file.name || !file.mediaType ||
        (file.kind!=='image' && file.kind!=='file') ||
        (file.kind==='image' && !/^image\/(?:jpeg|png|gif|webp)$/i.test(file.mediaType)))
      throw new ChannelDeliveryError('微信附件格式不支持，未发送本轮回复。')
    const info=await lstat(file.path).catch(()=>undefined)
    if (!info?.isFile() || !info.size || info.size>remaining)
      throw new ChannelDeliveryError('微信附件不可用、为空或超过 64 MB，未发送本轮回复。')
    remaining-=info.size
    file.name=safeMediaName(file.name)
  }
  return batch
}

export const wechatProtocol:ProtocolFactory=({config,token,check,since})=>{
  let contact:{context:string;at:number}|undefined
  const api = new WeixinApi(config.baseUrl, token)
  const lifetime = new AbortController()
  let timeout = 35_000
  async function sendFile(event:Incoming,file:ChannelAttachment,signal:AbortSignal,guard:()=>void) {
    const active=AbortSignal.any([signal,AbortSignal.timeout(120_000)])
    await api.sendAttachment(config.senderId,file,event.context,active,()=>{ guard();return true })
  }
  return {
    // Only the transport's admitted owner DMs may refresh this context.
    // Never persist a message body or a context token.
    acceptDirect(event) {
      if(!identifier(event.context,8192) || !event.receivedAt || event.receivedAt<(contact?.at??0))return
      contact={context:event.context,at:event.receivedAt}
    },
    notice() {
      const saved=contact
      if(!saved)return
      return {
        context:saved.context,
        valid:()=>contact===saved,
        unconfirmed:()=>{if(contact===saved)contact=undefined},
      }
    },
    async validate(signal) {
      signal.throwIfAborted()
      // iLink has no whoami call. The QR confirmation supplies the bot ID.
      return check(config.accountId)
    },
    async poll(cursor, signal) {
      const response = await api.getUpdates(cursor ?? '', timeout, signal)
      if ((response.ret ?? 0) !== 0 || (response.errcode ?? 0) !== 0)
        throw Error(response.ret === -14 || response.errcode === -14 ? '微信登录已失效，请重新扫码。' : '微信消息同步失败。')
      if (response.msgs !== undefined && !Array.isArray(response.msgs)) throw Error('微信消息列表无效。')
      if (response.get_updates_buf !== undefined && typeof response.get_updates_buf !== 'string')
        throw Error('微信同步游标无效。')
      if (Number.isFinite(response.longpolling_timeout_ms))
        timeout = Math.min(120_000, Math.max(5000, response.longpolling_timeout_ms!))
      const messages: Incoming[] = []
      for (const raw of response.msgs ?? []) {
        const m = raw as typeof raw & { to_user_id?: string; group_id?: string; room_id?: string; message_state?: number; delete_time_ms?:number }
        const senderId = m?.from_user_id
        if (!identifier(senderId) || senderId === config.accountId || (config.senderId && senderId !== config.senderId) ||
            (m.to_user_id && m.to_user_id !== config.accountId) || m.group_id || m.room_id || m.message_type !== 1 ||
            (m.message_state !== undefined && m.message_state !== 2) || !Number.isSafeInteger(m.create_time_ms) ||
            m.create_time_ms! < since || m.create_time_ms! > Date.now() + 60_000 || m.delete_time_ms ||
            !Array.isArray(m.item_list)) continue
        const key = m.message_id ?? m.msg_id ?? m.seq
        if (!identifier(key) && !(typeof key === 'number' && Number.isInteger(key) && key > 0)) continue
        const content = wechatItems(m.item_list,lifetime.signal)
        if (!content) continue
        const id = 'wx:' + key + (typeof key === 'number' && !Number.isSafeInteger(key) ? ':' + m.create_time_ms : '')
        if (!config.senderId) {
          // Offer an ID for explicit approval. No message text, reply token or
          // send permission crosses this boundary before the owner confirms.
          messages.push({ id, senderId, text: '' })
          break
        }
        if (config.allowDirect && identifier(m.context_token, 8192))
          messages.push({ id, senderId, ...content, context: m.context_token,receivedAt:m.create_time_ms! })
      }
      return { cursor: response.get_updates_buf ?? cursor ?? '', messages }
    },
    async send(event, reply, signal, guard) {
      guard()
      try { await api.sendText(config.senderId, reply, event.context, signal) }
      catch { signal.throwIfAborted(); throw Error('微信未确认发送结果。') }
    },
    attachments:{prepare:wechatFiles,send:sendFile},
    async sendAudio(event,{file},signal,guard) {
      const [audio]=await wechatFiles([file],signal)
      guard()
      await sendFile(event,audio!,signal,guard)
      return {confirmed:true}
    },
    close(){lifetime.abort();contact=undefined},
  }
}
