import { groupCharacter } from './group-character.js'
import type { AttentionRuntime } from './attention-runtime.js'
import { channelDefinitions } from './channel-adapters/definition.js'
import { QQGroupHistory } from './channel-runtime/group-history.js'
import { ChannelInbox, admit, type Accepted, type LiveStatus } from './channel-runtime/inbox.js'
import { ChannelOutbox } from './channel-runtime/outbox.js'
import { receiveMedia, stageMedia } from './channel-runtime/incoming-media.js'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { channelReply } from './channel-reply.js'
import { mayListen, publicGroupPrompt } from './group-dialogue.js'
import { TemporaryModelFailure } from './model-text.js'
import { createTransport } from './channel-transport.js'
import { ChannelDeliveryError, deliveryText } from './channel-files.js'
import type { Connection } from './channel-store.js'
import { notificationTarget, type NotificationTarget, type NotifyResult } from './channel-notify.js'
import { QQAttention, safeGroupContext } from './qq-attention.js'
import { takeQQParts } from './channel-adapters/qq-receipts.js'
import type { Attend, NativeDirect, NativeGroup, PrivateFeed, Incoming, QQGroupRecovery, ReplyInput, Transport } from './channel-types.js'
import { canStoreExchange, groupCheck, groupReplyCheck } from './memory.js'
import { reportedInput } from './attunement.js'
import type { AccountJournal } from './journal.js'
import { parseRelay, validMentionName } from './room-mention.js'
import { StickerChoice, StickerCollection } from './qq-collect.js'
import { collectionEnabled, groupStickers } from './qq-expression.js'
import { presentation, replyContext } from './channel-runtime/reply-context.js'
import { QQFollowups, leadingCall, tracksGroup, type QQListener } from './channel-follow.js'
import type { Roster } from './roster.js'
import type { TtsService } from './tts/index.js'

export type { LiveStatus }
export const channelServices={ createTransport, channelReply }

interface Handoff {
  previous: {name:string;text:string}
  used: readonly string[]
  guard: () => void
}
type Dispatch = {journal?:AccountJournal; handoff?:Handoff; nativeEpoch?:number}

export { QQGroupHistory }

export interface ChannelRuntimeOptions {
  services?:typeof channelServices|undefined
  live?:ReadonlyMap<string,ChannelRuntime>|undefined
  followups?:QQFollowups|undefined
  groups?:QQGroupHistory|undefined
  directFeed?:PrivateFeed|undefined
  journal?:AccountJournal|undefined
  native?:NativeDirect|undefined
  nativeGroup?:NativeGroup|undefined
  workspace?:string|undefined
  recovery?:QQGroupRecovery|undefined
  model?:AttentionRuntime|undefined
  tts?:TtsService|undefined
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
  private readonly groupServing=new Map<string,{event:Incoming;task:Promise<void>}>()
  private directServing:Promise<void> | undefined
  private readonly outbox:ChannelOutbox
  private readonly services:typeof channelServices
  private readonly live:ReadonlyMap<string,ChannelRuntime>
  private readonly followups:QQFollowups
  private readonly recovery:QQGroupRecovery|undefined
  get serving() {return this.groupServing.values().next().value?.task??this.directServing}
  private cursor:string | undefined
  readonly state:LiveStatus={status:'starting',message:'正在验证账号'}
  constructor(private readonly ctx:Context,private readonly roster:Roster,private config:Connection,
    private readonly options:ChannelRuntimeOptions={}) {
    this.services=options.services??channelServices
    this.live=options.live??new Map()
    this.followups=options.followups??new QQFollowups()
    this.recovery=options.recovery
    this.outbox=new ChannelOutbox(ctx,roster,()=>this.config,options.workspace)
  }

  private readonly attention=new QQAttention()
  private readonly stickers=new StickerCollection()

