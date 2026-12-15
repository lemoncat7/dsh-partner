import type { Entry } from './shared-state.js'
import type { identityFields } from './identity.js'
import type { ChannelDelivery, Audience } from './account-memory.js'

export type Platform = ChannelDelivery['channel']
export interface ChannelConfig {
  channel: Platform
  baseUrl: string
  senderId: string
  targetId: string
  allowDirect: boolean
  groups: string[]
  relayGroups?: string[]
  followGroups?: string[]
  respondGroups?: string[]
  attentionGroups?: string[]
  communityGroups?: string[]
  mentionSender?: boolean
  groupReplies?: boolean
  mirrorDirect?: boolean
  shareDirect?: boolean
  nativeDirect?: boolean
  // Empty during the initial read-only identity check, pinned thereafter.
  accountId: string
}
export interface Incoming {
  id: string
  senderId: string
  text: string
  receivedAt?: number
  groupId?: string
  groupEventId?: string
  mentions?: readonly string[]
  named?: true
  attention?: Attention & {valid:()=>boolean}
  follow?: FollowContext
  context?: string
}
// Only the host-side recorder receives the routing IDs. A model may see
// QQExcerpt, never the full envelope or the raw OneBot frame.
export interface PrivateExchange {
  partner:string
  name:string
  accountId:string
  senderId:string
  eventId:string
  prompt:string
  reply:string
  session:string
  at?:number
  repliedAt?:number
  valid:()=>boolean
}
export type PrivateFeed=(event:PrivateExchange)=>void|boolean|Promise<void|boolean>
export type NativeDirect=(input:{
  partner:string;channel:Platform;digest:string;text:string;signal:AbortSignal
  guard:()=>void;status:(message:string)=>void
})=>Promise<{reply:string;guard:()=>void}>
export interface Attention {context:string[];reason:string;mood?:string;addressed:boolean}
export type Recipient='mention'|'self'|'other'|'unknown'
export type Attend=(group:string,text:string,sender:string,recipient?:Recipient)=>Incoming['attention']
export interface QQOrigin {
  member?:true
  groupId: string
  groupName?: string
  senderId: string
  eventId: string
  prompt: string
  partner: string
  name: string
  accountId: string
}
export interface QQExchange extends QQOrigin {reply:string}
export type NativeGroup=(input:{
  origin:QQOrigin;digest:string;input:ReplyInput;signal:AbortSignal;prepared?:string
  guard:()=>void;status:(message:string)=>void
})=>Promise<{reply:string;guard:()=>void}>
export type QQExcerpt = Pick<QQExchange,'prompt'|'name'|'reply'>
export type QQFeed = (exchange:QQExchange) => void
export interface FollowContext {
  prompt:string
  reply:string
  version:number
  mind:number
}
export interface Transport {
  validate(signal: AbortSignal, runtime?:boolean): Promise<string> // actual bot account ID
  updatePolicy?(config:ChannelConfig):void
  poll(cursor: string | undefined, signal: AbortSignal): Promise<{ cursor: string; messages: Incoming[]; directRejected?:boolean }>
  send(event: Incoming, reply: string, signal: AbortSignal, guard: () => void, next?: Transport, segmented?:boolean): Promise<void>
  groupName?(group: string): string | undefined
  close(): void
}
export interface ReplyInput {
  entry: Entry
  identity: ReturnType<typeof identityFields>
  audience: Audience
  notes: { kind: string; text: string }[]
  tone?: string
  peers?: string[]
  previous?: { name: string; text: string }
  follow?: Pick<FollowContext,'prompt'|'reply'>
  recentGroup?: QQExcerpt[]
  attention?: Attention
  history: { prompt: string; reply: string }[]
  journal?: {
    summaries: {date:string;text:string}[]
    recent?: {prompt:string;reply:string}[]
  }
  prompt: string
}
