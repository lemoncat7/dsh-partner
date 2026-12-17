import { createHash } from 'node:crypto'
import type { Connection } from './channel-store.js'
import { channelDefinitions, supportsNotifications, type NotificationPlatform } from './channel-adapters/definition.js'

export type NotificationTarget={channel:NotificationPlatform;binding:string}
export type NotificationOption=NotificationTarget & {
  ready:boolean;reason?:string;lastInboundAt?:number;recent?:true;label?:string
}
export type NotifyResult='sent'|'missed'|'unknown'

// Select only a configured, one-to-one owner conversation. A panel option
// cannot supply a recipient or move a fixed selection to a new binding.
export function notificationTarget(c:Connection):NotificationTarget|undefined {
  if(!supportsNotifications(c.channel) || c.targetId || !c.senderId ||
    !c.accountId || c.accountId===c.senderId || !c.key)return
  const binding=createHash('sha256').update(JSON.stringify([
    c.partner,c.key,c.channel,c.baseUrl,c.accountId,c.senderId,c.targetId,
  ])).digest('hex')
  return {channel:c.channel,binding}
}

export function notificationOptions(rows:{config:Connection;lastInboundAt?:number}[],
  unavailable:(c:Connection)=>string|undefined) {
  const options:NotificationOption[]=[]
  for(const {config:c,lastInboundAt} of rows) {
    const target=notificationTarget(c)
    if(!target)continue
    const label=channelDefinitions[target.channel].noticeLabel
    const reason=!c.enabled?label+'已停用':!c.allowDirect?'请先开启'+label:unavailable(c)
    options.push({...target,label,ready:!reason,...(reason&&{reason}),...(lastInboundAt && {lastInboundAt})})
  }
  // A stopped or unavailable latest contact must not silently fall back to
  // an older recipient. Equally timed contacts have no unique winner.
  const latest=Math.max(0,...options.map(o=>o.lastInboundAt??0))
  const recent=options.filter(o=>o.lastInboundAt===latest)
  if(latest && recent.length===1)recent[0]!.recent=true
  return options
}
