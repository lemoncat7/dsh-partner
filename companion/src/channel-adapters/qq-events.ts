import type { OneBotConnection } from '../../../src/channels/qq/connection.js'
import { validQqId } from '../../../src/channels/qq/settings.js'
import type { Attend, ChannelConfig, FollowContext, Incoming, Recipient } from '../channel-types.js'
import type { QQFollowups, QQListener } from '../channel-follow.js'
import { qqFaceLabel } from '../qq-faces.js'
import { qqIdText } from '../qq-scope.js'
import { plain, type ArchivedGroup } from './protocol.js'
import { groupUpload, incomingPart, mediaHint, offerMedia, referenceMedia, uploadId, type QQMediaPart } from './qq-media.js'

export function qqId(value:unknown) {
  const id=qqIdText(value)
  return validQqId(id)?id:undefined
}
export function qqMessageId(value: unknown) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) ||
    (typeof value === 'string' && /^-?[1-9]\d{0,18}$/.test(value))
}

const attentionPriority={fallback:1,gray:2,reply:3,'check-name':4,continuation:5,skip:0,name:0,supplement:0}

// Settle local scores before the OneBot membership lookup or send permits.
// A skipped line can still wake an archived DSH session, without a reply.
export async function settleAttention(messages:Incoming[]) {
  const pending=await Promise.all(messages.map(m=>m.attention?.decision))
  const routes=pending.map((route,i)=>{
    const attention=messages[i]!.attention
    if(!attention)return
    if(!attention.valid())return null
    // A saturated/offline worker can fall back synchronously. These are
    // still optional comments, not individually addressed messages.
    return route??(attention.addressed?undefined:'fallback')
  })
  // Keep every directed message. A live exchange takes precedence over
  // volunteering a separate comment on chatter in the same batch.
  const selected=new Map<string,{index:number;priority:number}>()
  for(const [i,m] of messages.entries()) {
    const route=routes[i]
    const priority=route && attentionPriority[route]
    if(!priority)continue
    const group=m.groupId!
    if(priority>=(selected.get(group)?.priority??0))selected.set(group,{index:i,priority})
  }
  return messages.filter((m,i)=>{
    if(!m.attention)return true
    const route=routes[i]
    delete m.attention.decision
    if(route===null)return false
    if(route==='skip' || (route && route!=='continuation' && attentionPriority[route] && selected.get(m.groupId!)?.index!==i)) {
      if(!m.archivedGroup)return false
      delete m.attention
      delete m.media
      m.wakeOnly=true
    } else if(route==='supplement'){
      // A possible addition to a pending question is not a fresh mention.
      m.attention.addressed=false
      m.attention.trigger=route
    } else if(route==='name' || route==='check-name' || route==='continuation'){
      // A continuation is anchored to an actual reply to this sender in
      // this room. Admit it like a quote, even in a busy polling batch.
      m.attention.addressed=route!=='check-name'
      m.attention.trigger=route
    } else if(route==='gray')m.attention.reason='接话时机不明确，优先旁听，合适时才参与'
    else if(route==='reply')m.attention.reason='可能适合参与当前群话题，也可以保持沉默'
    return true
  })
}