  private offerCollection({config,profile,digest,safe,link}:Accepted,signal:AbortSignal){
    if(!collectionEnabled(config) || !link.qqCall || !link.qqLease)return
    const lease=this.qqLease()
    const collection=new StickerChoice(safe)
    const guard=()=>{
      if(!lease() || this.config!==config || this.roster.channelProfile(config.partner).version!==profile.version)
        throw Error('收藏授权已变化')
    }
    const submit=()=>this.stickers.submit(collection,{config,store:this.roster.channels,workspace:'',
      call:(...args)=>this.qqCall(config.version,...args)},digest,signal,guard)
    return {collection,submit}
  }
  notificationIssue(config:Connection) {
    if(this.controller.signal.aborted || this.state.status!=='running' || !this.transport?.notify ||
      this.config.version!==config.version || notificationTarget(this.config)?.binding!==notificationTarget(config)?.binding)
      return '请先连接当前账号。'
    if(!this.transport.notificationReady?.())return config.channel==='wechat'
      ?'微信私聊上下文缺失或已失效，请先用本人账号给同伴发一句文字。':'请检查 QQ 连接和好友关系。'
  }
  async notify(target:NotificationTarget,text:string,signal:AbortSignal,valid:()=>boolean):Promise<NotifyResult> {
    const c=this.config,link=this.transport
    if(!link?.notify || c.channel!==target.channel || notificationTarget(c)?.binding!==target.binding ||
      this.notificationIssue(c))return 'missed'
    const active=AbortSignal.any([signal,this.controller.signal,AbortSignal.timeout(30_000)])
    const guard=()=>{
      active.throwIfAborted()
      if(this.transport!==link || this.config!==c || this.state.status!=='running' || !c.enabled || !c.allowDirect ||
        !valid() || !this.roster.channels.active(c) || this.roster.channelProfile(c.partner).identity.enabled===false)
        throw Error('通知已取消或私聊授权已变更。')
    }
    return this.outbox.notify(link,text,active,guard)
  }

  private localBot(sender:string) {
    for(const runtime of this.live.values())
      if(runtime.config.channel==='qq' && runtime.config.accountId===sender)return true
    return false
  }
  private groupAllowed(group:string,event:Incoming) {
    if(this.localBot(event.senderId))return false
    if(!event.mentions)return true
    const known=new Set<string>()
    for (const runtime of this.live.values()) {
      if (runtime.participates(this.config.senderId,group)) known.add(runtime.config.accountId)
    }
    return event.mentions.every(id=>known.has(id))
  }

  private readonly stamps=new Map<string,string>()
  private readonly archivedGroup=(group:string,text:string,sender:string)=>{
    const archived=this.recovery?.archivedGroup(group)
    if(!archived || this.controller.signal.aborted)return
    if (this.localBot(sender)) return
    const {identity,entry}=this.roster.channelProfile(this.config.partner)
    const safe=groupCheck(identity)
    if(identity.enabled!==false && safe(text,'fact') && safe(entry.name,'fact'))return archived
  }
  private readonly attend:Attend=(group,text,sender,recipient,sentAt,address)=>{
    const c=this.config
    const epoch=this.groupEpoch
    if(c.groupReplies===false || !c.attentionGroups?.includes(group) ||
       (sender!==c.senderId && !c.communityGroups?.includes(group)))return
    if (this.localBot(sender)) return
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
    const {persona,interests}=groupCharacter(identity),{model}=this.options
    const result=memory ? this.attention.consider(group,text,{name:entry.name,persona,...(call&&{call})},
      sender,target,
      !target && model ? {decide:input=>model.decide(input,this.roster.attention.active(c.partner,interests)),profile:interests} : undefined,
      sentAt,address,this.groupServing.get(group)?.event.attention) : {context:[],reason:'明确点名'}
    if(!result || named==='other' || !safeGroupContext(result,safe))return
    const valid=()=>{
      if(this.controller.signal.aborted || this.groupEpoch!==epoch)return false
      const current=this.roster.channelProfile(c.partner)
      return current.version===version && current.policyEpoch===policyEpoch && current.identity.enabled!==false
    }
    const trigger:NonNullable<Incoming['attention']>['trigger']=recipient==='mention'?'mention':recipient==='self'?'reply':addressed?'name':'ambient'
    // The BGE result annotates this exact snapshot after the socket callback.
    return Object.assign(result,{addressed,trigger,valid})
  }

