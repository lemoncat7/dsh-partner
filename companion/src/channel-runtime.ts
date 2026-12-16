import { groupCharacter } from './group-character.js'
import type { AttentionRuntime } from './attention-runtime.js'
import { receiptHash } from './private-recovery.js'
import { relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DirectDispatcher } from '../../src/channels/direct/dispatcher.js'
import type { Context } from '@deepseek-ai/cordis'
import { ownerAudience, type ChannelDelivery, type OwnerBinding } from './account-memory.js'
import { channelReply } from './channel-reply.js'
import { TemporaryModelFailure } from './model-text.js'
import { createTransport } from './channel-transport.js'
import { ChannelDeliveryError, deliveryText, withDeliveryFiles } from './channel-files.js'
import type { Connection } from './channel-store.js'
import { QQAttention, safeGroupContext } from './qq-attention.js'
import type { Attend, ChannelAnswer, NativeDirect, NativeGroup, PrivateFeed, Incoming, QQExchange, QQExcerpt, QQFeed, QQGroupRecovery, ReplyInput, Transport } from './channel-types.js'
import { canStoreExchange, groupCheck } from './memory.js'
import { reportedInput } from './attunement.js'
import type { AccountJournal } from './journal.js'
import { parseRelay, validMentionName } from './room-mention.js'
import { groupStickers } from './qq-expression.js'
import { requestsVoice } from './qq-voice.js'
import { QQFollowups, leadingCall, tracksGroup, type QQListener } from './channel-follow.js'
import type { Roster } from './roster.js'

// A channel-scoped presentation hint only. The OneBot adapter independently
// verifies the request, the current settings and the actual send permit.
function wantsVoice(c:Connection,event:Incoming) {
  return c.channel==='qq' && c.replyVoiceEnabled && c.voiceCharacter && (event.groupId || c.replyVoiceGroupId) &&
      event.senderId===c.senderId && !event.mentions && !event.follow && !event.ordinary &&
      (!event.attention || event.attention.addressed) && requestsVoice(event.text)
}

function expression(c:Connection,voice:boolean) {
  if (c.channel!=='qq') return
  if (voice)
    return '本人明确要听语音。QQ 渠道会尝试朗读本轮短回复。只写自然的口语正文，控制在 200 字以内，不分段，不加表情或动作旁白，不调用发声工具，也不宣称已发送。'
  if (c.facesEnabled) return '在 QQ 聊天中，气氛合适时可偶尔用 [QQ 表情 微笑]，也可选偷笑、呲牙、害羞、拥抱、发呆、流泪、调皮、鼓掌。短句至多两个，渠道自动转换，不需要调用工具。'
}

export interface LiveStatus {
  status:'starting'|'running'|'stopped'|'error'
  message:string
  directMessage?:string
  candidate?:string
}
export const adapters={ createTransport, channelReply }

interface Handoff {
  previous: {name:string;text:string}
  used: readonly string[]
  guard: () => void
}
type Dispatch = {journal?:AccountJournal; handoff?:Handoff; nativeEpoch?:number}

// Shared by the active QQ connections of one roster. There is no readback
// from DSH: local @ questions and old transcripts cannot flow out to QQ.
type GroupHistory = { stamp:string; items:{eventId:string;at:number;excerpt:QQExcerpt}[] }
export class QQGroupHistory {
  private readonly rooms=new Map<string,GroupHistory>()
  private readonly decided=new Set<string>()
  // A single invitation can reach multiple local bots. Deduplicate that
  // invitation, never a later message by the same speaker or in this group.
  reserveAttention(group:string,sender:string,eventId:string) {
    const key=group+'/'+sender+'/'+eventId
    if(this.decided.has(key))return false
    this.decided.add(key)
    if(this.decided.size>512)this.decided.delete(this.decided.values().next().value!)
    return true
  }
  constructor(private readonly live:ReadonlyMap<string,ChannelRuntime>,private readonly feed?:QQFeed) {}

  private scope(sender:string,group:string) {
    const members=[]
    for (const runtime of this.live.values()) {
      const member=runtime.groupMember(sender,group)
      if (member) members.push(member)
    }
    const stamp=members.every(m=>m.memory) ? members.map(m=>m.stamp).join('/') : ''
    return {members,stamp}
  }
  disconnect(c:Connection) {
    if (c.channel==='qq') for (const group of c.groups) this.rooms.delete(c.senderId+'/'+group)
  }
  read(sender:string,group:string,exclude?:string) {
    const key=sender+'/'+group
    const room=this.rooms.get(key)
    if (!room) return
    const valid=()=>this.rooms.get(key)===room && this.scope(sender,group).stamp===room.stamp
    const recent=room.items.filter(e=>e.at>Date.now()-30*60_000)
    if (!recent.length || !valid()) { this.rooms.delete(key); return }
    return {turns:recent.filter(e=>e.eventId!==exclude).map(e=>({...e.excerpt})),valid}
  }
  async delivered(event:QQExchange,bound=event.senderId) {
    const {senderId,groupId,prompt,name,reply,eventId}=event
    const {members,stamp}=this.scope(bound,groupId)
    if (!members.some(m=>m.partner===event.partner && m.accountId===event.accountId)) return
    const allowed=(text:string)=>members.every(m=>m.safe(text,'fact'))
    if (!allowed(prompt) || !allowed(name) || !allowed(reply)) return
    if (event.groupName && !allowed(event.groupName)) delete event.groupName
    // A guest's reply can be shown in the group timeline, never in the
    // owner's memory, private conversation or owner-only recent cache.
    if(event.member){await this.feed?.(event);return}
    const key=senderId+'/'+groupId
    // A visible DSH transcript and reusable model context have separate
    // lifetimes. Pausing any member suppresses recall for the entire group.
    if (!stamp) this.rooms.delete(key)
    else {
      const old=this.rooms.get(key)
      const room:GroupHistory=old?.stamp===stamp ? old : {stamp,items:[]}
      const clip=(s:string)=>s.slice(0,600).replace(/[\uD800-\uDBFF]$/u,'')
      room.items.push({eventId,at:Date.now(),excerpt:{name,prompt:clip(prompt),reply:clip(reply)}})
      if (room.items.length>3) room.items.shift()
      this.rooms.delete(key)
      this.rooms.set(key,room)
      if (this.rooms.size>256) this.rooms.delete(this.rooms.keys().next().value!)
    }
    await this.feed?.(event)
  }
}

