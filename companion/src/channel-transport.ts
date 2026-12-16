import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { segmentChatInput } from '../../src/chat/protocol.js'
import { PARTNER_MEDIA_MAX_BYTES, safeMediaName } from '../../src/channel-message.js'
// The legacy channel's attachment types reference this DSH event extension.
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { OneBotConnection } from '../../src/channels/qq/connection.js'
import { QQ_ACTION_MAP } from '../../src/channels/qq/action-catalog.js'
import { matrixTimeline } from '../../src/channels/direct/matrix-timeline.js'
import { DIRECT_MEDIA_MAX_COUNT } from '../../src/channels/direct/media.js'
import { matrixMessage } from '../../src/channels/direct/message.js'
import { WeixinApi } from '../../src/channels/weixin/api.js'
import { ChannelDeliveryError } from './channel-files.js'
import type { Attend, Recipient, ChannelAttachment, ChannelConfig, FollowContext, Incoming, QQDirectory, Transport } from './channel-types.js'
import { QQFollowups, tracksGroup, type QQListener } from './channel-follow.js'
import { qqFaceLabel, qqFaceMessage } from './qq-faces.js'
import { QQStickers } from './qq-stickers.js'
import { QQVoice } from './qq-voice.js'
import { belongs, owner, qqObject, qqTargets } from './qq-scope.js'

type CheckAccount = (id: unknown) => string
type ArchivedGroup=(group:string,text:string,sender:string)=>string|undefined
type Protocol = Omit<Transport, 'validate' | 'send'> & {
  validate(signal: AbortSignal, events?: readonly Incoming[], rejected?: Set<Incoming>): Promise<string>
  current?(event: Incoming): boolean
  stickers?:QQStickers
  sendVoice?:QQVoice['send']
  send(event: Incoming, reply: string, signal: AbortSignal, guard: () => void, mention?:string,first?:boolean): Promise<void>
  sendAttachment?(event: Incoming, file: ChannelAttachment, signal: AbortSignal, guard: () => void): Promise<void>
}

export { ChannelDeliveryError }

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

// Only an active local transport can accept a one-use permit. The original
// owner event never travels through the panel, the LLM or a second QQ event.
const qqLinks = new WeakMap<Transport, {
  config: ChannelConfig
  active: AbortSignal
  current(event: Incoming): boolean
  check(event: Incoming, signal: AbortSignal): Promise<string>
  grant(event: Incoming, used: string[]): void
}>()
// Keep the original WS arrival time across a relay, outside the public event.
const qqArrivals = new WeakMap<Incoming, number>()

function identifier(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\x00-\x1f\x7f]/u.test(value)
}
function qqId(value: unknown): string | undefined {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof id === 'string' && /^[1-9]\d{4,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : undefined
}
function qqMessageId(value: unknown) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) ||
    (typeof value === 'string' && /^-?[1-9]\d{0,18}$/.test(value))
}
function plain(value: unknown): string {
  return typeof value === 'string' && value.length <= 16_000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
    ? value.trim() : ''
}
function qqGroupName(value:unknown) {
  const name=plain(value)
  return name.length<=80 && !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name) ? name : ''
}
function qqDirectory(joined:unknown):QQDirectory {
  if (!Array.isArray(joined)) throw Error('群列表格式无效。')
  const seen=new Set<string>()
  const groups:QQDirectory['groups']=[]
  for (const row of joined) {
    const id=qqId(row?.group_id)
    if (!id || seen.has(id)) continue
    if (groups.length===1000) return {groups,truncated:true}
    seen.add(id)
    groups.push({id,name:qqGroupName(row?.group_name)})
  }
  return {groups,truncated:false}
}

const attentionPriority={gray:1,reply:2,continuation:3,'check-name':4,skip:0,name:0,fallback:0}

// Settle local scores before the OneBot membership lookup or send permits.
// A skipped line can still wake an archived DSH session, without a reply.
export async function settleAttention(messages:Incoming[]) {
  const pending=await Promise.all(messages.map(m=>m.attention?.decision))
  const routes=pending.map((route,i)=>messages[i]!.attention?.valid()===false?null:route)
  // A possible name call competes for the same single model turn as
  // other unsolicited candidates. Confirmed addresses remain independent.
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
    if(route==='skip' || (route && attentionPriority[route] && selected.get(m.groupId!)?.index!==i)) {
      if(!m.archivedGroup)return false
      delete m.attention
      m.wakeOnly=true
    } else if(route==='name' || route==='check-name' || route==='continuation'){
      m.attention.addressed=route==='name'
      m.attention.trigger=route
    } else if(route==='gray')m.attention.reason='接话时机不明确，优先旁听，合适时才参与'
    else if(route==='reply')m.attention.reason='可能适合参与当前群话题，也可以保持沉默'
    return true
  })
}