  groupMember(sender:string,group:string) {
    const c=this.config
    if (!this.groupSocket(sender,group)) return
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
    delete this.state.directResult
    this.sharedAt=Date.now()
    this.history.length=0
  }

  private connected() {
    const c=this.config
    if(c.channel==='qq')this.options.model?.enable(this,c.groupReplies!==false && !!c.attentionGroups?.length)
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
      this.options.groups?.disconnect(old)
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
    if (this.controller.signal.aborted) return
    this.controller.abort()
    this.options.model?.enable(this,false)
    this.disconnect()
    this.history.length=0
  }

  // A stop can race the polling loop's finally block. Detach before
  // closing so a late callback cannot clear a replacement's group history.
  private disconnect() {
    const link=this.transport
    if (!link) return
    this.transport=undefined
    this.options.groups?.disconnect(this.config)
    link.close()
  }

  async run(token:string) {
    const {signal}=this.controller
    const {state,config}=this
    const capabilities=channelDefinitions[config.channel]
    const since=Date.now()
    let failures=0
    while (!signal.aborted) {
      const socket=new AbortController()
      const connectedSignal=AbortSignal.any([signal,socket.signal])
      try {
        this.stamps.clear()
        const link=this.transport=this.services.createTransport(this.config,token,{
          since,followups:this.followups,listen:this.listener,attend:this.attend,
          rejectGroup:group=>this.attention.interrupt(group),archived:this.recovery && this.archivedGroup,
        })
        const actual=await link.validate(AbortSignal.any([signal,AbortSignal.timeout(24000)]),true)
        signal.throwIfAborted()
        if (actual!==config.accountId) throw Error()
        const inbox=new ChannelInbox(config,connectedSignal,state,group=>({
          config:this.config,allowedAt:this.allowedAt,groupEpoch:this.groupEpoch,groupServing:group?this.groupServing.get(group)?.task:undefined,
        }))
        if (!capabilities.bindOnFirstMessage) this.connected()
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
          if (page.messages.length) {
            const dispatch:Dispatch={nativeEpoch:this.nativeEpoch}
            if (this.options.journal && this.roster.automaticMemory(config.partner)) dispatch.journal=this.options.journal
            await inbox.receive(page.messages,event=>this.respond(link,event,connectedSignal,dispatch))
          }
          this.cursor=page.cursor
          // Servers may return an empty long poll immediately. Never spin.
          const wait=capabilities.pollIntervalMs-(Date.now()-started)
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
        this.disconnect()
      }
      if (failures>=capabilities.reconnectLimit) {
        state.status='error'
        state.message='连接未恢复，请停用后核对登录信息再启用'
        return
      }
      await delay(Math.min(60000,2000*2**(failures-1)),undefined,{signal}).catch(()=>{})
    }
  }

