import { createHash } from 'node:crypto'
import { imageType, readOutboundMedia } from '../../../src/channels/direct/media.js'
import { OneBotConnection } from '../../../src/channels/qq/connection.js'
import { ChannelDeliveryError } from '../channel-files.js'
import { QQ_ACTION_MAP } from '../../../src/channels/qq/action-catalog.js'
import { QQStickers } from '../qq-stickers.js'
import { QQVoice, voiceUnsupported } from '../qq-voice.js'
import { belongs, owner, qqObject, qqTargets } from '../qq-scope.js'
import type { ChannelConfig, Incoming, QQDirectory } from '../channel-types.js'
import { QQFollowups, tracksGroup } from '../channel-follow.js'
import { qqFaceMessage } from '../qq-faces.js'
import { plain, type ProtocolFactory } from './protocol.js'
import { qqEvent, qqId, qqMessageId, settleAttention } from './qq-events.js'
import { groupUpload } from './qq-media.js'
import { recordQQPart } from './qq-receipts.js'

// Keep the original WS arrival time across a relay, outside the public event.
const qqArrivals = new WeakMap<Incoming, number>()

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

function copyPolicy(input: ChannelConfig) {
  const groupReplies = input.groupReplies !== false
  const selected = (ids?: string[]) => groupReplies ? [...ids ?? []] : []
  return {
    groupReplies, groups: selected(input.groups), relayGroups: selected(input.relayGroups),
    followGroups: selected(input.followGroups), respondGroups: selected(input.respondGroups),
    attentionGroups: selected(input.attentionGroups), communityGroups: selected(input.communityGroups),
    allGroups: selected(input.allGroups), facesEnabled: input.facesEnabled===true,
    groupStickersEnabled: input.groupStickersEnabled===true,
    collectStickers: input.collectStickers===true,
    excludedStickerIds: [...input.excludedStickerIds??[]],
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

export const qqProtocol:ProtocolFactory=({config,token,check,followups=new QQFollowups(),listen,attend,archived})=>{
  const initialGroups=config.groups
  Object.assign(config,copyPolicy(config))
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
  function socketLease(binding:string) {
    // OneBotConnection may reconnect between probes. Only accept the
    // original live socket, even if the replacement uses the same account.
    const socket=connection['socket'], grants=config.enabledActions
    return ()=>!!account && account===binding && grants===config.enabledActions &&
      !!socket && socket===connection['socket'] && socket.readyState===WebSocket.OPEN
  }
  const qqLease=()=>socketLease(config.accountId)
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
  async function sendMessage(group:string|undefined,message:unknown[],signal:AbortSignal,guard:()=>void) {
    // OneBotConnection runs the guard after connecting and before writing.
    const sent=await connection.call(group?'send_group_msg':'send_private_msg',
      group?{group_id:Number(group),message}:{user_id:Number(senderId),message},signal,guard)
    if (!qqMessageId(sent?.message_id)) throw Error('QQ 未确认发送结果。')
    return String(sent.message_id)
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
      if(spec.category==='stickers' && spec.effect!=='read')stickers.invalidate()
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
    notice:()=>({valid:qqLease()}),
    sendVoice:(event,text,signal,guard,recheck)=>voice.send(event,qqArrivals.get(event)??0,text,signal,guard,recheck),
    admitGuest:event=>!!(event.attention || event.wakeOnly) && !!event.groupId &&
      !!config.communityGroups?.includes(event.groupId) && !!config.attentionGroups?.includes(event.groupId),
    copyArrival(event,completion) {
      const at=qqArrivals.get(event)
      if(at!==undefined)qqArrivals.set(completion,at)
    },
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
      const mediaLease=socketLease(config.accountId||account)
      for (const data of events) {
        const raw=data as {message_type?:string;group_id?:unknown;user_id?:unknown;time:number;_partnerReceivedAt:number}
        const received=raw?._partnerReceivedAt
        const inGroup=raw?.message_type==='group' || groupUpload(raw)
        if (received <= (inGroup ? groupsChanged : directChanged)) continue
        const group=inGroup && qqId(raw.group_id)
        const follow=group && tracksGroup(config,group) && qqId(raw.user_id)===senderId ?
          followups.take(config,connection,group,received,raw.time) : undefined
        const event=qqEvent(raw,account,config,since,followups,follow,listen,attend,connection,archived,mediaLease)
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
      const id=await sendMessage(group,message,signal,guard)
      recordQQPart(event,id,first)
    },
    attachments:{
      async prepare(files,signal) {
        signal.throwIfAborted()
        if (!config.allowDirect || files.some(file=>file.kind!=='image' || !file.contentHash))
          throw new ChannelDeliveryError('QQ 私聊图片未核实，未发送本轮回复。')
        return files
      },
      async send(event,file,signal,guard) {
        // The reply permit names the original owner. Never take a destination,
        // URL or filesystem path from the model's text or a OneBot segment.
        const lease=qqLease()
        const check=()=>{
          signal.throwIfAborted()
          guard()
          if (!lease() || event.groupId!==undefined || !owner(config,event.senderId))
            throw Error('QQ 私聊绑定已变化。')
        }
        check()
        const data=await readOutboundMedia(file,signal)
        const type=imageType(data)
        if (!type || type!==file.mediaType || createHash('sha256').update(data).digest('hex')!==file.contentHash)
          throw Error('QQ 图片已变化。')
        await sendMessage(undefined,[{type:'image',data:{file:'base64://'+data.toString('base64')}}],signal,check)
      },
    },
    async sendAudio(event,{data},signal,guard) {
      const message=[{type:'record',data:{file:'base64://'+data.toString('base64')}}]
      try {return await sendMessage(event.groupId,message,signal,guard)}
      catch(error) {
        if (voiceUnsupported(error))
          throw Object.assign(Error('QQ 拒绝了语音消息。'),{sendRejected:true})
        throw error
      }
    },
    close: () => { directory=undefined; stickers.reset(); followups.close(connection); connection.close() },
  }
}
