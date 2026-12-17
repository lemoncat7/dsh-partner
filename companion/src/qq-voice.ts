import { OneBotApiError, type OneBotConnection } from '../../src/channels/qq/connection.js'
import { qqMediaUrl } from '../../src/channels/qq/transport.js'
import { validQqId } from '../../src/channels/qq/settings.js'
import type { ChannelConfig, Incoming } from './channel-types.js'
import { canStoreExchange } from './memory.js'

// Only the current, original message can ask to speak. Explanations about
// voice settings, quoted instructions and ambiguous requests stay as text.
export function requestsVoice(text:string) {
  if (text.length>240 || !canStoreExchange(text)) return false
  const input=text.normalize('NFKC').replace(/[ \t]+/gu,'')
  if (/^(?:你)?(?:能不能|能|可以|会)(?:发语音|(?:用)?语音回复)(?:消息)?(?:[吗嘛?]|$)/u.test(input)) return false
  const request=input.replace(/^(?:请你?|麻烦你?|你|能不能|能否|能|可以|帮我|再|给我){0,4}/u,'')
  if (/[\p{Cc}\p{Bidi_Control}@<>]|别|勿|取消|停止|关闭|禁用|文字|转发|私发|转给|给(?:他|她|别人)|为什么|怎么|设置|功能|支持|测试|算了|不要|不用|不想|不能|不发|不许|不需要|不了|说不清|是什么意思/u.test(request)) return false
  if (/^(?:用语音(?:来|跟我|给我)?(?:说|讲|读|念|告诉我)|(?:发|回|来)一?[条段个]?语音说)/u.test(request)) return true
  const core=request.replace(/(?:吧|呀|啊|嘛|吗|呗|好吗|可以吗)?[.!?。]*$/u,'')
  return /^(?:(?:用)?语音(?:回复我?|回答我?|回我)(?:一下)?|(?:发|回|来)一?[条段个]?语音(?:消息)?(?:给我听听|给我|回我)?)(?:[,:].+)?$/u.test(core)
}

export const validVoiceId=(v:unknown):v is string=>typeof v==='string' && /^[\p{L}\p{N}_.:-]{1,200}$/u.test(v)
// A generic OneBotApiError also represents an async acknowledgement
// (retcode 1). Only explicit unsupported-operation codes allow a fallback.
export function voiceUnsupported(error:unknown) {
  return error instanceof OneBotApiError && [404,501,1404,10002,10003,-32601].includes(Number(error.retcode))
}
function choices(rows:unknown) {
  if (!Array.isArray(rows)) throw Error('QQ 未返回可用的音色列表。')
  const voices:{id:string;name:string}[]=[], seen=new Set<string>()
  for (const row of rows) {
    if (!Array.isArray(row?.characters)) continue
    for (const item of row.characters) {
      const key=item?.character_id, name=item?.character_name
      if (!validVoiceId(key) || seen.has(key) || typeof name!=='string' || !name.trim() || name.length>80 ||
          /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}<>]/u.test(name)) continue
      if (voices.length===100) return {voices,truncated:true}
      voices.push({id:key,name:name.trim()})
      seen.add(key)
    }
  }
  return {voices,truncated:false}
}

function policy(config:ChannelConfig) {
  const groups=new Set(config.groups.filter(g=>typeof g==='string' && validQqId(g)))
  const source=config.replyVoiceGroupId
  return {groups,enabled:config.replyVoiceEnabled===true,character:config.voiceCharacter,
    source:source && groups.has(source)?source:undefined}
}