function qqEvent(raw: any, account: string, config: ChannelConfig, since: number, followups:QQFollowups,
  follow?:FollowContext, listen?:QQListener, attend?:Attend,connection?:OneBotConnection, archived?:ArchivedGroup): Incoming | undefined {
  const sender=qqId(raw?.user_id)
  const groupId=qqId(raw?.group_id)
  const member=sender!==config.senderId
  if (raw?.post_type !== 'message' || qqId(raw.self_id) !== account || raw.anonymous != null ||
      raw.anonymous_flag || !sender || sender===account ||
      (member && (raw.message_type!=='group' || !groupId || !config.communityGroups?.includes(groupId))) ||
      (raw.sender !== undefined && qqId(raw.sender?.user_id) !== sender) ||
      !Number.isSafeInteger(raw.time) || raw.time < since || raw.time * 1000 > Date.now() + 60_000) return
  const id = raw.message_id
  if (!qqMessageId(id)) return
  const track=!!groupId && !!attend && config.attentionGroups?.includes(groupId)
  let recipient:Recipient|undefined
  if (raw.message_type === 'private') {
    if (!config.allowDirect || raw.sub_type !== 'friend' || (raw.group_id != null && raw.group_id !== 0) ||
        (raw.target_id != null && qqId(raw.target_id) !== account)) return
  } else if (raw.message_type !== 'group' || raw.sub_type !== 'normal' ||
             !groupId || !config.groups.includes(groupId)) return

  // A literal CQ string, quote, forwarded message or display name is never
  // evidence that the owner addressed this account.
  const mentions = new Set<string>()
  let quoted = false
  let hasFace = false
  let body = ''
  if (!groupId && typeof raw.message === 'string') body = raw.message
  else if (Array.isArray(raw.message) && raw.message.length <= 128) {
    for (const part of raw.message) {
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
      } else if (track && groupId && part?.type==='reply' && !recipient) {
        recipient=connection?.quotedTarget(groupId,String(part.data?.id),account)??'unknown'
      } else return
    }
  }
  const text = plain(body)
  if (!text || /\[CQ:/i.test(text)) return
  // Some adapters assign each bot a different message_id for one group
  // message. Prefer the shared sequence for grouping, not for send permits.
  const seq = raw.message_seq
  const sequence = groupId && ((typeof seq==='number' && Number.isSafeInteger(seq) && seq>0) ||
    (typeof seq==='string' && /^[1-9]\d{0,18}$/.test(seq))) ? {groupEventId:'qq:'+groupId+':seq:'+seq} : {}
  if (groupId) {
    const sentAt=Math.min(raw.time*1000,raw._partnerReceivedAt??Date.now())
    const base={id:'qq:'+groupId+':'+id,senderId:sender,text,groupId,sentAt,...sequence}
    // The callback is a local lookup only. Even a wake without a possible
    // reply must go through the usual account, group and member checks.
    const passive=(candidate?:Incoming):Incoming|undefined=>{
      if(!archived || mentions.size || recipient || hasFace || /[@＠]|^[/／>＞]/u.test(text))return candidate
      const archivedGroup=archived(groupId,text,sender)
      return archivedGroup ? {...(candidate??{...base,wakeOnly:true}),archivedGroup} : candidate
    }
    if(mentions.size>1) {
      if(member || !config.relayGroups?.includes(groupId) || !mentions.has(account))return
      return {...base,mentions:Object.freeze([...mentions])}
    }
    if (track) {
      const to=mentions.has(account)?'mention':mentions.size?'other':recipient
      const attention=attend(groupId,text,sender,to,sentAt)
      if(to==='other'||to==='unknown')return
      if(attention)return attention.addressed?{...base,attention}:passive({...base,attention})
      if(!member && to==='mention')return base
      return passive()
    }
    if (member) return
    if (mentions.has(account))return base
    // Unaddressed owner speech gets a single public answer. It must be
    // plain text, without a mention, quoted message, forward or command.
    if (config.allGroups?.includes(groupId)) {
      if (!mentions.size && !hasFace && !/[@＠]|^[/／>＞]/u.test(text)) return passive({...base,ordinary:true})
      return
    }
    if (mentions.size || (!follow && !config.respondGroups?.includes(groupId)))return passive()
    const reason=followups.match(config,groupId,text,follow,listen)
    if(reason)return {...base,...reason}
    return passive()
  }
  return {id:'qq:private:'+id,senderId:sender,text,receivedAt:raw._partnerReceivedAt}
}