export function qqEvent(raw: any, account: string, config: ChannelConfig, since: number, followups:QQFollowups,
  follow?:FollowContext, listen?:QQListener, attend?:Attend,connection?:OneBotConnection, archived?:ArchivedGroup,
  mediaLease?:()=>boolean): Incoming | undefined {
  const upload=groupUpload(raw)
  if (upload) {
    const file=raw.file
    if (typeof file?.id!=='string' || !file.id) return
    raw={...raw,post_type:'message',message_type:'group',sub_type:'normal',message_id:undefined,
      message:[{type:'file',data:{file_id:file.id,name:file.name,file_size:file.size,busid:file.busid}}]}
  }
  const sender=qqId(raw?.user_id)
  const groupId=qqId(raw?.group_id)
  const member=sender!==config.senderId
  if (raw?.post_type !== 'message' || qqId(raw.self_id) !== account || raw.anonymous != null ||
      raw.anonymous_flag || !sender || sender===account ||
      (member && (raw.message_type!=='group' || !groupId || !config.communityGroups?.includes(groupId))) ||
      (raw.sender !== undefined && qqId(raw.sender?.user_id) !== sender) ||
      !Number.isSafeInteger(raw.time) || raw.time < since || raw.time * 1000 > Date.now() + 60_000) return
  let id = raw.message_id
  if (!upload && !qqMessageId(id)) return
  const track=!!groupId && !!attend && config.attentionGroups?.includes(groupId)
  let recipient:Recipient|undefined
  let quotedId:string|undefined, author:string|undefined
  if (raw.message_type === 'private') {
    if (!config.allowDirect || raw.sub_type !== 'friend' || (raw.group_id != null && raw.group_id !== 0) ||
        (raw.target_id != null && qqId(raw.target_id) !== account)) return
  } else if (raw.message_type !== 'group' || raw.sub_type !== 'normal' ||
             !groupId || !config.groups.includes(groupId)) return

  // A literal CQ string, quote, forwarded message or display name is never
  // evidence that the owner addressed this account.
  const mentions = new Set<string>()
  const media:QQMediaPart[]=[]
  let quoted = false
  let hasFace = false
  let body = ''
  if (!groupId && typeof raw.message === 'string') body = raw.message
  else if (Array.isArray(raw.message) && raw.message.length <= 128) {
    for (const [index,part] of raw.message.entries()) {
      if (part?.type === 'text' && typeof part.data?.text === 'string') body += part.data.text
      // A reply marker or native emoji may accompany an owner's own text.
      // Never fetch the quote or turn its metadata into a prompt.
      else if (!groupId && part?.type === 'reply' && !quoted && qqMessageId(part.data?.id)) quoted = true
      else if (part?.type === 'face') {
        const label=qqFaceLabel(part.data?.id)
        if (!label || (groupId && !config.facesEnabled)) return
        hasFace=true
        if (config.facesEnabled) body+=label
      } else if (groupId && part?.type === 'at') {
        const target=qqId(part.data?.qq)
        if (!target || (!track && target!==account && !config.relayGroups?.includes(groupId))) return
        mentions.add(target)
        if (mentions.size>3) return
      } else if (track && groupId && part?.type==='reply' && !recipient && qqMessageId(part.data?.id)) {
        quotedId=String(part.data.id)
        author=qqId(connection?.quotedAuthor(groupId,quotedId,account))
        recipient=!author?'unknown':author===account?'self':'other'
      } else {
        if (!connection || !mediaLease) return
        const item=incomingPart(part,id,index,sender)
        if (!item) return
        media.push(item)
      }
    }
  }
  const hints=mediaHint(media)
  if (hints===undefined) return
  // QQ can include the original author's @ next to a real @ of this
  // companion. Only a verified reply can disambiguate that pair.
  if (author && author!==account && mentions.size===2 && mentions.has(account)) mentions.delete(author)
  const emptyQuote=track && author && mentions.has(account) && !hints && !body.trim()
  const text = plain(body) || (body.length<=16_000 && /^[ \r\n\t]*$/.test(body) && (hints || (emptyQuote?'[引用消息]':'')))
  if (!text || /\[CQ:/i.test(text)) return
  const attachments=media.length?{media:offerMedia(media,connection!,config,account,sender,groupId,mediaLease!)}:{}
  // Some adapters assign each bot a different message_id for one group
  // message. Prefer the shared sequence for grouping, not for send permits.
  const seq = raw.message_seq
  const sequence = groupId && ((typeof seq==='number' && Number.isSafeInteger(seq) && seq>0) ||
    (typeof seq==='string' && /^[1-9]\d{0,18}$/.test(seq))) ? {groupEventId:'qq:'+groupId+':seq:'+seq} : {}
  if (groupId) {
    if (media.length===1 && raw.message.length===1) id=uploadId(media[0]!,sender,raw.time)??id
    if (id===undefined) return
    const sentAt=Math.min(raw.time*1000,raw._partnerReceivedAt??Date.now())
    const base={id:'qq:'+groupId+':'+id,senderId:sender,text,groupId,sentAt,...sequence}
    const message={...base,...attachments}
    // The callback is a local lookup only. Even a wake without a possible
    // reply must go through the usual account, group and member checks.
    const passive=(candidate?:Incoming):Incoming|undefined=>{
      if(!archived || mentions.size || recipient || hasFace || /[@＠]|^[/／>＞]/u.test(text))return candidate
      const archivedGroup=archived(groupId,text,sender)
      return archivedGroup ? {...(candidate??{...base,wakeOnly:true}),archivedGroup} : candidate
    }
    if(mentions.size>1) {
      if(member || !config.relayGroups?.includes(groupId) || !mentions.has(account))return
      return {...message,mentions:Object.freeze([...mentions])}
    }
    if (track) {
      // Quoting one's own upload doesn't address a different participant.
      // With no @ the same name/BGE decision applies as for an ordinary post.
      const to=mentions.has(account)?'mention':mentions.size?'other':author===sender?undefined:recipient
      const [mention]=mentions
      // A direct @ decides routing. If another person was quoted alongside
      // it, retain that context without turning the quote into an invitation.
      const target=mention && mention!==account ? mention : author!==account ? author : undefined
      const quote=!mention || mention===account || author===mention ? quotedId : undefined
      const reference=attachments.media && (upload ? attachments.media :
        referenceMedia(media,connection!,config,account,sender,groupId,mediaLease!,String(raw.message_id),raw.time))
      const attention=attend(groupId,text,sender,to,sentAt,{
        ...(reference && {media:{hint:hints,only:!body.trim(),reference}}),
        ...(!upload && {messageId:String(raw.message_id)}),...(target && {target}),
        ...(quote && {quoted:true,quotedId:quote,...(author===account && {quotedSelf:true as const})}),
      })
      if(to==='other'||to==='unknown'||(emptyQuote && !attention?.reference))return
      if(attention)return attention.addressed?{...message,attention}:passive({...message,attention})
      if(!member && to==='mention')return message
      return passive()
    }
    if (member) return
    if (mentions.has(account))return message
    // In every-owner mode the original message enters the room. It must be
    // free of mentions, quoted messages, forwards and commands.
    if (config.allGroups?.includes(groupId)) {
      if (!mentions.size && !hasFace && !/[@＠]|^[/／>＞]/u.test(text)) return passive({...message,ordinary:true})
      return
    }
    if (mentions.size || (!follow && !config.respondGroups?.includes(groupId)))return passive()
    const reason=followups.match(config,groupId,text,follow,listen)
    if(reason)return {...message,...reason}
    return passive()
  }
  return {id:'qq:private:'+id,senderId:sender,text,receivedAt:raw._partnerReceivedAt,...attachments}
}
