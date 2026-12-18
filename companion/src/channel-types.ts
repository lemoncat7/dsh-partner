import type { Entry } from './shared-state.js'
import type { identityFields } from './identity.js'
import type { Audience } from './account-memory.js'
import type { Platform } from './channel-adapters/definition.js'
import type { VoiceTurn } from './voice/turn.js'
import type { PartnerInboundAttachment } from '../../src/channel-message.js'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

export type { Platform }
export type ChannelAttachment = import('../../src/channel-message.js').PartnerOutboundAttachment
export type ChannelAnswer = {reply:string;files?:readonly string[];resendHashes?:readonly string[]}
export type AudioPayload={data:Buffer;file:ChannelAttachment;continuing:boolean}
export type AudioReceipt=string|{confirmed:true;messageId?:string}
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
  collectStickers?: boolean
  // Server-side exclusions for this binding, using qqCustomCatalog hashes.
  excludedStickerIds?: string[]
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
export interface IncomingMedia {
  receive:(signal:AbortSignal, guard:()=>void)=>Promise<PartnerInboundAttachment[]>
}
export type InboundBlock=Extract<ContentBlock,{type:'image'|'file'}>
export type InboundBatch={inbound?:PartnerInboundAttachment[];collection?:import('./qq-collect.js').StickerChoice}
export interface Incoming {
  id: string
  senderId: string
  text: string
  media?: IncomingMedia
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
  attention?: Attention & {reference?:IncomingMedia;valid:()=>boolean;decision?:Promise<AttentionDecision>}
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
type NativeResult=ChannelAnswer & {guard:()=>void;completion?:Promise<ChannelAnswer>;alreadyDelivered?:true}
export type NativeDirect=(input:InboundBatch & {
  partner:string;channel:Platform;digest:string;text:string;signal:AbortSignal;qqStyle?:string
  voice?:VoiceTurn|undefined
  guard:()=>void;status:(message:string)=>void
})=>Promise<NativeResult>
export type AttentionDecision='skip'|'gray'|'reply'|'fallback'|'name'|'check-name'|'continuation'|'supplement'
type Cue='mention'|'reply'|'name'|'ambient'|'check-name'|'continuation'|'supplement'
export interface Attention {
  context:string[];reason:string;mood?:string;addressed:boolean;trigger?:Cue
  peer?:string
  relation?:string
  brainState?:import('./anima-runtime.js').PublicState
  // actor is the author of a member line or the recipient of our reply.
  // replyTo is an index in context (0 is reserved for the speaker heading).
  timeline?:{at:number;kind:'member'|'self';actor?:string;target?:Recipient;continuation?:true;
    replyTo?:number;quoted?:true;attachmentSource?:true;skipped?:number;afterArrival?:true}[]
}
export type Recipient='mention'|'self'|'other'|'unknown'|'name'
// Only the in-memory listener receives protocol identifiers.
export type QQAddress={target?:string;quoted?:boolean;quotedSelf?:true;messageId?:string;quotedId?:string
  media?:{hint:string;only:boolean;reference:IncomingMedia}
}
export type Attend=(group:string,text:string,sender:string,recipient?:Recipient,sentAt?:number,address?:QQAddress)=>Incoming['attention']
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
export type NativeGroup=(input:InboundBatch & {
  origin:QQOrigin;digest:string;input:ReplyInput;signal:AbortSignal
  voice?:VoiceTurn|undefined
  guard:()=>void;status:(message:string)=>void
})=>Promise<NativeResult>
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
  acceptDirect?(event:Incoming):void
  notificationReady?():boolean
  notify?(text:string,signal:AbortSignal,beforeSend:()=>void):Promise<void>
  stickerCount?(signal:AbortSignal,allowed:(tag:string)=>boolean):Promise<number>
  stickerOptions?(event:Incoming,signal:AbortSignal):Promise<readonly QQSticker[]>
  validate(signal: AbortSignal, runtime?:boolean): Promise<string> // actual bot account ID
  updatePolicy?(config:ChannelConfig):void
  poll(cursor: string | undefined, signal: AbortSignal): Promise<{ cursor: string; messages: Incoming[]; directRejected?:boolean }>
  reserveCompletion?(event:Incoming):Incoming
  sendAudio?(event:Incoming,audio:AudioPayload,signal:AbortSignal,guard:()=>void):Promise<AudioReceipt>
  send(event: Incoming, reply: string, signal: AbortSignal, guard: () => void, next?: Transport, segmented?:boolean, attachments?:readonly ChannelAttachment[],sticker?:QQSticker): Promise<void>
  groupName?(group: string): string | undefined
  listGroups?(signal:AbortSignal):Promise<QQDirectory>
  listVoices?(groupId:string,signal:AbortSignal):Promise<{voices:{id:string;name:string}[];truncated:boolean}>
  qqLease?():()=>boolean
  qqCall?(action:string,params:Record<string,unknown>,signal:AbortSignal,guard:()=>void):Promise<unknown>
  close(): void
}
export interface ReplyInput {
  collection?:import('./qq-collect.js').StickerChoice
  attachments?:InboundBlock[]
  mediaFailed?:boolean
  trial?:true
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
  group?: {trigger:Cue|'follow'|'ordinary'|'relay';at?:number;fromOwner?:boolean}
  brainGuidance?:string
  history: { prompt: string; reply: string }[]
  journal?: {
    summaries: {date:string;text:string}[]
    recent?: {prompt:string;reply:string;at?:number}[]
  }
  prompt: string
}