function copyPolicy(input: ChannelConfig) {
  const groupReplies = input.groupReplies !== false
  const selected = (ids?: string[]) => groupReplies ? [...ids ?? []] : []
  return {
    groupReplies, groups: selected(input.groups), relayGroups: selected(input.relayGroups),
    followGroups: selected(input.followGroups), respondGroups: selected(input.respondGroups),
    attentionGroups: selected(input.attentionGroups), communityGroups: selected(input.communityGroups),
    allGroups: selected(input.allGroups), facesEnabled: input.facesEnabled===true,
    groupStickersEnabled: input.groupStickersEnabled===true,
    autonomousActions: input.autonomousActions===true, enabledActions: [...input.enabledActions??[]],
    qzoneVisibility: input.qzoneVisibility??4,
    mentionSender: input.mentionSender ?? true,
    allowDirect: input.allowDirect,
  }
}

// send_voice is the only tool operation represented as a OneBot message.
// The media loader has already read a regular file in this companion's folder.
function voiceUpload(action:string,p:Record<string,unknown>) {
  const key=action==='send_group_msg'?'group_id':'user_id'
  const part=Array.isArray(p.message) && p.message.length===1 && p.message[0]
  return Object.keys(p).length===2 && qqId(p[key]) && qqObject(part) && Object.keys(part).length===2 &&
    part.type==='record' && qqObject(part.data) && Object.keys(part.data).length===1 &&
    typeof part.data.file==='string' && /^base64:\/\/[a-zA-Z0-9+/]+={0,2}$/u.test(part.data.file)
}

function history(action:string) {
  return action==='get_group_msg_history' || action==='get_friend_msg_history'
}

// Private tool only. Its schema check precedes media conversion, so check
// the actual wire operation, permitted targets and internal reads here too.
function actionGrant(config:ChannelConfig,action:string,p:Record<string,unknown>) {
  const enabled=config.enabledActions
  if (!config.autonomousActions || !enabled?.length || !qqObject(p) || action==='send_voice')
    throw Error('QQ 操作未授权。')
  const voice=action==='send_private_msg' || action==='send_group_msg'
  const spec=QQ_ACTION_MAP.get(voice?'send_voice':action)
  const lookup=action==='get_msg' && enabled.some(id=>QQ_ACTION_MAP.get(id)?.messageScope || history(id))
  const stickers=action==='fetch_custom_face_detail' && p.count===200 && enabled.includes('add_custom_face')
  if (!spec || (!enabled.includes(spec.id) && !lookup && !stickers)) throw Error('QQ 操作未授权。')
  if (voice ? !voiceUpload(action,p) :
      spec.schema.required?.some(k=>p[k]===undefined) || Object.keys(p).some(k=>!Object.hasOwn(spec.schema.properties??{},k)))
    throw Error('QQ 操作参数无效。')
  qqTargets(config,spec,p)
  return spec
}

function checkQQPolicy({senderId, groups, allowDirect, allGroups, attentionGroups, communityGroups, respondGroups, followGroups}: ChannelConfig) {
  if (!qqId(senderId) || groups.some(id => !qqId(id)) || (!allowDirect && !groups.length))
    throw Error('请核对本人 QQ 号和允许回复的会话。')
  if (allGroups?.some(group=>!groups.includes(group) || attentionGroups?.includes(group) ||
      communityGroups?.includes(group) || respondGroups?.includes(group) || followGroups?.includes(group)))
    throw Error('请为指定 QQ 群单独选择「本人每条」。')
}

