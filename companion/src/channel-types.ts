import type { Entry } from './shared-state.js'
import type { identityFields } from './identity.js'
import type { ChannelDelivery, Audience } from './account-memory.js'

export type Platform = ChannelDelivery['channel']
export type ChannelAttachment = import('../../src/channel-message.js').PartnerOutboundAttachment
export type ChannelAnswer = {reply:string;files?:readonly string[];resendHashes?:readonly string[]}
export interface ChannelConfig {
  channel: Platform
  baseUrl: string
  senderId: string
  targetId: string
  allowDirect: boolean
  groups: string[]
  allGroups?: string[]
  facesEnabled?: boolean
  groupStickersEnabled?: boolean
  replyVoiceEnabled?: boolean
  replyVoiceGroupId?: string
  voiceCharacter?: string
  autonomousActions?: boolean
  enabledActions?: string[]
  qzoneVisibility?: 1|4|64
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
  sentAt?: number
  groupId?: string
  groupEventId?: string
  mentions?: readonly string[]
  named?: true
  ordinary?: true
  // Captured at arrival. A later archive must not wake from an old queue.
  archivedGroup?: string
  wakeOnly?: true
  attention?: Attention & {valid:()=>boolean;decision?:Promise<AttentionDecision>}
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
  partner:string;channel:Platform;digest:string;text:string;signal:AbortSignal;qqStyle?:string
  guard:()=>void;status:(message:string)=>void
})=>Promise<ChannelAnswer & {guard:()=>void;completion?:Promise<ChannelAnswer>}>
export type AttentionDecision='skip'|'gray'|'reply'|'fallback'|'name'|'check-name'|'continuation'
type Cue='mention'|'reply'|'name'|'ambient'|'check-name'|'continuation'
export interface Attention {
  context:string[];reason:string;mood?:string;addressed:boolean;trigger?:Cue
  brainState?:import('./anima-runtime.js').PublicState
  timeline?:{at:number;kind:'member'|'self';target?:Recipient;continuation?:true;skipped?:number}[]
}
export type Recipient='mention'|'self'|'other'|'unknown'|'name'
export type Attend=(group:string,text:string,sender:string,recipient?:Recipient,sentAt?:number)=>Incoming['attention']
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
export interface QQGroupRecovery {
  archivedGroup(group:string):string|undefined
  reopenGroup(origin:QQOrigin,archived:string,guard:()=>void):Promise<boolean>
}
export interface QQExchange extends QQOrigin {reply:string}
export type NativeGroup=(input:{
  origin:QQOrigin;digest:string;input:ReplyInput;signal:AbortSignal;prepared?:string
  guard:()=>void;status:(message:string)=>void
})=>Promise<ChannelAnswer & {guard:()=>void;completion?:Promise<ChannelAnswer>}>
export type QQExcerpt = Pick<QQExchange,'prompt'|'name'|'reply'>
export type QQFeed = (exchange:QQExchange) => void
export interface FollowContext {
  prompt:string
  reply:string
  version:number
  mind:number
}
export type QQDirectory = {groups:{id:string;name:string}[];truncated:boolean}
export type QQSticker={id:string;tags:string[]}
export interface Transport {
  stickerCount?(signal:AbortSignal,allowed:(tag:string)=>boolean):Promise<number>
  stickerOptions?(event:Incoming,signal:AbortSignal):Promise<readonly QQSticker[]>
  validate(signal: AbortSignal, runtime?:boolean): Promise<string> // actual bot account ID
  updatePolicy?(config:ChannelConfig):void
  poll(cursor: string | undefined, signal: AbortSignal): Promise<{ cursor: string; messages: Incoming[]; directRejected?:boolean }>
  reserveCompletion?(event:Incoming):Incoming
  send(event: Incoming, reply: string, signal: AbortSignal, guard: () => void, next?: Transport, segmented?:boolean, attachments?:readonly ChannelAttachment[],sticker?:QQSticker): Promise<void>
  groupName?(group: string): string | undefined
  listGroups?(signal:AbortSignal):Promise<QQDirectory>
  listVoices?(groupId:string,signal:AbortSignal):Promise<{voices:{id:string;name:string}[];truncated:boolean}>
  qqLease?():()=>boolean
  qqCall?(action:string,params:Record<string,unknown>,signal:AbortSignal,guard:()=>void):Promise<unknown>
  close(): void
}
export interface ReplyInput {
  entry: Entry
  identity: ReturnType<typeof identityFields>
  zone?: string
  audience: Audience
  notes: { kind: string; text: string }[]
  tone?: string
  qqStyle?:string
  stickers?:import('./qq-expression.js').StickerMenu
  peers?: string[]
  previous?: { name: string; text: string }
  follow?: Pick<FollowContext,'prompt'|'reply'>
  recentGroup?: QQExcerpt[]
  attention?: Attention
  group?: {trigger:Cue|'follow'|'ordinary'|'relay';at?:number}
  brainGuidance?:string
  history: { prompt: string; reply: string }[]
  journal?: {
    summaries: {date:string;text:string}[]
    recent?: {prompt:string;reply:string;at?:number}[]
  }
  prompt: string
}