  private async respond(link:Transport,event:Incoming,signal:AbortSignal,dispatch:Dispatch) {
    const group=event.groupId
    const task=this.handle(link,event,signal,dispatch)
    if(group)this.groupServing.set(group,{event,task})
    else this.directServing=task
    try { await task } finally {
      if(group){
        if(this.groupServing.get(group)?.task===task)this.groupServing.delete(group)
      } else if (this.directServing===task) {
        this.directServing=undefined
        this.pendingPrivate=undefined
      }
    }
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

  private groupSocket(owner:string,group:string) {
    const c=this.config
    if (c.channel==='qq' && c.enabled && c.groupReplies!==false && c.senderId===owner && c.groups.includes(group) &&
        !this.controller.signal.aborted && this.state.status==='running') return this.transport
  }
  private participates(owner:string,group:string) {
    return this.config.relayGroups?.includes(group)?this.groupSocket(owner,group):undefined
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
    return result.filter(p=>!used.includes(p.runtime.config.accountId) && !p.runtime.groupServing.has(group) &&
      !duplicates.has(p.name.toLowerCase())).slice(0,24)
  }

  private async respondInMain(accepted:Accepted,signal:AbortSignal,status:(message:string)=>void,qqStyle:string|undefined) {
    const {config:c,profile,event,link,digest}=accepted
    const {roster,directEpoch}=this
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
      if(!this.options.native || !event.receivedAt || event.senderId===c.accountId)throw Error()
      const batch=await receiveMedia(event,active,guard)
      const favorite=batch.inbound?.some(f=>f.kind==='image') && this.offerCollection(accepted,active)
      if(favorite)batch.collection=favorite.collection
      const turn=await this.options.native({...batch,partner:c.partner,channel:c.channel,digest,text:event.text,signal:active,
        guard,status,voice:this.outbox.voice(accepted,this.options.tts),...(qqStyle && {qqStyle})})
      if (turn.completion) turn.guard()
      const target=turn.completion && link.reserveCompletion?.(event)
      sending=true
      const route={link,event,signal:active,guard:turn.guard,segmented:profile.identity.segmentedReplies}
      // The OneBot result has its own one-use permit. A lost receipt for
      // the initial text must not discard a finished task or retry the text.
      let acknowledged=false
      try {
        if (!turn.alreadyDelivered) await this.outbox.send(route,turn)
        acknowledged=true
        if(favorite)void favorite.submit()
      } finally {
        if (target && turn.completion && (acknowledged || c.channel==='qq')) {
          const resultStatus=c.channel!=='qq'?status:(message:string)=>{
            if (active.aborted || directEpoch!==this.directEpoch || this.transport!==link) return
            this.state.directResult=new Date().toLocaleTimeString('zh-CN',{hour12:false})+' · '+message
          }
          this.outbox.finishLater({...route,event:target},turn.completion,resultStatus)
        }
      }
      status(turn.completion && !target?'后台结果请在 DSH 主会话中查看':'主会话回复已送达')
    } catch (error) {
      if (!active.aborted)status(error instanceof ChannelDeliveryError?error.message:
        sending?'发送结果未确认，未自动重发':'未转发回复，请查看 DSH 主会话的状态和审批')
    }
  }

  // Only a platform-confirmed reply may prime the next group turn. A
  // background result can update the same follow-up slot, never a newer one.
  private rememberGroup(accepted:Accepted,text:string,mind?:number,envelope=accepted.event) {
    const {event,profile,safe,follow,spontaneous}=accepted
    const group=event.groupId
    if (!group || !profile.memory || event.mentions || !safe(event.text,'fact')) return
    if (this.config.attentionGroups?.includes(group) && safe(text))
      this.attention.delivered(group,event.text,text,event.senderId,event.id,takeQQParts(envelope))
    if (!follow && !spontaneous && !event.ordinary && tracksGroup(this.config,group) &&
        event.text.length<=2000 && (mind!==undefined || text.length<=2000) && safe(text,'fact')) {
      this.followups.confirm(event,{prompt:event.text,reply:text,version:profile.version,
        mind:mind??this.roster.mindVersion(this.config.partner)})
    }
  }