function oneBot(config: ChannelConfig, token: string, initialGroups:string[], check: CheckAccount, followups:QQFollowups,
    listen?:QQListener,attend?:Attend,archived?:ArchivedGroup): Protocol {
  checkQQPolicy(config)
  const {senderId} = config
  const connection = new OneBotConnection(config.baseUrl, token)
  // Pausing group replies need not revoke a configured DM synthesis source.
  const voice = new QQVoice({...config,groups:initialGroups},connection,onlineAccount,qqMessageId)
  const groupNames = new Map<string,string>()
  // Proof is local to this invocation, policy and WS. It is consumed before
  // dispatch, including when the request fails or the response is lost.
  const checked=new WeakMap<AbortSignal,{
    id:number;group:string|undefined;valid:()=>boolean;until:number
  }>()
  const since = Math.floor(Date.now() / 1000)
  let account = ''
  function qqLease() {
    // OneBotConnection may reconnect between probes. Only accept the
    // original live socket, even if the replacement uses the same account.
    const socket=connection['socket'], grants=config.enabledActions
    return ()=>!!account && account===config.accountId && grants===config.enabledActions &&
      !!socket && socket===connection['socket'] && socket.readyState===WebSocket.OPEN
  }
  const stickers=new QQStickers(config,connection,qqLease,qqMessageId)
  let groupsChanged = 0, directChanged = 0
  // A short-lived, display-only directory belongs to this socket. It never
  // feeds groupNames, validates a route or grants a message permit.
  let directory:{data:QQDirectory;until:number}|undefined
  let listing:Promise<QQDirectory>|undefined
  async function onlineAccount(signal:AbortSignal) {
    try {
      const [who, status] = await Promise.all([
        connection.call('get_login_info', {}, signal), connection.call('get_status', {}, signal),
      ])
      const id = check(qqId(who?.user_id))
      if (status?.online !== true || status.good === false) throw Error('QQ 账号尚未上线。')
      return id
    } catch(error) {
      directory=undefined
      throw error
    }
  }
  async function readDirectory(signal:AbortSignal) {
    await onlineAccount(signal)
    signal.throwIfAborted()
    if (directory && directory.until>Date.now()) return directory.data
    const data=qqDirectory(await connection.call('get_group_list',{},signal))
    await onlineAccount(signal)
    signal.throwIfAborted()
    directory={data,until:Date.now()+60_000}
    return data
  }
  // A validation failure on one conversation must not discard the rest of
  // an already-drained WS batch. Probes and pre-send checks remain strict.
  async function routes(signal: AbortSignal, events?: readonly Incoming[], rejected?: Set<Incoming>, guard?:()=>void) {
    const {allowDirect, groups} = config
    const lookup = rejected ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal
    const checkRoute = async (match: (e: Incoming) => boolean, request: () => Promise<void>) => {
      try { await request() }
      catch (error) {
        signal.throwIfAborted()
        if (!events || !rejected) throw error
        for (const event of events) if (match(event)) rejected.add(event)
      }
    }
    const groupChecks = async () => {
      const joined = await connection.call('get_group_list', {}, lookup, guard)
      const required = events ? groups.filter(id => events.some(e => e.groupId === id)) : groups
      // Check one owner per room first, then each distinct guest. Slow lookups
      // occupy a single worker instead of holding up all subsequent rooms.
      const members = new Map<string, [string, string]>()
      for (const group of required) members.set(group + '/' + senderId, [group, senderId])
      for (const {groupId, senderId: who} of events ?? []) {
        if (groupId && groups.includes(groupId)) members.set(groupId + '/' + who, [groupId, who])
      }
      const queue = members.values()
      const worker = async () => {
        for (const [group, who] of queue) {
          const affected = (e: Incoming) => e.groupId === group && (who === senderId || e.senderId === who)
          await checkRoute(affected, async () => {
            const info = Array.isArray(joined) && joined.find(g => qqId(g?.group_id) === group)
            if (!info) throw Error('QQ 账号未加入指定群。')
            const member = await connection.call('get_group_member_info',
              { group_id: Number(group), user_id: Number(who) }, lookup, guard)
            if (qqId(member?.user_id) !== who || qqId(member?.group_id) !== group)
              throw Error('无法确认绑定账号属于指定群。')
            if (who !== senderId || groups !== config.groups) return
            const name = qqGroupName(info.group_name)
            if (name) groupNames.set(group,name)
            else groupNames.delete(group)
          })
        }
      }
      await Promise.all(Array.from({length: Math.min(4, members.size)}, worker))
    }
    const privateChat = (e: Incoming) => !e.groupId
    const groupChat = (e: Incoming) => !!e.groupId
    await Promise.all([
      allowDirect && (!events || events.some(privateChat)) && checkRoute(privateChat, async () => {
        const friends = await connection.call('get_friend_list', {}, lookup, guard)
        if (!Array.isArray(friends) || !friends.some(f => qqId(f?.user_id) === senderId))
          throw Error('绑定的 QQ 号不在好友列表内。')
      }),
      groups.length && (!events || events.some(groupChat)) && checkRoute(groupChat, groupChecks),
    ])
  }
  return {
    groupName: group => groupNames.get(group),
    qqLease,
    async qqCall(action,input,source,guard) {
      source.throwIfAborted()
      const params=structuredClone(input)
      const spec=actionGrant(config,action,params)
      const signal=AbortSignal.any([source,AbortSignal.timeout(30_000)])
      const leased=qqLease()
      const current=()=>{
        signal.throwIfAborted()
        if (!leased()) throw Error('QQ 连接或操作授权已变化。')
      }
      current()
      const id=params.message_id
      const scoped=spec.messageScope || (history(action) && !!id)
      const proof=checked.get(source)
      checked.delete(source)
      if (scoped && (!Number.isSafeInteger(id) || !id)) throw Error('QQ 消息编号无效。')
      const group=qqId(params.group_id)
      if (scoped && action!=='get_msg') {
        if (!proof || proof.id!==id || !proof.valid() || proof.until<Date.now() ||
            (spec.category==='notices' && !proof.group) || ((group || history(action)) && proof.group!==group))
          throw Error('请先核对消息所属的授权会话。')
      } else if (group || owner(config,params.user_id)) {
        const who=qqId(params.user_id)??senderId
        await routes(signal,[{id:'',text:'',senderId:who,...(group && {groupId:group})}],undefined,current)
        current()
      }
      // Check the actual account immediately before submitting. The guard
      // runs inside call, after connect and before writing the frame.
      await onlineAccount(signal)
      current()
      const result=await connection.call(action,params,signal,()=>{
        guard()
        current()
        if (scoped && action!=='get_msg' && proof && proof.until<Date.now()) throw Error('QQ 消息归属核验已过期。')
      })
      current()
      if (action==='get_msg') {
        if (String(result?.message_id)!==String(id) || !belongs(config,result,params,false))
          throw Error('无法确认 QQ 消息归属。')
        const room=qqId(result.group_id)
        await routes(signal,[{id:'',text:'',senderId,...(room && {groupId:room})}],undefined,current)
        current()
        checked.set(source,{id:Number(id),group:room,valid:leased,until:Date.now()+10_000})
      }
      if ((spec.id==='send_voice' || action==='send_group_ai_record') && !qqMessageId(result?.message_id))
        throw Error('QQ 未确认发送结果。')
      return result
    },
    stickers,
    sendVoice:voice.send.bind(voice),
    async listVoices(group,signal) {
      if (!account || account!==config.accountId) throw Error('请先连接 QQ。')
      return voice.list(group,signal)
    },
    async listGroups(signal) {
      signal.throwIfAborted()
      if (!account || account!==config.accountId) throw Error('请先连接 QQ。')
      listing??=readDirectory(AbortSignal.any([signal,AbortSignal.timeout(10000)]))
        .finally(()=>{listing=undefined})
      const data=await listing
      signal.throwIfAborted()
      return data
    },
    current: event => (qqArrivals.get(event) ?? 0) > (event.groupId ? groupsChanged : directChanged),
    updatePolicy(next) {
      if (next.channel !== 'qq' || next.senderId !== senderId || next.accountId !== config.accountId ||
          new URL(next.baseUrl).href.replace(/\/$/, '') !== config.baseUrl) throw Error('QQ 连接身份不可在线更换。')
      const policy = copyPolicy(next)
      checkQQPolicy({...next, ...policy})
      const now = Date.now()
      const facesChanged=policy.facesEnabled!==config.facesEnabled
      if (facesChanged || policy.allowDirect !== config.allowDirect) directChanged = now
      if (facesChanged || policy.mentionSender !== config.mentionSender ||
          (['groups','allGroups','relayGroups','followGroups','respondGroups','attentionGroups','communityGroups'] as const)
            .some(key => policy[key].length !== config[key]?.length || policy[key].some(id => !config[key]?.includes(id)))) {
        groupsChanged = now
        groupNames.clear()
        followups.close(connection)
      }
      stickers.reset()
      voice.update(next)
      Object.assign(config, policy)
    },
    async validate(signal, events, rejected) {
      const id = await onlineAccount(signal)
      if (!events || events.length) await routes(signal, events, rejected)
      account = id
      return id
    },
    async poll(_cursor, signal) {
      const events = await connection.read(signal, 20_000)
      const messages: Incoming[] = []
      for (const data of events) {
        const raw=data as {message_type?:string;group_id?:unknown;user_id?:unknown;time:number;_partnerReceivedAt:number}
        const received=raw?._partnerReceivedAt
        if (received <= (raw.message_type === 'group' ? groupsChanged : directChanged)) continue
        const group=raw?.message_type==='group' && qqId(raw.group_id)
        const follow=group && tracksGroup(config,group) && qqId(raw.user_id)!==account ?
          followups.take(config,connection,group,received,raw.time) : undefined
        const event=qqEvent(raw,account,config,since,followups,follow,listen,attend,connection,archived)
        if (!event) continue
        qqArrivals.set(event, received)
        stickers.capture(event,received)
        if(!event.attention && !event.ordinary && !event.wakeOnly)followups.begin(config,connection,event,received)
        messages.push(event)
      }
      return {cursor:'onebot-live',messages:await settleAttention(messages)}
    },
    async send(event, reply, signal, guard, mention,first=true) {
      const group = event.groupId
      const message = [
        ...(first && group && config.mentionSender !== false ? [{ type: 'at', data: { qq: event.senderId } }, { type: 'text', data: { text: ' ' } }] : []),
        ...qqFaceMessage(reply,config.facesEnabled===true),
        ...(mention ? [{ type: 'text', data: { text: ' ' } }, { type: 'at', data: { qq: mention } }] : []),
      ]
      // OneBotConnection checks the guard after connecting, immediately before send.
      const sent = await connection.call(group ? 'send_group_msg' : 'send_private_msg',
        group ? { group_id: Number(group), message } : { user_id: Number(senderId), message }, signal, guard)
      if (!qqMessageId(sent?.message_id)) throw Error('QQ 未确认发送结果。')
    },
    close: () => { directory=undefined; stickers.reset(); followups.close(connection); connection.close() },
  }
}