// One consumer per connection. Group members can participate only on
// explicitly enabled QQ routes. Private QQ tools use a separate, scoped grant.
export class ChannelRuntime {
  private readonly controller = new AbortController()
  private readonly history:ReplyInput['history']=[]
  private historyVersion=-1
  private personaVersion=-1
  private sharedAt=Date.now()
  private mirrorAt=this.sharedAt
  private allowedAt=0
  private directEpoch=0
  private nativeEpoch=0
  private nativeSince=0
  private nativeLifetime=new AbortController()
  private groupEpoch=0
  private pendingPrivate:{mind:number}|undefined
  private directSequence=0
  private transport:Transport | undefined
  private groupServing:Promise<void> | undefined
  private directServing:Promise<void> | undefined
  private outgoing:Promise<void>=Promise.resolve()
  get serving() {return this.groupServing??this.directServing}
  private cursor:string | undefined
  readonly state:LiveStatus={status:'starting',message:'正在验证账号'}
  constructor(private readonly ctx:Context,private readonly roster:Roster,private config:Connection,
    private readonly services:typeof adapters=adapters,
    private readonly live:ReadonlyMap<string,ChannelRuntime>=new Map(),
    private readonly followups=new QQFollowups(),
    private readonly groups?:QQGroupHistory, private readonly directFeed?:PrivateFeed,
    private readonly journal?:AccountJournal,private readonly native?:NativeDirect,private readonly nativeGroup?:NativeGroup,
    private readonly workspace?:string,private readonly recovery?:QQGroupRecovery,
    private readonly model?:AttentionRuntime) {}

  private readonly attention=new QQAttention()
  private readonly stamps=new Map<string,string>()
  private readonly archivedGroup=(group:string,text:string,sender:string)=>{
    const archived=this.recovery?.archivedGroup(group)
    if(!archived || this.controller.signal.aborted)return
    for(const runtime of this.live.values())
      if(runtime.config.channel==='qq' && runtime.config.accountId===sender)return
    const {identity,entry}=this.roster.channelProfile(this.config.partner)
    const safe=groupCheck(identity)
    if(identity.enabled!==false && safe(text,'fact') && safe(entry.name,'fact'))return archived
  }
  private readonly attend:Attend=(group,text,sender,recipient,sentAt)=>{
    const c=this.config
    const epoch=this.groupEpoch
    if(c.groupReplies===false || !c.attentionGroups?.includes(group) ||
       (sender!==c.senderId && !c.communityGroups?.includes(group)))return
    for(const runtime of this.live.values())
      if(runtime.config.channel==='qq' && runtime.config.accountId===sender)return
    const {identity,entry,version,policyEpoch,memory}=this.roster.channelProfile(c.partner)
    const stamp=version+':'+policyEpoch
    if(this.stamps.get(group)!==stamp)this.attention.interrupt(group)
    this.stamps.set(group,stamp)
    const safe=groupCheck(identity)
    if(identity.enabled===false || !safe(text,'fact') || !safe(entry.name,'fact'))return
    const hit=recipient?undefined:this.lookupCall(group,text)
    const call=hit?.member===this && memory?hit.evidence:undefined
    let named:'name'|'other'|undefined
    if (hit!==undefined) {
      if (hit?.member!==this) named='other'
      else if (!hit.evidence || (!memory && hit.evidence.score>=.8)) named='name'
    }
    const target=recipient??named
    const addressed=target==='mention' || target==='self' || target==='name'
    if(!memory && !addressed)return
    const {persona,interests}=groupCharacter(identity)
    const result=memory ? this.attention.consider(group,text,{name:entry.name,persona,...(call&&{call})},
      sender,target,
      !target && this.model ? {decide:input=>this.model!.decide(input,this.roster.attention.active(c.partner,interests)),profile:interests} : undefined,sentAt) : {context:[],reason:'明确点名'}
    if(!result || named==='other' || !safeGroupContext(result,safe))return
    const valid=()=>{
      if(this.controller.signal.aborted || this.groupEpoch!==epoch)return false
      const current=this.roster.channelProfile(c.partner)
      return current.version===version && current.policyEpoch===policyEpoch && current.identity.enabled!==false
    }
    const trigger=recipient==='mention'?'mention':recipient==='self'?'reply':addressed?'name':'ambient'
    return {...result,addressed,trigger,valid}
  }

  groupMember(sender:string,group:string) {
    const c=this.config
    if (c.channel!=='qq' || !c.enabled || c.groupReplies===false || c.senderId!==sender || !c.groups.includes(group) ||
        this.controller.signal.aborted || this.state.status!=='running' || !this.transport) return
    const {identity,memory,version,policyEpoch}=this.roster.channelProfile(c.partner)
    if (identity.enabled===false) return
    return {partner:c.partner,accountId:c.accountId,stamp:c.key+':'+version+':'+policyEpoch,memory,safe:groupCheck(identity)}
  }

  async directory(version:number,signal:AbortSignal,op:'groups'|'voices'|'sticker-count',group?:string) {
    const {config,transport}=this
    const current=()=>!this.controller.signal.aborted && this.state.status==='running' &&
      this.config===config && this.transport===transport && this.roster.channels.active(config)
    if(config.channel!=='qq' || config.version!==version || !transport || !current() || (group && !config.groups.includes(group)))return
    signal.throwIfAborted()
    if(op==='sticker-count'){
      if(!transport.stickerCount || !groupStickers(config))return
      const {identity}=this.roster.channelProfile(config.partner)
      const safe=groupCheck(identity)
      const count=await transport.stickerCount(signal,tag=>safe(tag,'fact'))
      if(current())return {count}
      return
    }
    const directory=group?await transport.listVoices?.(group,signal):await transport.listGroups?.(signal)
    signal.throwIfAborted()
    if(current())return directory
  }