// Keep the private synthesis source distinct from the set of groups allowed
// to receive messages. Neither a catalog read nor a model reply grants a send.
export class QQVoice {
  private settings:ReturnType<typeof policy>
  private changedAt=0
  private readonly pending=new Map<string,Promise<ReturnType<typeof choices>>>()
  private readonly owner:string
  constructor(config:ChannelConfig,private connection:OneBotConnection,
      private online:(signal:AbortSignal)=>Promise<string>,private messageId:(v:unknown)=>boolean) {
    this.owner=config.senderId
    this.settings=policy(config)
  }
  update(config:ChannelConfig) {
    const next=policy(config), old=this.settings
    if (old.enabled===next.enabled && old.character===next.character && old.source===next.source &&
        old.groups.size===next.groups.size && [...next.groups].every(g=>old.groups.has(g))) return
    this.settings=next
    this.changedAt=Date.now()
  }
  private async source(group:string,signal:AbortSignal,guard:()=>void) {
    const [joined,member]=await Promise.all([
      this.connection.call('get_group_list',{},signal,guard),
      this.connection.call('get_group_member_info',{group_id:Number(group),user_id:Number(this.owner)},signal,guard),
    ])
    const matches=(value:unknown,expected:string)=>value===expected || value===Number(expected)
    if (!Array.isArray(joined) || !joined.some(g=>matches(g?.group_id,group)) ||
        !matches(member?.user_id,this.owner) || !matches(member?.group_id,group)) throw Error('QQ 音色来源群已不可用。')
  }
  async list(group:string,signal:AbortSignal) {
    signal.throwIfAborted()
    const settings=this.settings
    const guard=()=>{
      if (settings!==this.settings || !settings.groups.has(group)) throw Error('请先在 QQ 渠道中授权音色来源群。')
    }
    guard()
    const read=async()=>{
      const active=AbortSignal.any([signal,AbortSignal.timeout(10_000)])
      await this.online(active)
      await this.source(group,active,guard)
      const rows=await this.connection.call('get_ai_characters',{group_id:Number(group),chat_type:1},active,guard)
      await this.online(active)
      active.throwIfAborted()
      guard()
      return choices(rows)
    }
    // Coalesce concurrent UI reads, without retaining a catalog after a grant changes.
    if (!this.pending.has(group)) this.pending.set(group,read().finally(()=>this.pending.delete(group)))
    const result=await this.pending.get(group)!
    signal.throwIfAborted()
    guard()
    return result
  }
  async send(event:Incoming,received:number,text:string,signal:AbortSignal,guard:()=>void,
      recheck:(signal:AbortSignal)=>Promise<string>) {
    const settings=this.settings, character=settings.character
    const group=event.groupId, source=group??settings.source
    if (!settings.enabled || received<=this.changedAt || !source || !settings.groups.has(source) ||
        !validVoiceId(character) || event.mentions || event.follow || event.ordinary ||
        (event.attention && !event.attention.addressed) || event.senderId!==this.owner ||
        !requestsVoice(event.text) || !text.trim() || text.length>240 || !canStoreExchange(text) ||
        /[\p{Cc}\p{Bidi_Control}@＠\[\]【】<>\\/`]|ATTACHMENT:|\bDSH\b/iu.test(text)) return false
    const active=AbortSignal.any([signal,AbortSignal.timeout(20_000)])
    let revoked=false,sending=false
    const authorized=()=>{
      try { guard() } catch (error) { revoked=true; throw error }
      if (settings!==this.settings) throw Error('QQ 语音配置已变化。')
    }
    const beforeSend=()=>{authorized();sending=true}
    const args={group_id:Number(source),character,text:text.trim(),chat_type:1}
    try {
      let result
      if (group) {
        // This permit has just passed the ordinary sender and group checks.
        result=await this.connection.call('send_group_ai_record',args,active,beforeSend)
      } else {
        await this.source(source,active,authorized)
        const media=await this.connection.call('get_ai_record',args,active,authorized)
        if (typeof media!=='string' || media.length>4096 || /[\p{C}\s]/u.test(media)) throw Error()
        const file=qqMediaUrl(media).href
        await recheck(active).catch(error=>{revoked=true;throw error})
        result=await this.connection.call('send_private_msg',
          {user_id:Number(this.owner),message:[{type:'record',data:{file}}]},active,beforeSend)
      }
      if (!this.messageId(result?.message_id)) throw Error()
      return true
    } catch (error) {
      signal.throwIfAborted()
      if (revoked) throw error
      // A missing receipt, disconnect or async OneBot response may already
      // have delivered the recording. Never turn it into a second message.
      if (sending && !voiceUnsupported(error))
        throw Error('QQ 语音发送结果未确认，未自动重发。')
      guard()
      await recheck(signal)
      return false
    }
  }
}