// Keep the fixed-DM protocol independent of the legacy Markdown renderer,
// attachment stack and automatic room discovery.
function direct(config: ChannelConfig, token: string, check: CheckAccount): Protocol {
  const { targetId, senderId, baseUrl } = config
  const matrix = config.channel === 'matrix'
  if (!config.allowDirect || !identifier(targetId) || targetId === '.' || targetId === '..')
    throw Error('请指定本人和机器人之间的双人会话。')
  const room = encodeURIComponent(targetId)
  const path = matrix ? '/_matrix/client/v3/rooms/' + room : '/api/v4/channels/' + room
  async function request(endpoint: string, signal: AbortSignal, payload?: object): Promise<any> {
    signal.throwIfAborted()
    const response = await fetch(baseUrl + endpoint, {
      method: !payload ? 'GET' : matrix ? 'PUT' : 'POST',
      headers: { Authorization: 'Bearer ' + token, ...(payload && { 'Content-Type': 'application/json' }) },
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      ...(payload && { body: JSON.stringify(payload) }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('渠道请求未成功（HTTP ' + response.status + '）。')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > 4 * 1024 * 1024) throw Error('渠道响应超过大小限制。')
      chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw Error('渠道响应格式无效。') }
  }
  return {
    async validate(signal) {
      const who = await request(matrix ? '/_matrix/client/v3/account/whoami' : '/api/v4/users/me', signal)
      const account = check(matrix ? who?.user_id : who?.id)
      let members: unknown[]
      if (matrix) {
        const state = await request(path + '/state', signal)
        if (!Array.isArray(state) || state.some(e => e?.type === 'm.room.encryption' ||
          e?.type === 'm.room.tombstone' || (e?.type === 'm.room.join_rules' && e.content?.join_rule !== 'invite') ||
          (e?.type === 'm.room.history_visibility' && e.content?.history_visibility === 'world_readable') ||
          (e?.type === 'm.room.member' && e.content?.membership === 'invite')))
          throw Error('请选择未加密、仅限本人和机器人加入的 Matrix 私聊。')
        members = state.filter(e => e?.type === 'm.room.member' && e.content?.membership === 'join').map(e => e.state_key)
      } else {
        const channel = await request(path, signal)
        if (channel?.id !== targetId || channel.type !== 'D' || channel.delete_at)
          throw Error('Mattermost 只支持指定双人私聊。')
        const list = await request(path + '/members?page=0&per_page=3', signal)
        if (!Array.isArray(list)) throw Error('Mattermost 成员信息无效。')
        members = list.map(m => m?.user_id)
      }
      if (members.length !== 2 || !members.includes(senderId) || !members.includes(account))
        throw Error('双人会话成员与绑定账号不匹配。')
      return account
    },
    async poll(cursor, signal) {
      const messages: Incoming[] = []
      if (matrix) {
        const filter = JSON.stringify({ room: { rooms: [targetId], timeline: { limit: 100 } }, presence: { types: [] } })
        const query = new URLSearchParams({ filter, timeout: cursor ? '20000' : '0' })
        if (cursor) query.set('since', cursor)
        const data = await request('/_matrix/client/v3/sync?' + query, signal)
        if (!identifier(data?.next_batch, 16_384)) throw Error('Matrix 同步游标无效。')
        const timeline = data.rooms?.join?.[targetId]?.timeline
        const events = await matrixTimeline(targetId, timeline, cursor, data.next_batch, p => request(p, signal), signal)
        for (const event of events) {
          if (!event || (event.room_id !== undefined && event.room_id !== targetId) ||
              event.unsigned?.redacted_because || event.content?.['m.relates_to'] || event.content?.['m.new_content'] ||
              event.content?.msgtype !== 'm.text' || event.content.file || event.content.url || !identifier(event.event_id)) continue
          const m = matrixMessage(event, senderId, targetId)
          const text = plain(m?.text)
          if (m && text) messages.push({ id: m.id, senderId, text,
            ...(m.timestamp!==undefined && Number.isSafeInteger(m.timestamp) && {receivedAt:m.timestamp}) })
        }
        return { cursor: data.next_batch, messages }
      }
      // First poll sets a watermark without replaying old conversations.
      if (!cursor) return { cursor: String(Date.now()), messages }
      const since = Number(cursor)
      if (!Number.isSafeInteger(since) || since <= 0) throw Error('Mattermost 同步游标无效。')
      const posts = await request(path + '/posts?per_page=200&since=' + since, signal)
      if (!Array.isArray(posts?.order) || !posts.posts || posts.order.length >= 200)
        throw Error('Mattermost 消息列表异常或积压过多，已保留原游标。')
      let next = since
      for (const id of posts.order.slice().reverse()) {
        const p = posts.posts[id]
        if (!identifier(id) || p?.id !== id || p.channel_id !== targetId || !Number.isSafeInteger(p.create_at) ||
            p.create_at <= since || p.create_at > Date.now() + 60_000) continue
        next = Math.max(next, p.create_at)
        if (p.user_id !== senderId || p.type || p.root_id || p.delete_at || p.edit_at || p.file_ids?.length ||
            p.props?.from_webhook || p.props?.override_username || p.props?.attachments?.length ||
            p.metadata?.files?.length || p.metadata?.embeds?.length) continue
        const text = plain(p.message)
        if (text) messages.push({ id, senderId, text, receivedAt:p.create_at })
      }
      return { cursor: String(next), messages }
    },
    async send(_event, reply, signal, guard) {
      guard()
      if (matrix) {
        const sent = await request(path + '/send/m.room.message/' + randomUUID(), signal, { msgtype: 'm.text', body: reply })
        if (!identifier(sent?.event_id)) throw Error('Matrix 未确认发送结果。')
      } else {
        const sent = await request('/api/v4/posts', signal, { channel_id: targetId, message: reply })
        if (!identifier(sent?.id)) throw Error('Mattermost 未确认发送结果。')
      }
    },
    close() {},
  }
}

function wechat(config: ChannelConfig, token: string, check: CheckAccount, since: number): Protocol {
  const api = new WeixinApi(config.baseUrl, token)
  let timeout = 35_000
  return {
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
        const m = raw as typeof raw & { to_user_id?: string; group_id?: string; room_id?: string; message_state?: number }
        const senderId = m?.from_user_id
        if (!identifier(senderId) || senderId === config.accountId || (config.senderId && senderId !== config.senderId) ||
            (m.to_user_id && m.to_user_id !== config.accountId) || m.group_id || m.room_id || m.message_type !== 1 ||
            (m.message_state !== undefined && m.message_state !== 2) || !Number.isSafeInteger(m.create_time_ms) ||
            m.create_time_ms! < since || m.create_time_ms! > Date.now() + 60_000 || !Array.isArray(m.item_list) ||
            m.item_list.some(item => item?.type !== 1 || typeof item.text_item?.text !== 'string' ||
              item.image_item || item.file_item || item.voice_item || 'video_item' in item || 'ref_msg' in item)) continue
        const key = m.message_id ?? m.msg_id ?? m.seq
        if (!identifier(key) && !(typeof key === 'number' && Number.isInteger(key) && key > 0)) continue
        const text = plain(m.item_list.map(item => item.text_item!.text).join('\n'))
        if (!text) continue
        const id = 'wx:' + key + (typeof key === 'number' && !Number.isSafeInteger(key) ? ':' + m.create_time_ms : '')
        if (!config.senderId) {
          // Offer an ID for explicit approval. No message text, reply token or
          // send permission crosses this boundary before the owner confirms.
          messages.push({ id, senderId, text: '' })
          break
        }
        if (identifier(m.context_token, 8192)) messages.push({ id, senderId, text, context: m.context_token,receivedAt:m.create_time_ms! })
      }
      return { cursor: response.get_updates_buf ?? cursor ?? '', messages }
    },
    async send(event, reply, signal, guard) {
      guard()
      try { await api.sendText(config.senderId, reply, event.context, signal) }
      catch { signal.throwIfAborted(); throw Error('微信未确认发送结果。') }
    },
    async sendAttachment(event,file,signal,guard) {
      const active=AbortSignal.any([signal,AbortSignal.timeout(120_000)])
      await api.sendAttachment(config.senderId,file,event.context,active,()=>{ guard();return true })
    },
    close() {},
  }
}

