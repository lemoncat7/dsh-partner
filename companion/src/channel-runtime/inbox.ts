import { DirectDispatcher } from '../../../src/channels/direct/dispatcher.js'
import { ReplyQueue } from '../../../src/core/reply-queue.js'
import { ownerAudience, type ChannelDelivery, type OwnerBinding } from '../account-memory.js'
import { channelDefinitions } from '../channel-adapters/definition.js'
import { tracksGroup, type QQListener } from '../channel-follow.js'
import type { Connection } from '../channel-store.js'
import type { Incoming, QQGroupRecovery, Transport } from '../channel-types.js'
import { groupCheck } from '../memory.js'
import { receiptHash } from '../private-recovery.js'
import type { Roster } from '../roster.js'
import type { QQGroupHistory } from './group-history.js'

type Current={config:Connection;allowedAt:number;groupEpoch:number;groupServing:Promise<void>|undefined}
export interface LiveStatus {
  status:'starting'|'running'|'stopped'|'error'
  message:string
  directMessage?:string
  directResult?:string
  candidate?:string
}

// The queues belong to a socket, not a roster. A new socket cannot inherit
// pending events or bypass the checks on a changed consent epoch.
export class ChannelInbox {
  private readonly lanes
  constructor(private readonly config:Connection,private readonly signal:AbortSignal,
    private readonly state:LiveStatus,private readonly current:(group?:string)=>Current) {
    if(channelDefinitions[config.channel].groups) this.lanes={
      group:new ReplyQueue<void>(),pending:new Set<string>(),
      direct:new DirectDispatcher(signal,()=>{state.directMessage='私聊处理失败，请检查渠道状态'}),
    }
  }
  async receive(messages:Incoming[],respond:(event:Incoming)=>Promise<void>) {
    const {config,signal,state,lanes}=this
    for (const event of messages) {
      signal.throwIfAborted()
      if (!config.senderId && channelDefinitions[config.channel].bindOnFirstMessage) {
        if (!state.candidate && event.senderId && !event.groupId) {
          state.candidate=event.senderId
          state.message='请核对发言账号，确认前不会回复'
        }
        continue
      }
      if (!lanes) {
        await respond(event)
        continue
      }
      const group=event.groupId
      if (!group) {
        if(lanes.direct.has(event.id))continue
        await lanes.direct.waitForCapacity()
        lanes.direct.enqueue([event.id],'queue',async()=>{
          const active=this.current()
          if (!active.config.allowDirect || (event.receivedAt??0)<active.allowedAt) return
          signal.throwIfAborted()
          await respond(event)
        })
        continue
      }
      if(lanes.pending.has(event.id))continue
      if(lanes.pending.size>=100){
        state.message='群聊消息积压，部分消息未接话。私聊仍可用。'
        continue
      }
      // One active reply per room, including transport confirmations. A
      // queued opportunity to join in can yield to a directed message.
      const received=this.current(group).groupEpoch
      const ambient=event.attention?.trigger==='ambient'
      const kind=event.wakeOnly || (ambient && event.media && event.senderId===config.senderId)
        ?'ordered':ambient?'ambient':'direct'
      lanes.pending.add(event.id)
      void lanes.group.enqueue(group,kind,String(received),async()=>{
        signal.throwIfAborted()
        let active=this.current(group)
        while(active.groupServing){
          // Another local companion may be handing off in this room.
          await active.groupServing
          signal.throwIfAborted()
          active=this.current(group)
        }
        if(received!==active.groupEpoch || active.config.groupReplies===false)return
        await respond(event)
      },()=>{}).catch(()=>{
        if(!signal.aborted)state.message='群聊处理失败，请检查渠道状态'
      }).finally(()=>lanes.pending.delete(event.id))
    }
  }
}

type Admission={
  relay:boolean
  nativeEpoch:number|undefined
  currentEpoch:number
  nativeSince:number
  recovery:QQGroupRecovery|undefined
  groups:QQGroupHistory|undefined
  listener:QQListener
  groupAllowed:(group:string)=>boolean
  paused:()=>void
}

// This is the only incoming receipt claim. An envelope from the transport is
// still checked against the *current* owner, group policy and active profile.
export function admit(roster:Roster,c:Connection,link:Transport,event:Incoming,policy:Admission) {
  const {relay,recovery}=policy
  const {groupId:group,attention,follow,senderId}=event
  const capabilities=channelDefinitions[c.channel]
  if (group && (!capabilities.groups || c.groupReplies===false)) return
  const account={channel:c.channel,connectionId:c.accountId}
  const owner:OwnerBinding={...account,database:roster.database,partner:c.partner,enabled:c.enabled,
    allowDirect:c.allowDirect,groups:c.groups,senderId:c.senderId}
  const delivery:ChannelDelivery={...account,admitted:true,authorVerified:true,senderId,
    ...(group===undefined?{kind:'direct'}:{kind:'group',groupId:group})}
  const member=senderId!==c.senderId
  if(member && (c.channel!=='qq' || !group || !c.groups.includes(group) ||
    !c.communityGroups?.includes(group) || !(attention || event.wakeOnly) || relay))return
  if(event.wakeOnly && (c.channel!=='qq' || !group || !event.archivedGroup || relay ||
    (member && !c.attentionGroups?.includes(group)) ||
    recovery?.archivedGroup(group)!==event.archivedGroup))return
  const audience=member?'group':ownerAudience(roster.database,c.partner,owner,delivery)
  if (!audience || !event.id || !event.text.trim()) return
  if(audience==='direct' && (relay || policy.nativeEpoch!==policy.currentEpoch ||
      (policy.nativeSince && (event.receivedAt??0)<policy.nativeSince)))return
  if (audience==='group' && (!group || !policy.groupAllowed(group)))return
  const profile=roster.channelProfile(c.partner)
  const safe=groupCheck(profile.identity)
  const spontaneous=attention && !attention.addressed
  if (event.ordinary && (c.channel!=='qq' || member || relay || !group || !c.allGroups?.includes(group) ||
      attention || event.named || follow || event.mentions || !safe(event.text,'fact'))) return
  if(attention && (c.channel!=='qq' || !group || !c.attentionGroups?.includes(group) ||
      (relay && spontaneous) || event.mentions || event.named || follow || !attention.valid() ||
      (spontaneous && !policy.groups?.reserveAttention(group,senderId,event.groupEventId??event.id))))return
  if (event.named && (!group || !c.respondGroups?.includes(group) ||
      policy.listener(group,event.text)!=='self')) return
  if (follow && (!group || !tracksGroup(c,group) || !profile.memory ||
      profile.version!==follow.version || profile.mind!==follow.mind || !safe(event.text))) return
  if (profile.identity.enabled===false) {
    policy.paused()
    return
  }
  if(event.wakeOnly && (!safe(event.text,'fact') || !safe(profile.entry.name,'fact')))return
  const digest=receiptHash(c.accountId,senderId,group,event.id)
  const directAt=audience==='direct' && capabilities.notify && (c.channel!=='wechat' || event.context) &&
    event.receivedAt && Number.isSafeInteger(event.receivedAt) && event.receivedAt>0
    ?Math.min(event.receivedAt,Date.now()):undefined
  if (!roster.channels.claim(c,digest,directAt)) return
  if(directAt)link.acceptDirect?.(event)
  return {config:c,link,event,profile,safe,owner,delivery,audience,member,digest,attention,spontaneous,follow}
}

export type Accepted=NonNullable<ReturnType<typeof admit>>