  // Capture before reading media or starting other preflight work. The
  // cheap guard stays false after a policy change or a reconnect.
  qqLease():()=>boolean {
    const {config,transport}=this
    if (config.channel!=='qq' || !config.enabled || !config.autonomousActions || !transport ||
        this.state.status!=='running') return ()=>false
    const connected=transport.qqLease?.()
    return ()=>!this.controller.signal.aborted && this.state.status==='running' && this.transport===transport &&
      this.config===config && (connected?.()??true)
  }

  async qqCall(version:number,action:string,params:Record<string,unknown>,signal:AbortSignal,guard:()=>void):Promise<unknown> {
    const {config,transport}=this
    if (!transport?.qqCall || config.version!==version) throw Error('QQ 操作未授权或配置已变化。')
    const leased=this.qqLease()
    const current=()=>{
      signal.throwIfAborted()
      if (!leased() || !this.roster.channels.active(config)) throw Error('QQ 已断开或操作权限已变化。')
      guard()
    }
    current()
    // Retain the caller's signal across the scoped get_msg preflight and
    // operation. A new connection cannot inherit that check.
    const result=await transport.qqCall(action,params,signal,current)
    current()
    return result
  }

  // A consent change must not drop a socket, replay its inbox or retain
  // private excerpts collected under the previous setting.
  updateSharing(next:Connection) {
    if(!!next.nativeDirect!==!!this.config.nativeDirect){
      this.nativeEpoch++
      this.nativeSince=Date.now()
      this.nativeLifetime.abort()
      this.nativeLifetime=new AbortController()
      this.directSequence++
      delete this.state.directMessage
    }
    this.config=next
    this.directEpoch++
    this.sharedAt=Date.now()
    this.history.length=0
  }

  private connected() {
    const c=this.config
    if(c.channel==='qq')this.model?.enable(this,c.groupReplies!==false && !!c.attentionGroups?.length)
    this.state.status='running'
    this.state.message=c.groupReplies===false?'已连接，群聊回复已暂停':c.communityGroups?.length?'已连接，已开启全群参与':c.senderId?'已连接，等待消息':'请用本人微信发一条文字，再刷新确认账号'
  }

  updatePolicy(next:Connection) {
    const old=this.config
    this.transport?.updatePolicy?.(next)
    const mediaChanged=!!old.facesEnabled!==!!next.facesEnabled || !!old.replyVoiceEnabled!==!!next.replyVoiceEnabled ||
      old.voiceCharacter!==next.voiceCharacter || old.replyVoiceGroupId!==next.replyVoiceGroupId
    if (mediaChanged || groupStickers(old)!==groupStickers(next) || (old.mentionSender??true)!==(next.mentionSender??true) || (old.groupReplies??true)!==(next.groupReplies??true) ||
        (['groups','allGroups','attentionGroups','communityGroups','relayGroups','respondGroups','followGroups'] as const)
        .some(k=>(old[k]?.length??0)!==(next[k]?.length??0) || old[k]?.some(g=>!next[k]?.includes(g)))) {
      this.groupEpoch++
      this.attention.close()
      this.stamps.clear()
      this.groups?.disconnect(old)
    }
    if (!!old.mirrorDirect!==!!next.mirrorDirect) this.mirrorAt=Date.now()
    if (old.allowDirect!==next.allowDirect || mediaChanged) {
      this.updateSharing(next)
      this.directSequence++
      this.allowedAt=this.mirrorAt=this.sharedAt
      delete this.state.directMessage
    } else this.config=next
    if (this.state.status==='running') this.connected()
  }

  stop() {
    this.controller.abort()
    this.model?.enable(this,false)
    this.groups?.disconnect(this.config)
    this.transport?.close()
    this.history.length=0
  }

  async run(token:string) {
    const {signal}=this.controller
    const {state,config}=this
    const since=Date.now()
    let failures=0
    while (!signal.aborted) {
      const socket=new AbortController()
      const connectedSignal=AbortSignal.any([signal,socket.signal])
      try {
        this.stamps.clear()
        const link=this.transport=this.services.createTransport(this.config,token,since,this.followups,this.listener,this.attend,
          group=>this.attention.interrupt(group),this.recovery && this.archivedGroup)
        const actual=await link.validate(AbortSignal.any([signal,AbortSignal.timeout(24000)]),true)
        signal.throwIfAborted()
        if (actual!==config.accountId) throw Error()
        // One ordered private lane and one ordered group lane per socket.
        // Keep reading while the model runs, without overlapping relays.
        const queues=config.channel==='qq'?{
          group:new DirectDispatcher(connectedSignal,()=>{state.message='群聊处理失败，请检查渠道状态'}),
          direct:new DirectDispatcher(connectedSignal,()=>{state.directMessage='私聊处理失败，请检查渠道状态'}),
        }:undefined
        if (config.channel!=='wechat') this.connected()
        else state.message='正在核对微信登录，请用本人微信发一条文字后刷新'
        while (!signal.aborted) {
          const started=Date.now()
          const page=await link.poll(this.cursor,signal)
          signal.throwIfAborted()
          if (state.status!=='running') this.connected()
          failures=0
          if (page.directRejected && this.config.allowDirect) {
            this.directSequence++
            state.directMessage='好友身份未核实，私聊未发送。请检查好友关系和 QQ 连接。'
          }
          // A batch can wait behind an earlier reply. Enabling automatic
          // memory must not import messages accepted while it was off.
          const dispatch:Dispatch=this.journal && page.messages.length && this.roster.automaticMemory(config.partner)
            ? {journal:this.journal} : {}
          dispatch.nativeEpoch=this.nativeEpoch
          for (const event of page.messages) {
            signal.throwIfAborted()
            if (!config.senderId && config.channel==='wechat') {
              if (!state.candidate && event.senderId && !event.groupId) {
                state.candidate=event.senderId
                state.message='请核对发言账号，确认前不会回复'
              }
              continue
            }
            if (!queues) {
              await this.respond(link,event,connectedSignal,dispatch)
              continue
            }
            const queue=event.groupId?queues.group:queues.direct
            if (queue.has(event.id)) continue
            const epoch=this.groupEpoch
            if (!event.groupId) await queue.waitForCapacity()
            const respond=async()=>{
              if (event.groupId) {
                // A relay can arrive while this account waits for events.
                while (this.groupServing) await this.groupServing
                if (epoch!==this.groupEpoch || this.config.groupReplies===false) return
              } else if (!this.config.allowDirect || (event.receivedAt??0)<this.allowedAt) {
                return
              }
              connectedSignal.throwIfAborted()
              await this.respond(link,event,connectedSignal,dispatch)
            }
            try { queue.enqueue([event.id],'queue',respond) }
            catch (error) {
              // A full group queue must never suspend private reception.
              if (!event.groupId || connectedSignal.aborted) throw error
              state.message='群聊消息积压，部分消息未接话。私聊仍可用。'
            }
          }
          this.cursor=page.cursor
          // Servers may return an empty long poll immediately. Never spin.
          const interval=config.channel==='mattermost'?8000:config.channel==='qq'?150:2200
          const wait=interval-(Date.now()-started)
          if (wait>0) await delay(wait,undefined,{signal})
        }
      } catch {
        if (signal.aborted) return
        state.status='starting'
        state.message='连接中断，稍后自动重试'
        failures++
      } finally {
        socket.abort()
        this.attention.close()
        this.groups?.disconnect(this.config)
        this.transport?.close()
        this.transport=undefined
      }
      if (failures>=6 && config.channel!=='qq') {
        state.status='error'
        state.message='连接未恢复，请停用后核对登录信息再启用'
        return
      }
      await delay(Math.min(60000,2000*2**(failures-1)),undefined,{signal}).catch(()=>{})
    }
  }