  private async handle(link:Transport,event:Incoming,signal:AbortSignal,{handoff,journal:received,nativeEpoch}:Dispatch) {
    const {config:c,roster,state}=this
    const accepted=admit(roster,c,link,event,{
      relay:!!handoff,nativeEpoch,currentEpoch:this.nativeEpoch,nativeSince:this.nativeSince,
      recovery:this.recovery,groups:this.options.groups,listener:this.listener,
      groupAllowed:group=>this.groupAllowed(group,event),
      paused:()=>{this.history.length=0;state.message='角色设定已暂停，不回复消息'},
    })
    if (!accepted) return
    if(event.groupId && accepted.attention && !handoff)
      accepted.attention=this.attention.atDispatch(event.groupId,accepted.attention)
    const {owner,delivery,audience,member,profile,safe,attention,spontaneous,follow,digest}=accepted
    const segmented=profile.identity.segmentedReplies
    const style=presentation(c,event,!!handoff)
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
      return this.respondInMain(accepted,signal,status,style.qqStyle)
    }
    const mayRemember=profile.memory && (!profile.automatic || !this.options.journal || !!received)
    const privateChat=audience==='direct' && mayRemember
    const journal=!member && !handoff && profile.automatic && received?.available!==false ? received : undefined
    const eventId=event.groupEventId??event.id
    const recent=event.groupId && profile.memory && !follow && !handoff && !attention && !event.wakeOnly ?
      this.options.groups?.read(c.senderId,event.groupId,eventId) : undefined
    // The socket may have queued this event before the owner opted in.
    // A missing timestamp still permits a reply, never sharing.
    const continuity=privateChat && c.shareDirect && (event.receivedAt??0)>=this.sharedAt
      ? roster.privateHistory(c,owner,delivery) : undefined
    const mirror=privateChat && c.channel==='qq' && c.mirrorDirect && this.options.directFeed &&
      (event.receivedAt??0)>=mirrorAt ? this.roster.linkedSession(c.partner) : undefined
    let shared:ReplyInput['notes']|undefined
    const stillShared=()=>{
      if(!shared?.length)return true
      const allowed=roster.accountNotes(c.partner,owner,delivery)
      return shared.every(note=>allowed.includes(note))
    }
    const guard=()=>{
      signal.throwIfAborted()
      handoff?.guard()
      const latest=roster.channelProfile(c.partner)
      // Other groups and private conversations can advance mood while a
      // reply runs. Only disclosure grants used by this turn can revoke it.
      if ((attention && !handoff && !attention.valid()) || this.transport!==link || latest.version!==profile.version ||
          latest.policyEpoch!==profile.policyEpoch || latest.identity.enabled===false ||
          (latest.mind!==profile.mind && (audience==='direct' || !stillShared())) ||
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
      if(origin && this.options.nativeGroup){
        // A rejected group event must not fall back to a hidden default-model call.
        if(!publicGroupPrompt(event.text,!member && !handoff,safe) || !safe(profile.entry.name,'fact')){
          state.message='群消息不适合写入会话，已跳过'
          return
        }
      }
      const used=[...handoff?.used??[],c.accountId]
      const peers=event.groupId && !event.ordinary && !member && !spontaneous && !event.mentions && !event.named && !follow && safe(event.text,'fact') && safe(profile.entry.name) ?
        this.peers(event.groupId,used) : []
      const names=peers.map(peer=>peer.name)
      const input=await replyContext(roster,accepted,{
        ...style,previous:handoff?.previous,names,recent:recent?.turns,signal,guard,
        history:privateChat?(c.shareDirect?continuity?.history??[]:this.history.slice()):[],
        journal:privateChat?journal:undefined,
      })
      if(audience==='group')shared=input.notes
      guard()
      let reply:string
      let nativeTurn:Awaited<ReturnType<NativeGroup>>|undefined
      let background=false
      const native=origin && this.options.nativeGroup
      const media=event.media ?? attention?.reference
      const batch=handoff || !media?{}:await receiveMedia({media},signal,guard)
      const favorite=batch.inbound?.some(f=>f.kind==='image') && this.offerCollection(accepted,signal)
      if(favorite)batch.collection=favorite.collection
      const optional=mayListen(input)
      if (batch.inbound && !native) {
        const {projection}=await stageMedia(this.ctx,batch,signal,guard)
        Object.assign(input,projection)
      }
      if (native && origin) {
        // Admission precedes generation, even for a guest who may stay silent.
        const group=origin.groupId
        nativeTurn=await native({...batch,input,digest,signal,status,origin,
          ...(!member && !handoff && {voice:this.outbox.voice(accepted,this.options.tts)}),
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
        reply=deliveryText(this.options.workspace??'',nativeTurn.reply,nativeTurn.files??[],false)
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
      if(optional && !reply) {
        if(favorite)void favorite.submit()
        state.message='已判断本轮适合旁听'
        return
      }
      const completion=!member && !handoff ? nativeTurn?.completion : undefined
      const target=completion && link.reserveCompletion?.(event)
      const relay=names.length && !nativeTurn?.alreadyDelivered && !nativeTurn?.completion && !nativeTurn?.files?.length ? parseRelay(reply,names) : undefined
      const recipient=relay && peers.find(peer=>peer.name===relay.name)
      const checkRecipient=()=>{
        if (!recipient) return false
        const {runtime}=recipient
        const current=roster.channelProfile(runtime.config.partner)
        return !runtime.groupServing.has(event.groupId!) && runtime.participates(c.senderId,event.groupId!)===recipient.link &&
          current.version===recipient.version && current.mind===recipient.mind
      }
      const next=recipient && checkRecipient() ? recipient : undefined
      const text=relay?.text??reply
      const selection=input.stickers?.selected
      const sticker=selection && selection.text===text && !relay && !nativeTurn?.completion && !nativeTurn?.files?.length ?
        selection.image : undefined
      sending=true
      const mediaStatus=nativeTurn?.alreadyDelivered?undefined:await this.outbox.send({link,event,signal,segmented,guard:()=>{
        guard()
        nativeTurn?.guard()
        if (recent?.turns.length && !recent.valid()) throw Error()
        if (next && (!checkRecipient() || !roster.channels.active(next.runtime.config))) throw Error()
        if (!roster.channels.active(this.config)) throw Error()
      }},{reply:text},{next:next?.link,sticker})
      signal.throwIfAborted()
      delivered=true
      if(favorite)void favorite.submit()
      if (completion && target && nativeTurn) {
        background=true
        this.outbox.finishLater({link,event:target,signal,guard:nativeTurn.guard,segmented},completion,status,
          {safe:groupReplyCheck(profile.identity),delivered:answer=>this.rememberGroup(accepted,answer,undefined,target)})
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
      if(mirror && this.options.directFeed && memorable) {
        const valid=()=>{
          if(signal.aborted || this.directEpoch!==directEpoch || this.mirrorAt!==mirrorAt ||
            !this.config.mirrorDirect || !roster.channels.active(this.config))return false
          const current=roster.channelProfile(c.partner)
          return current.version===profile.version && current.memory && current.identity.enabled!==false &&
            roster.linkedSession(c.partner)===mirror
        }
        const write=this.options.directFeed
        void Promise.resolve().then(()=>write({session:mirror,partner:c.partner,accountId:c.accountId,senderId:c.senderId,
          name:profile.entry.name,eventId,prompt:event.text,reply,at:event.receivedAt!,repliedAt:Date.now(),valid}))
          .then(saved=>{if(saved===false && !signal.aborted)status('QQ 已送达，未写入主会话，请检查会话关联')})
          .catch(()=>{if(!signal.aborted)status('QQ 已送达，主会话写入失败')})
      }
      if (origin && !next && !handoff) this.rememberGroup(accepted,text,mind)
      if (origin && this.options.groups) {
        // Dispatch only after the platform's acknowledgement. A host-side
        // recording error must not cause a resend or suppress an approved @.
        void this.options.groups.delivered({...origin,reply:next?text+' @'+next.name:text},c.senderId)
          .catch(()=>this.ctx.logger?.warn('QQ 已送达，群会话记录暂时不可用。'))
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
      } else state.message=error instanceof ChannelDeliveryError?error.message:
        sending?'发送结果未确认，未自动重发':'本次未回复，请检查模型、权限或最新设定'
    } finally { finishInteraction?.() }
  }
}