export function createTransport(input: ChannelConfig, token: string, since=Date.now(),followups=new QQFollowups(),
    listen?:QQListener,attend?:Attend,rejectGroup?:(group:string)=>void,archived?:ArchivedGroup): Transport {
  const url = new URL(input.baseUrl)
  const config = { ...input, ...copyPolicy(input), baseUrl: url.href.replace(/\/$/, '') }
  const { channel, senderId } = config
  if (!['qq', 'wechat', 'matrix', 'mattermost'].includes(channel)) throw Error('未知的渠道类型。')
  if (!(channel === 'qq' ? ['ws:', 'wss:'] : ['http:', 'https:']).includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) throw Error('渠道服务地址无效。')
  if ((channel !== 'qq' && !token.trim()) || (channel !== 'wechat' && !identifier(senderId)))
    throw Error('缺少渠道令牌或本人账号。')
  let pinned = config.accountId
  const check: CheckAccount = id => {
    if (!identifier(id) || id === senderId || (pinned && id !== pinned)) throw Error('渠道机器人账号无效或已变化。')
    return id
  }
  const transport: Protocol = channel === 'qq' ? oneBot(config, token, input.groups, check, followups,listen,attend,archived)
    : channel === 'wechat' ? wechat(config, token, check, since) : direct(config, token, check)
  const current = transport.current ?? (() => true)
  const authorized=(event:Incoming)=>current(event) && (event.senderId===senderId || (channel==='qq' && !!(event.attention || event.wakeOnly) &&
    !!event.groupId && config.communityGroups.includes(event.groupId) && config.attentionGroups.includes(event.groupId)))
  const lifetime = new AbortController()
  const permits = new WeakMap<Incoming, string[]>()
  const reserved = new WeakSet<Incoming>()
  let verified = false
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
    validate: (signal, runtime) => validate(AbortSignal.any([signal, lifetime.signal]), runtime && channel === 'qq' ? [] : undefined),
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
      if (!verified) await validate(active, channel === 'qq' ? [] : undefined)
      const batch = await transport.poll(cursor, active)
      active.throwIfAborted()
      const rejected = channel === 'qq' && batch.messages.length ? new Set<Incoming>() : undefined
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
          if (!event.attention.addressed) return false
          event.attention = {...event.attention, context: [], timeline: [], reason: '明确点名'}
        }
        seen.add(event.id)
        Object.freeze(event)
        if (!senderId) return channel === 'wechat' && !event.text
        if (!authorized(event) || !event.text ||
            (event.groupId ? channel !== 'qq' || !config.groups.includes(event.groupId) : !config.allowDirect)) return false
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
      if (!used || used.length!==1 || reserved.has(event) || !authorized(event) || event.senderId!==senderId || event.ordinary ||
          (event.attention && !event.attention.addressed))
        throw Error('没有可用于后台回复的本人来信。')
      const completion=Object.freeze({...event})
      const at=qqArrivals.get(event)
      if (at!==undefined) qqArrivals.set(completion,at)
      reserved.add(event)
      reserved.add(completion)
      permits.set(completion,[...used])
      return completion
    },
    async send(event, reply, signal, guard, next, segmented, attachments=[],sticker) {
      const peer=next && qqLinks.get(next)
      const active = AbortSignal.any([signal, lifetime.signal,...(peer?[peer.active]:[])])
      active.throwIfAborted()
      const used=permits.get(event)
      if (!used || !permits.delete(event) || !senderId || !authorized(event) || (!plain(reply) && !(attachments.length && reply==='')))
        throw Error('没有可用的本人来信，已停止发送。')
      if (attachments.length && !transport.sendAttachment) throw new ChannelDeliveryError('当前渠道暂不支持发送附件。')
      const group=event.groupId
      if (next && (reserved.has(event) || event.senderId!==senderId || !peer || channel!=='qq' || !group || event.ordinary || event.mentions || event.follow || event.named || (event.attention && !event.attention.addressed) || used.length>=3 ||
          !config.relayGroups.includes(group) || !peer.config.relayGroups?.includes(group) ||
          !peer.config.groups.includes(group) || peer.config.senderId!==senderId || used.includes(peer.config.accountId)))
        throw Error('未授权的群聊接话。')
      const stillAllowed = () => {
        guard()
        if (!current(event) || (peer && !peer.current(event))) throw Error('QQ 接话设置已变化。')
      }
      stillAllowed()
      const files=attachments.length ? await wechatFiles(attachments,active) : []
      const [,target]=await Promise.all([validate(active,[event]),peer?.check(event,active)])
      if (peer && (!target || target!==peer.config.accountId || used.includes(target))) throw Error('接话账号已变化。')
      if (transport.sendVoice && !peer && used.length===1 && !reserved.has(event) && !files.length &&
          await transport.sendVoice(event,qqArrivals.get(event)??0,reply,active,stillAllowed,s=>validate(s,[event]))) {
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
          await transport.sendAttachment!(event,file,active,stillAllowed)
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
      lifetime.abort()
      transport.close()
    },
  }
  if (channel==='qq' && config.accountId) qqLinks.set(link,{
    config, active:lifetime.signal, current,
    check: async (event,signal)=>{
      if (!verified) throw Error('接话账号未验证。')
      return validate(signal,[event])
    },
    grant: (event,used)=>permits.set(event,used),
  })
  return link
}