  private async respond(link:Transport,event:Incoming,signal:AbortSignal,dispatch:Dispatch) {
    const lane=event.groupId?'groupServing':'directServing'
    const task=this[lane]=this.handle(link,event,signal,dispatch)
    try { await task } finally {
      if (this[lane]===task) {
        this[lane]=undefined
        if (!event.groupId) this.pendingPrivate=undefined
      }
    }
  }

  private sendAnswer(link:Transport,event:Incoming,signal:AbortSignal,answer:ChannelAnswer,
    guard:()=>void,segmented?:boolean,safe?:(text:string)=>boolean) {
    // Serialize only ready WeChat batches. A new reply must not split a
    // previous result's text from its attachments while the upload runs.
    const send=()=>this.sendBatch(link,event,signal,answer,guard,segmented,safe)
    if (this.config.channel!=='wechat') return send()
    const batch=this.outgoing.then(send)
    this.outgoing=batch.catch(()=>{})
    return batch
  }

  private async sendBatch(link:Transport,event:Incoming,signal:AbortSignal,answer:ChannelAnswer,
    guard:()=>void,segmented?:boolean,safe?:(text:string)=>boolean) {
    signal.throwIfAborted()
    guard()
    const root=this.workspace??''
    const upload=this.config.channel==='wechat' && !event.groupId && !!answer.files?.length
    const text=deliveryText(root,answer.reply,answer.files??[],upload)
    if (event.groupId && !safe?.(text)) throw Error('群回复不可公开')
    if (!upload) return link.send(event,text,signal,guard,undefined,segmented)
    await withDeliveryFiles(root,answer.files!,signal,files=>{
      guard()
      if (answer.resendHashes) {
        // Check the actual staged bytes before sending even the first bubble.
        if (files.length!==answer.resendHashes.length || files.some((file,i)=>file.contentHash!==answer.resendHashes![i]))
          throw new ChannelDeliveryError('原附件已经变化，未发送。')
      } else {
        const c=this.config
        const session=this.roster.linkedSession(c.partner)
        if (session) {
          const digest=receiptHash(c.accountId,event.senderId,event.groupId,event.id)
          const records=files.map((file,i)=>({path:relative(root,resolve(root,answer.files![i]!)),hash:file.contentHash??''}))
          // Record the verified batch, not a delivery acknowledgement. The
          // owner can request it again even after an ambiguous network error.
          try {this.roster.channels.rememberFiles(c,session,digest,records)}
          catch {this.ctx.logger?.warn('同伴未能记录本次附件，后续可能无法补发。')}
        }
      }
      return link.send(event,text,signal,guard,undefined,segmented,files)
    })
  }

  // The foreground acknowledgement is complete. Never hold a polling lane
  // while the child works or look up a newer message as its destination.
  private finishLater(link:Transport,target:Incoming,signal:AbortSignal,completion:Promise<ChannelAnswer>,
    guard:()=>void,status:(message:string)=>void,segmented?:boolean,safe?:(text:string)=>boolean,
    delivered?:(text:string)=>void) {
    void completion.then(async answer=>{
      await this.sendAnswer(link,target,signal,answer,guard,segmented,safe)
      status('后台任务结果已送达')
      if (delivered && !signal.aborted && !answer.reply.startsWith('【DSH 状态】')) {
        // Forgetting an in-memory hint cannot turn a confirmed send into a failure.
        try {
          guard()
          delivered(deliveryText(this.workspace??'',answer.reply,answer.files??[],false))
        } catch { /* The grant may already have changed. */ }
      }
    }).catch(error=>{
      if (signal.aborted) return
      status(error instanceof ChannelDeliveryError?error.message:'后台结果未确认送达，未自动重发，请在 DSH 会话中查看。')
    })
  }

  // Count ambiguous names even when the other bot is paused, busy or
  // opted out. Calling another partner also preempts this bot's follow-up.
  private lookupCall(group:string,text:string) {
    return leadingCall(text,this.live.values(),runtime=>{
      const c=runtime.config
      if (c.channel!=='qq' || c.groupReplies===false || c.senderId!==this.config.senderId || !c.groups.includes(group)) return
      const {entry,identity}=runtime.roster.channelProfile(c.partner)
      return identity.wakeAliases ? {name:entry.name,wakeAliases:identity.wakeAliases} : entry
    })
  }
  private readonly listener:QQListener=(group,text)=>{
    const match=this.lookupCall(group,text)
    if (match===undefined || match?.evidence && match.evidence.score<.8) return
    if (match?.member!==this) return 'other'
    const {identity}=this.roster.channelProfile(this.config.partner)
    return identity.enabled===false || !groupCheck(identity)(text,'fact')?'other':'self'
  }

