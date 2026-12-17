import { extname } from 'node:path'
import type { Attend, ChannelAttachment, ChannelConfig, Incoming, Transport } from '../channel-types.js'
import type { QQFollowups, QQListener } from '../channel-follow.js'
import type { QQStickers } from '../qq-stickers.js'

export type CheckAccount = (id: unknown) => string
export type ArchivedGroup = (group:string,text:string,sender:string)=>string|undefined
export interface ProtocolInput {
  config: ChannelConfig
  token: string
  since: number
  check: CheckAccount
  followups: QQFollowups | undefined
  listen: QQListener | undefined
  attend: Attend | undefined
  archived: ArchivedGroup | undefined
}
export type ProtocolFactory = (input:ProtocolInput)=>Protocol

// Capture the current connection or private context for one outbound notice.
// The transport always supplies the bound owner and validates the route.
interface NoticeLease {
  valid():boolean
  context?:string
  unconfirmed?():void
}

// Protocols translate messages and validate the remote account. Only the
// shared transport may grant a reply, reserve a completion or relay to a peer.
export interface Protocol extends Pick<Transport,'poll'|'close'|'groupName'|'listGroups'|'listVoices'|'qqCall'|'qqLease'|'updatePolicy'|'acceptDirect'> {
  validate(signal:AbortSignal,events?:readonly Incoming[],rejected?:Set<Incoming>):Promise<string>
  send(event:Incoming,reply:string,signal:AbortSignal,guard:()=>void,mention?:string,first?:boolean):Promise<void>
  sendAudio?: NonNullable<Transport['sendAudio']>
  current?(event:Incoming):boolean
  admitGuest?(event:Incoming):boolean
  copyArrival?(event:Incoming,completion:Incoming):void
  notice?():NoticeLease|undefined
  stickers?:Pick<QQStickers,'count'|'options'|'send'>
  sendVoice?(event:Incoming,reply:string,signal:AbortSignal,guard:()=>void,recheck:(signal:AbortSignal)=>Promise<string>):Promise<boolean>
  attachments?:{
    prepare(files:readonly ChannelAttachment[],signal:AbortSignal):Promise<readonly ChannelAttachment[]>
    send(event:Incoming,file:ChannelAttachment,signal:AbortSignal,guard:()=>void):Promise<void>
  }
}

export function identifier(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\x00-\x1f\x7f]/u.test(value)
}
export function plain(value: unknown): string {
  return typeof value === 'string' && value.length <= 16_000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
    ? value.trim() : ''
}

// Fallback for ordinary files whose CDN supplies no meaningful Content-Type.
// Image detection stays byte-based in each downloader.
const fileTypes:Record<string,string>={
  '.zip':'application/zip', '.7z':'application/x-7z-compressed', '.rar':'application/vnd.rar',
  '.tar':'application/x-tar', '.gz':'application/gzip', '.tgz':'application/gzip',
  '.pdf':'application/pdf', '.txt':'text/plain', '.md':'text/markdown', '.csv':'text/csv', '.json':'application/json',
  '.mp3':'audio/mpeg', '.wav':'audio/wav', '.ogg':'audio/ogg', '.opus':'audio/ogg', '.flac':'audio/flac',
  '.m4a':'audio/mp4', '.mp4':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm',
}
export function fileMediaType(name:string) {
  return fileTypes[extname(name).toLowerCase()] ?? 'application/octet-stream'
}
