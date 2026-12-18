import { segmentChatInput } from '../../src/chat/protocol.js'
import { audioType, MAX_AUDIO_BYTES } from '../../src/voice/synthesize.js'
// The legacy channel's attachment types reference this DSH event extension.
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { ChannelDeliveryError } from './channel-files.js'
import type { AudioPayload, ChannelConfig, Incoming, Transport } from './channel-types.js'
import { adapterFor } from './channel-adapters/registry.js'
import { validEndpoint } from './channel-adapters/definition.js'
import { identifier, plain, type ProtocolInput, type CheckAccount } from './channel-adapters/protocol.js'

export { ChannelDeliveryError }
export { settleAttention } from './channel-adapters/qq-events.js'

// Only an active local transport can accept a one-use permit. The original
// owner event never travels through the panel, the LLM or another inbound event.
const relayLinks = new WeakMap<Transport, {
  config: ChannelConfig
  active: AbortSignal
  current(event: Incoming): boolean
  check(event: Incoming, signal: AbortSignal): Promise<string>
  grant(event: Incoming, used: string[]): void
}>()

type TransportOptions=Partial<Omit<ProtocolInput,'config'|'token'|'check'>> & {
  rejectGroup?:(group:string)=>void
}
export function createTransport(input:ChannelConfig,token:string,options:TransportOptions={}):Transport {
  const {since=Date.now(),followups,listen,attend,rejectGroup,archived}=options
  const url = new URL(input.baseUrl)
  const config = { ...input, baseUrl: url.href.replace(/\/$/, '') }
  const { channel, senderId } = config
  const adapter = adapterFor(channel)
  if (!validEndpoint(url,channel)) throw Error('渠道服务地址无效。')
  if ((adapter.tokenRequired && !token.trim()) || (!adapter.bindOnFirstMessage && !identifier(senderId)))
    throw Error('缺少渠道令牌或本人账号。')
  let pinned = config.accountId
  const check: CheckAccount = id => {
    if (!identifier(id) || id === senderId || (pinned && id !== pinned)) throw Error('渠道机器人账号无效或已变化。')
    return id
  }
  const transport=adapter.create({config,token,since,check,followups,listen,attend,archived})
  const current=transport.current??(()=>true)
  const authorized=(event:Incoming)=>current(event) && (event.senderId===senderId ||
    (adapter.groups && !!event.groupId && transport.admitGuest?.(event)===true))
  const lifetime = new AbortController()
  const permits = new WeakMap<Incoming, string[]>()
  const reserved = new WeakSet<Incoming>()
  const voiced = new WeakSet<Incoming>()
  let verified = false
  const bound=()=>verified && !!senderId && !config.targetId && config.allowDirect &&
    pinned===config.accountId && !lifetime.signal.aborted
  async function validate(signal: AbortSignal, events?: readonly Incoming[], rejected?: Set<Incoming>) {
    signal.throwIfAborted()
    let account: string
    try {
      account = await transport.validate(signal, events, rejected)
    } catch (error) {
      // A member may leave between admission and the last pre-send check.
      const event = events?.[0]
      if (!rejected && !signal.aborted && event?.groupId && current(event)) rejectGroup?.(event.groupId)
      throw error
    }
    signal.throwIfAborted()
    pinned = check(account)
    verified = true
    return account
  }
  const link:Transport = {
    ...(adapter.notify && transport.acceptDirect && {acceptDirect(event:Incoming) {
      if(!config.allowDirect || event.groupId!==undefined || event.senderId!==senderId ||
        lifetime.signal.aborted || permits.get(event)?.[0]!==pinned || reserved.has(event))return
      transport.acceptDirect!(event)
    }}),
    ...(adapter.notify && transport.notice && {
      notificationReady:()=>bound() && transport.notice?.()?.valid()===true,
      async notify(text:string,signal:AbortSignal,beforeSend:()=>void) {
        const active=AbortSignal.any([signal,lifetime.signal])
        const content=plain(text),lease=transport.notice!()
        const check=()=>{
          active.throwIfAborted()
          if(!content || !bound() || !lease?.valid()) throw Error('私聊连接或授权已变更。')
        }
        check()
        // A notice validates only this private contact. It cannot grant a
        // reply to an inbound message, a group relay or a tool call.
        const target:Incoming={id:'',senderId,text:'',...(lease?.context && {context:lease.context})}
        await validate(active,[target])
        check()
        let attempted=false
        try {
          await transport.send(target,content,active,()=>{
            check()
            beforeSend()
            attempted=true
          })
        } catch(error) {
          if(attempted)lease?.unconfirmed?.()
          throw error
        }
      },
    }),
    validate: (signal, runtime) => validate(AbortSignal.any([signal, lifetime.signal]), runtime && adapter.groups ? [] : undefined),
    ...(transport.groupName && {groupName:transport.groupName}),
    ...(transport.listGroups && {listGroups:(signal:AbortSignal)=>transport.listGroups!(AbortSignal.any([signal,lifetime.signal]))}),
    ...(transport.listVoices && {listVoices:(group:string,signal:AbortSignal)=>
      transport.listVoices!(group,AbortSignal.any([signal,lifetime.signal]))}),
    ...(transport.qqCall && transport.qqLease && {qqCall:transport.qqCall,qqLease:transport.qqLease}),
    ...(transport.updatePolicy && {updatePolicy: transport.updatePolicy}),
    ...(transport.stickers && {stickerCount:(signal:AbortSignal,allowed:(tag:string)=>boolean)=>
      transport.stickers!.count(AbortSignal.any([signal,lifetime.signal]),allowed)}),
    ...(transport.stickers && {async stickerOptions(event:Incoming,signal:AbortSignal) {
      const active=AbortSignal.any([signal,lifetime.signal])
      active.throwIfAborted()
      const eligible=()=>permits.get(event)?.length===1 && !reserved.has(event) && authorized(event)
      if (!eligible()) return []
      const options=await transport.stickers!.options(event,active)
      return eligible() ? options : []
    }}),
    async poll(cursor, signal) {
      const active = AbortSignal.any([signal, lifetime.signal])
      active.throwIfAborted()
      if (!verified) await validate(active, adapter.groups ? [] : undefined)
      const batch = await transport.poll(cursor, active)
      active.throwIfAborted()
      const rejected = adapter.groups && batch.messages.length ? new Set<Incoming>() : undefined
      if (batch.messages.length) await validate(active, batch.messages, rejected)
      // Local attention scoring runs before the membership lookup so passive
      // traffic costs no API calls. An invalid candidate may already appear
      // in the window and in a later candidate's snapshot in this same batch.
      const reset = new Set<string>()
      let directRejected = false
      if (rejected) for (const event of rejected) {
        if (!current(event)) continue
        if (event.groupId) reset.add(event.groupId)
        else directRejected = true
      }
      for (const group of reset) rejectGroup?.(group)
      const seen = new Set<string>()
      const messages = batch.messages.filter(event => {
        if (rejected?.has(event) || seen.has(event.id)) return false
        if (event.groupId && reset.has(event.groupId) && event.attention) {
          if (!event.attention.addressed || event.attention.trigger==='continuation') return false
          const {peer:_peer,relation:_relation,reference:_reference,...rest}=event.attention
          event.attention = {...rest, context: [], timeline: [], reason: '明确点名'}
        }
        seen.add(event.id)
        Object.freeze(event)
        if (!senderId) return adapter.bindOnFirstMessage && !event.text
        if (!authorized(event) || !event.text ||
            (event.groupId ? !adapter.groups || !config.groups.includes(event.groupId) : !config.allowDirect)) return false
        if (!event.wakeOnly) permits.set(event,[pinned])
        return true
      })
      return { cursor: batch.cursor, messages, ...(directRejected && {directRejected: true}) }
    },
    reserveCompletion(event) {
      // A background job may reply once after its foreground acknowledgement.
      // Keep the exact link, bound account, message context and QQ policy epoch.
      lifetime.signal.throwIfAborted()
      const used=permits.get(event)
      if (!used || used.length!==1 || reserved.has(event) || !authorized(event) || event.senderId!==senderId ||
          (event.attention && !event.attention.valid()))
        throw Error('没有可用于后台回复的本人来信。')
      const {media:_media,...address}=event
      const completion=Object.freeze(address)
      transport.copyArrival?.(event,completion)
      reserved.add(event)
      reserved.add(completion)
      permits.set(completion,[...used])
      return completion
    },
    ...(adapter.audio && transport.sendAudio && {async sendAudio(event:Incoming,audio:AudioPayload,signal:AbortSignal,guard:()=>void) {
      const used=permits.get(event)
      if (used?.length!==1 || used[0]!==pinned || !senderId || event.senderId!==senderId ||
          (event.ordinary && (!event.groupId || !config.allGroups?.includes(event.groupId))) ||
          event.mentions || event.wakeOnly || (event.attention && !event.attention.valid()) ||
          reserved.has(event) || !authorized(event) || !permits.delete(event))
        throw Error('没有可用的本人语音回复授权。')
      const active=AbortSignal.any([lifetime.signal,signal])
      const lease=transport.qqLease?.()
      const check=()=>{
        active.throwIfAborted()
        guard()
        if ((lease && !lease()) || !current(event) || (event.attention && !event.attention.valid()))
          throw Error('语音回复授权已变化。')
      }
      // Hold the original permit through revalidation and send. Only an
      // explicit continuation or a known non-delivery may use it again.
      let attempted=false
      try {
        check()
        if (!Buffer.isBuffer(audio.data) || !audio.data.length || audio.data.length>MAX_AUDIO_BYTES ||
            audio.file.kind!=='file' || audioType(audio.data)!==audio.file.mediaType)
          throw Error('需要有效的 WAV 或 MP3 音频。')
        await validate(active,[event])
        check()
        const receipt=await transport.sendAudio!(event,audio,active,()=>{check();attempted=true})
        voiced.add(event)
        if (audio.continuing) permits.set(event,used)
        return receipt
      } catch(error) {
        if (!attempted || (error instanceof Error && 'sendRejected' in error && error.sendRejected===true)) {
          permits.set(event,used)
          throw Object.assign(Error('未能发送本轮语音。'),{sendRejected:true})
        }
        throw error
      }
    }}),
    async send(event, reply, signal, guard, next, segmented, attachments=[],sticker) {
      const peer=next && relayLinks.get(next)
      const active = AbortSignal.any([signal, lifetime.signal,...(peer?[peer.active]:[])])
      active.throwIfAborted()
      const used=permits.get(event)
      if (!used || !permits.delete(event) || !senderId || !authorized(event) || (!plain(reply) && !(attachments.length && reply==='')))
        throw Error('没有可用的本人来信，已停止发送。')
      if (attachments.length && (!adapter.attachments || !transport.attachments ||
          event.groupId!==undefined || !config.allowDirect || event.senderId!==senderId ||
          (adapter.attachments==='images' && attachments.some(file=>file.kind!=='image'))))
        throw new ChannelDeliveryError('当前渠道暂不支持发送附件。')
      const group=event.groupId
      if (next && (reserved.has(event) || event.senderId!==senderId || !peer || !adapter.groups ||
          peer.config.channel!==channel || !group || event.ordinary || event.mentions || event.follow || event.named ||
          (event.attention && !event.attention.addressed) || used.length>=3 ||
          !config.relayGroups?.includes(group) || !peer.config.relayGroups?.includes(group) ||
          !peer.config.groups.includes(group) || peer.config.senderId!==senderId || used.includes(peer.config.accountId)))
        throw Error('未授权的群聊接话。')
      const stillAllowed = () => {
        guard()
        if (!current(event) || (peer && !peer.current(event))) throw Error('QQ 接话设置已变化。')
      }
      stillAllowed()
      const files=attachments.length ? await transport.attachments!.prepare(attachments,active) : []
      const [,target]=await Promise.all([validate(active,[event]),peer?.check(event,active)])
      if (peer && (!target || target!==peer.config.accountId || used.includes(target))) throw Error('接话账号已变化。')
      if (transport.sendVoice && !peer && used.length===1 && !reserved.has(event) && !voiced.has(event) && !files.length &&
          await transport.sendVoice(event,reply,active,stillAllowed,s=>validate(s,[event]))) {
        active.throwIfAborted()
        return
      }
      // Consume one permit for the entire answer. Continue only after each
      // acknowledgement. A partial delivery never restarts or grants a relay.
      const parts=reply?segmentChatInput([{text:reply}],!!segmented):[]
      let sentText=0,sentAttachments=0
      try {
        for (const [index,part] of parts.entries()) {
          active.throwIfAborted()
          if(index)stillAllowed()
          if(!('text' in part))throw Error('渠道仅支持文字回复')
          await transport.send(event,part.text,active,stillAllowed,index===parts.length-1?target:undefined,index===0)
          sentText++
        }
        for(const file of files) {
          active.throwIfAborted()
          await transport.attachments!.send(event,file,active,stillAllowed)
          sentAttachments++
        }
      } catch(error) {
        if (!files.length) throw error
        const status=sentText<parts.length?'文字未全部确认，附件未发送':
          (sentText?'文字已送达，':'')+(sentAttachments?('已确认 '+sentAttachments+' 个附件，其余未确认'):'附件未确认')
        throw new ChannelDeliveryError(status+'，未自动重发。',sentText,sentAttachments)
      }
      if (sentText && sticker && transport.stickers && !peer && used.length===1 && !reserved.has(event)) {
        try { await transport.stickers.send(event,sticker,active,stillAllowed) }
        catch { throw new ChannelDeliveryError('文字已送达，QQ 收藏表情未确认，未自动重发。',sentText) }
      }
      active.throwIfAborted()
      if (peer && target && current(event) && peer.current(event)) peer.grant(event,[...used,target])
    },
    close() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      transport.close()
    },
  }
  if (adapter.groups && config.accountId) relayLinks.set(link,{
    config, active:lifetime.signal, current,
    check: async (event,signal)=>{
      if (!verified) throw Error('接话账号未验证。')
      return validate(signal,[event])
    },
    grant: (event,used)=>permits.set(event,used),
  })
  return link
}