  private participates(owner:string,group:string) {
    const c=this.config
    return c.channel==='qq' && c.enabled && c.groupReplies!==false && c.senderId===owner && c.groups.includes(group) &&
      c.relayGroups?.includes(group) && !this.controller.signal.aborted && this.state.status==='running' && this.transport
  }

  private peers(group:string,used:readonly string[]) {
    const result=[]
    if (used.length>=3 || !this.participates(this.config.senderId,group)) return []
    for (const runtime of this.live.values()) {
      const link=runtime.participates(this.config.senderId,group)
      if (!link || runtime.roster!==this.roster) continue
      const {entry,identity,version,mind}=this.roster.channelProfile(runtime.config.partner)
      if (identity.enabled===false || !validMentionName(entry.name) || !groupCheck(identity)(entry.name)) continue
      result.push({runtime,link,name:entry.name,version,mind})
    }
    // Count even busy names for ambiguity. Never silently address the other
    // person just because one of two namesakes is currently replying.
    const names=new Set<string>(),duplicates=new Set<string>()
    for (const {name} of result) {
      if (names.has(name.toLowerCase())) duplicates.add(name.toLowerCase())
      names.add(name.toLowerCase())
    }
    return result.filter(p=>!used.includes(p.runtime.config.accountId) && !p.runtime.groupServing &&
      !duplicates.has(p.name.toLowerCase())).slice(0,24)
  }

  private privateRecall(memory:Awaited<ReturnType<AccountJournal['recall']>>) {
    // DSH excerpts require the separate, revocable continuity window. Never
    // rebuild a cleared window or replay another channel from the diary.
    if (this.config.shareDirect) return {summaries:memory.summaries}
    const turns=memory.recent.slice(-6).filter(row=>row.source==='direct' && row.key &&
      /^[a-f0-9]{64}$/.test(row.key) && canStoreExchange(row.prompt) && canStoreExchange(row.reply))
    const receipts=this.roster.channels.claimedBatch(this.config,turns.map(row=>row.key!))
    const recent=turns.filter(row=>receipts.has(row.key!)).map(({prompt,reply,at})=>({prompt,reply,at}))
    return {summaries:memory.summaries,recent}
  }

  private async handle(link:Transport,event:Incoming,signal:AbortSignal,{handoff,journal:received,nativeEpoch}:Dispatch) {
    const {config:c,roster,state}=this
    if (event.groupId && c.groupReplies===false) return
    const account={channel:c.channel,connectionId:c.accountId}
    const owner:OwnerBinding={...account,database:roster.database,partner:c.partner,enabled:c.enabled,
      allowDirect:c.allowDirect,groups:c.groups,senderId:c.senderId}
    const delivery:ChannelDelivery={...account,admitted:true,authorVerified:true,senderId:event.senderId,
      ...(event.groupId===undefined?{kind:'direct'}:{kind:'group',groupId:event.groupId})}
    const member=event.senderId!==c.senderId
    if(member && (c.channel!=='qq' || !event.groupId || !c.groups.includes(event.groupId) ||
      !c.communityGroups?.includes(event.groupId) || !(event.attention || event.wakeOnly) || handoff))return
    if(event.wakeOnly && (c.channel!=='qq' || !event.groupId || !event.archivedGroup || handoff ||
      (member && !c.attentionGroups?.includes(event.groupId)) ||
      this.recovery?.archivedGroup(event.groupId)!==event.archivedGroup))return
    const audience=member?'group':ownerAudience(roster.database,c.partner,owner,delivery)
    if (!audience || !event.id || !event.text.trim()) return
    if(audience==='direct' && (handoff || nativeEpoch!==this.nativeEpoch ||
        (this.nativeSince && (event.receivedAt??0)<this.nativeSince)))return
    if (audience==='group') {
      const group=event.groupId!
      for (const runtime of this.live.values()) {
        if (runtime.config.channel==='qq' && runtime.config.accountId===event.senderId) return
      }
      if (event.mentions) {
        const known=new Set<string>()
        for (const runtime of this.live.values()) {
          if (runtime.participates(c.senderId,group)) known.add(runtime.config.accountId)
        }
        if (!event.mentions.every(id=>known.has(id))) return
      }
    }
    const profile=roster.channelProfile(c.partner)
    const follow=event.follow, attention=event.attention
    const spontaneous=attention && !attention.addressed
    if (event.ordinary && (c.channel!=='qq' || member || handoff || !event.groupId || !c.allGroups?.includes(event.groupId) ||
        attention || event.named || follow || event.mentions || !groupCheck(profile.identity)(event.text,'fact'))) return
    if(attention && (c.channel!=='qq' || !event.groupId || !c.attentionGroups?.includes(event.groupId) ||
        (handoff && spontaneous) || event.mentions || event.named || follow || !attention.valid() ||
        (spontaneous && !this.groups?.reserveAttention(event.groupId,event.senderId,event.groupEventId??event.id))))return
    if (event.named && (!event.groupId || !c.respondGroups?.includes(event.groupId) ||
        this.listener(event.groupId,event.text)!=='self')) return
    if (follow && (!event.groupId || !tracksGroup(c,event.groupId) || !profile.memory ||
        profile.version!==follow.version || profile.mind!==follow.mind || !groupCheck(profile.identity)(event.text))) return
    if (profile.identity.enabled===false) {
      this.history.length=0
      state.message='角色设定已暂停，不回复消息'
      return
    }
    const safe=groupCheck(profile.identity)
    if(event.wakeOnly && (!safe(event.text,'fact') || !safe(profile.entry.name,'fact')))return
    const digest=receiptHash(c.accountId,event.senderId,event.groupId,event.id)
    if (!roster.channels.claim(c,digest)) return
    const voice=!!wantsVoice(c,event)
    const qqStyle=!handoff && expression(c,voice)
    const qqDirect=audience==='direct' && c.channel==='qq'
    const sequence=qqDirect?++this.directSequence:0
    const directEpoch=this.directEpoch, groupEpoch=this.groupEpoch, mirrorAt=this.mirrorAt
    const status=(message:string)=>{
      if (qqDirect) {
        if (this.controller.signal.aborted || !this.config.allowDirect || this.directSequence!==sequence) return
        state.directMessage=new Date().toLocaleTimeString('zh-CN',{hour12:false})+' · '+message
      } else state.message=message
    }
    if (qqDirect) {
      this.pendingPrivate=profile
      status('已收到私聊，正在生成回复')
    }
    if (audience==='direct' && c.nativeDirect) {
      // A normal host turn already owns its tools, history, reflection,
      // memory and approvals. Never mirror it, run a second model or learn
      // the same message from the channel's post-delivery handler.
      const active=AbortSignal.any([signal,this.nativeLifetime.signal])
      const guard=()=>{
        active.throwIfAborted()
        const current=this.config
        if (this.transport!==link || directEpoch!==this.directEpoch || !current.nativeDirect ||
            !current.allowDirect || current.accountId!==c.accountId || current.senderId!==event.senderId ||
            !roster.channels.active(current))throw Error()
        const latest=roster.channelProfile(c.partner)
        if (latest.version!==profile.version || latest.identity.enabled===false) throw Error()
      }
      let sending=false
      try {
        if(!this.native || !event.receivedAt || event.senderId===c.accountId)throw Error()
        const turn=await this.native({partner:c.partner,channel:c.channel,digest,text:event.text,signal:active,guard,status,...(qqStyle && {qqStyle})})
        if (turn.completion) turn.guard()
        const target=turn.completion && link.reserveCompletion?.(event)
        sending=true
        await this.sendAnswer(link,event,active,turn,turn.guard,profile.identity.segmentedReplies)
        if (turn.completion && target)
          this.finishLater(link,target,active,turn.completion,turn.guard,status,profile.identity.segmentedReplies)
        status(turn.completion && !target?'后台结果请在 DSH 主会话中查看':'主会话回复已送达')
      } catch (error) {
        if (!active.aborted)status(error instanceof ChannelDeliveryError?error.message:
          sending?'发送结果未确认，未自动重发':'未转发回复，请查看 DSH 主会话的状态和审批')
      }
      return
    }
    const mayRemember=profile.memory && (!profile.automatic || !this.journal || !!received)
    const privateChat=audience==='direct' && mayRemember
    const journal=!member && !handoff && profile.automatic && received?.available!==false ? received : undefined
    const eventId=event.groupEventId??event.id
    const recent=event.groupId && profile.memory && !follow && !handoff && !attention && !event.wakeOnly ?
      this.groups?.read(c.senderId,event.groupId,eventId) : undefined
    // The socket may have queued this event before the owner opted in.
    // A missing timestamp still permits a reply, never sharing.
    const continuity=privateChat && c.shareDirect && (event.receivedAt??0)>=this.sharedAt
      ? roster.privateHistory(c,owner,delivery) : undefined
    const mirror=privateChat && c.channel==='qq' && c.mirrorDirect && this.directFeed &&
      (event.receivedAt??0)>=mirrorAt ? this.roster.linkedSession(c.partner) : undefined
    const guard=()=>{
      signal.throwIfAborted()
      handoff?.guard()
      const latest=roster.channelProfile(c.partner)
      if ((attention && !handoff && !attention.valid()) || this.transport!==link || latest.version!==profile.version || latest.mind!==profile.mind ||
          (audience==='direct' ? this.directEpoch!==directEpoch || (continuity && !continuity.valid()) :
            this.groupEpoch!==groupEpoch)) throw Error()
    }
    // Recover the archived route independently of a decision to speak.
    // This branch runs only after QQ validated the sender and the roster
    // claimed a fresh receipt. A quiet wake can never invoke the model.
    const groupName=event.groupId && link.groupName?.(event.groupId)
    const origin=event.groupId?{groupId:event.groupId,...(groupName && safe(groupName,'fact') && {groupName}),eventId,
      partner:c.partner,accountId:c.accountId,senderId:event.senderId,name:profile.entry.name,
      ...(member&&{member:true as const}),prompt:event.text}:undefined
    if(event.archivedGroup && origin && this.recovery && !handoff && safe(event.text,'fact') && safe(profile.entry.name,'fact')){
      try {
        if(await this.recovery.reopenGroup({...origin,prompt:''},event.archivedGroup,guard))
          state.message='QQ 群有新消息，已新建群会话'
      } catch {
        if(!signal.aborted)state.message='未能重新打开 QQ 群会话'
      }
    }
    if(event.wakeOnly)return
    if (this.historyVersion!==profile.mind || this.personaVersion!==profile.version) this.history.length=0
    const finishInteraction=audience==='direct'?roster.privateInteraction(c.partner):undefined
    let sending=false,delivered=false,changed=false,retried=false
    try {
      if(event.archivedGroup)guard()
      const used=[...handoff?.used??[],c.accountId]
      const peers=event.groupId && !event.ordinary && !member && !spontaneous && !event.mentions && !event.named && !follow && safe(event.text,'fact') && safe(profile.entry.name) ?
        this.peers(event.groupId,used) : []
      const names=peers.map(peer=>peer.name)
      const input:ReplyInput={entry:profile.entry,identity:profile.identity,zone:profile.zone,audience,
        ...(qqStyle && {qqStyle}),
        ...(handoff ? {notes:[],previous:handoff.previous} : member ? {notes:[]} : roster.accountContext(c.partner,owner,delivery,event.text)),
        ...(attention && !handoff && {attention:{context:attention.context,reason:attention.reason,addressed:attention.addressed,
          ...(attention.trigger&&{trigger:attention.trigger}),...(attention.timeline&&{timeline:attention.timeline})}}),
        ...(names.length && {peers:names}),
        ...(recent?.turns.length && {recentGroup:recent.turns}),
        ...(follow && {follow:{prompt:follow.prompt,reply:follow.reply}}),
        prompt:event.text,history:privateChat?(c.shareDirect?continuity?.history??[]:this.history.slice()):[]}
      if(origin) {
        const trigger=handoff?'relay':attention?.trigger??(attention?.addressed===false?'ambient':event.ordinary?'ordinary':event.named?'name':follow?'follow':'mention')
        input.group={trigger,...(event.sentAt && {at:event.sentAt})}
        // Only accepted public turns reach here. No per-message SDK reads in the listener.
        const expression=input.attention && profile.memory && roster.groupExpression(c.partner)
        const sample=trigger==='ambient' && expression && !expression.manual && roster.publicState?.(c.partner)
        const [guidance,state]=await Promise.all([
          roster.publicGuidance?.(),
          sample ? Promise.race([sample.catch(()=>undefined),delay(750,undefined,{ref:false})]) : undefined,
        ])
        guard()
        if(guidance)input.brainGuidance=guidance
        if(input.attention && expression) {
          input.attention.mood=expression.mood
          if(state)input.attention.brainState=state
        }
      }
      if (origin && !handoff && !voice && groupStickers(c) && link.stickerOptions) {
        const list=await link.stickerOptions(event,signal).catch(()=>[])
        guard()
        const choices=list.filter(item=>item.tags.length && item.tags.every(tag=>safe(tag,'fact')))
        if(choices.length)input.stickers={choices}
      }
      if (journal && privateChat && canStoreExchange(event.text)) {
        const memory=await journal.recall(c.partner).catch(()=>undefined)
        guard()
        if (memory) input.journal=this.privateRecall(memory)
      }
      let reply:string
      let nativeTurn:Awaited<ReturnType<NativeGroup>>|undefined
      let background=false
      // A skill gesture is a valid request from the bound owner. Keep it
      // out of memory, and still check its full argument text for privacy.
      const publicInput=!member && !handoff ? event.text.replace(/^\/([a-z0-9-]+)(?=\s|$)/u,'技能 $1') : event.text
      if (origin && this.nativeGroup && safe(publicInput,'fact') && safe(profile.entry.name,'fact')) {
        // New groups stay unbound while silent. Reuse a positive decision
        // without a second model call.
        const prepared=spontaneous || event.ordinary?await this.services.channelReply(this.ctx,input,signal):undefined
        guard()
        if((spontaneous || event.ordinary) && !prepared){state.message='已判断本轮适合旁听';return}
        const group=origin.groupId
        nativeTurn=await this.nativeGroup({input,digest,signal,status,origin,...(prepared&&{prepared}),
          guard:()=>{
            if (!background) {
              guard()
              if (recent?.turns.length && !recent.valid()) throw Error()
            } else {
              // A new message can advance the recent window, including the
              // owner's own acknowledged prompt. Recheck durable grants.
              signal.throwIfAborted()
              const latest=roster.channelProfile(c.partner)
              const current=this.config
              if (this.transport!==link || this.groupEpoch!==groupEpoch || current.groupReplies===false ||
                  current.senderId!==event.senderId || current.accountId!==c.accountId || !current.groups.includes(group) ||
                  latest.version!==profile.version || latest.identity.enabled===false || latest.memory!==profile.memory) throw Error()
            }
            if (!roster.channels.active(this.config))throw Error()
          }})
        reply=deliveryText(this.workspace??'',nativeTurn.reply,nativeTurn.files??[],false)
        if (nativeTurn.files?.length && !safe(reply)) throw Error()
      } else if (qqDirect) {
        const deadline=AbortSignal.any([signal,AbortSignal.timeout(90_000)])
        const first=AbortSignal.any([deadline,AbortSignal.timeout(45_000)])
        try { reply=await this.services.channelReply(this.ctx,input,first) }
        catch (error) {
          deadline.throwIfAborted()
          if (!first.aborted && !(error instanceof TemporaryModelFailure)) throw error
          retried=true
          status('模型暂时不可用，正在重试一次')
          await delay(error instanceof TemporaryModelFailure?error.delayMs:750,undefined,{signal:deadline})
          guard()
          if (!roster.channels.active(this.config)) throw Error()
          reply=await this.services.channelReply(this.ctx,input,deadline)
        }
      } else reply=await this.services.channelReply(this.ctx,input,signal)
      guard()
      if(spontaneous && !reply) {
        state.message='已判断本轮适合旁听'
        return
      }
      const completion=!member && !handoff && !event.ordinary && !spontaneous ? nativeTurn?.completion : undefined
      const target=completion && link.reserveCompletion?.(event)
      const relay=names.length && !nativeTurn?.completion && !nativeTurn?.files?.length ? parseRelay(reply,names) : undefined
      const recipient=relay && peers.find(peer=>peer.name===relay.name)
      const checkRecipient=()=>{
        if (!recipient) return false
        const {runtime}=recipient
        const current=roster.channelProfile(runtime.config.partner)
        return !runtime.groupServing && runtime.participates(c.senderId,event.groupId!)===recipient.link &&
          current.version===recipient.version && current.mind===recipient.mind
      }
      const next=recipient && checkRecipient() ? recipient : undefined
      const text=relay?.text??reply
      const selection=input.stickers?.selected
      const sticker=selection && selection.text===text && !relay && !nativeTurn?.completion && !nativeTurn?.files?.length ?
        selection.image : undefined
      let mediaStatus:string|undefined
      sending=true
      try {
        await link.send(event,text,signal,()=>{
          guard()
          nativeTurn?.guard()
          if (recent?.turns.length && !recent.valid()) throw Error()
          if (next && (!checkRecipient() || !roster.channels.active(next.runtime.config))) throw Error()
          if (!roster.channels.active(this.config)) throw Error()
        },next?.link,profile.identity.segmentedReplies,undefined,sticker)
      } catch(error) {
        // The text already has a QQ receipt. Record it once even when the
        // optional custom face did not return a receipt.
        if(!sticker || !(error instanceof ChannelDeliveryError) || !error.sentText)throw error
        mediaStatus=error.message
      }
      signal.throwIfAborted()
      delivered=true
      if (completion && target && nativeTurn) {
        background=true
        this.finishLater(link,target,signal,completion,nativeTurn.guard,status,profile.identity.segmentedReplies,safe,answer=>{
          const group=event.groupId
          if (!group || !profile.memory || event.mentions || !safe(event.text,'fact') || !safe(answer)) return
          if (this.config.attentionGroups?.includes(group))
            this.attention.delivered(group,event.text,answer,event.senderId)
          // confirm only updates the exact original slot, never a newer mention.
          if (!follow && tracksGroup(this.config,group) && event.text.length<=2000 && answer.length<=2000 && safe(answer,'fact'))
            this.followups.confirm(event,{prompt:event.text,reply:answer,version:profile.version,mind:roster.mindVersion(c.partner)})
        })
      }
      status(mediaStatus??(qqDirect?(retried?'私聊已重试并送达':'私聊回复已送达'):'最近一条回复已送达'))
      guard()
      const memorable=canStoreExchange(event.text) && canStoreExchange(reply)
      if (!journal && privateChat && !c.shareDirect && memorable) {
        this.history.push({prompt:event.text.slice(0,2000),reply})
        if (this.history.length>4) this.history.shift()
      }
      if (mayRemember && !event.ordinary && !member && !handoff && !follow && !event.named && !spontaneous)
        roster.rememberDelivery(c.partner,owner,delivery,event.text,continuity && {reply,valid:continuity.valid},event.receivedAt??0)
      const mind=roster.mindVersion(c.partner)
      if (audience==='direct') {
        this.historyVersion=mind
        this.personaVersion=profile.version
      } else if (this.pendingPrivate?.mind===profile.mind && mind!==profile.mind) {
        // This verified owner turn can only propose a review note. It
        // neither changes private consent nor revokes an existing note.
        this.pendingPrivate.mind=mind
      }
      if (journal && !event.ordinary && memorable && (privateChat || (safe(event.text,'fact') && !reportedInput(event.text)))) {
        const valid=()=>{
          if (signal.aborted || this.transport!==link ||
              (privateChat ? this.directEpoch!==directEpoch : this.groupEpoch!==groupEpoch)) return false
          const current=roster.channelProfile(c.partner)
          return current.automatic && current.identity.enabled!==false && current.version===profile.version &&
            current.mind===mind && roster.channels.active(this.config)
        }
        // Mirror notifications do not author another turn. Group answers may
        // quote bystanders, so only the bound owner's own words are recorded.
        const data={key:digest,source:audience,channel:c.channel,at:Date.now(),prompt:event.text,reply:privateChat?reply:''}
        void Promise.resolve().then(()=>journal.record(c.partner,data,valid))
          .catch(()=>this.ctx.logger?.warn('渠道回复已送达，未能写入共同记忆。'))
      }
      if(mirror && this.directFeed && memorable) {
        const valid=()=>{
          if(signal.aborted || this.directEpoch!==directEpoch || this.mirrorAt!==mirrorAt ||
            !this.config.mirrorDirect || !roster.channels.active(this.config))return false
          const current=roster.channelProfile(c.partner)
          return current.version===profile.version && current.memory && current.identity.enabled!==false &&
            roster.linkedSession(c.partner)===mirror
        }
        const write=this.directFeed
        void Promise.resolve().then(()=>write({session:mirror,partner:c.partner,accountId:c.accountId,senderId:c.senderId,
          name:profile.entry.name,eventId,prompt:event.text,reply,at:event.receivedAt!,repliedAt:Date.now(),valid}))
          .then(saved=>{if(saved===false && !signal.aborted)status('QQ 已送达，未写入主会话，请检查会话关联')})
          .catch(()=>{if(!signal.aborted)status('QQ 已送达，主会话写入失败')})
      }
      if(event.groupId && c.attentionGroups?.includes(event.groupId) && profile.memory && !next && !handoff &&
          !event.mentions && safe(event.text,'fact') && safe(text)) {
        this.attention.delivered(event.groupId,event.text,text,event.senderId)
      }
      if (event.groupId && this.groups) {
        // Dispatch only after the platform's acknowledgement. A host-side
        // recording error must not cause a resend or suppress an approved @.
        const groupName=link.groupName?.(event.groupId)
        void this.groups.delivered({groupId:event.groupId,...(groupName && {groupName}),eventId,
          partner:c.partner,accountId:c.accountId,senderId:event.senderId,name:profile.entry.name,...(member&&{member:true as const}),
          prompt:event.text,reply:next?text+' @'+next.name:text},c.senderId)
          .catch(()=>this.ctx.logger?.warn('QQ 已送达，群会话记录暂时不可用。'))
      }
      if (!next && !handoff && !follow && !spontaneous && !event.ordinary && !event.mentions && profile.memory && event.groupId && tracksGroup(c,event.groupId)) {
        if (event.text.length<=2000 && safe(event.text,'fact') && safe(text,'fact')) {
          this.followups.confirm(event,{prompt:event.text,reply:text,version:profile.version,mind})
        }
      }
      if (next && checkRecipient()) {
        // Only the original addressee may learn from the owner's words.
        // Forward the public reply after the transport acknowledged it.
        profile.mind=mind
        const active=AbortSignal.any([signal,next.runtime.controller.signal])
        await next.runtime.respond(next.link,event,active,{handoff:{previous:{name:profile.entry.name,text},used,guard}})
      }
    } catch (error) {
      if (signal.aborted && !qqDirect) return
      if(attention && !handoff && !attention.valid()) {state.message='话题已变化，本次未接话';return}
      if (qqDirect) {
        try {guard()} catch {changed=true}
        status(delivered?'QQ 已送达，本地记录未完成':
          sending?'发送结果未确认，未自动重发':
          signal.aborted?'连接已中断，私聊未发送':
          changed?'设定或权限已变化，私聊未发送':
          retried?'重试后仍未生成完整回复，私聊未发送':
          error instanceof Error && error.name==='TimeoutError'?'模型超时，私聊未发送':
          '模型未生成可用回复，私聊未发送')
      } else state.message=sending?'发送结果未确认，未自动重发':'本次未回复，请检查模型、权限或最新设定'
    } finally { finishInteraction?.() }
  }
}
