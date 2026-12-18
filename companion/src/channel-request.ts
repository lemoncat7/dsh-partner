import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { isPlatform, type Platform } from './channel-adapters/definition.js'

// A request id correlates events. Only a live route and the transport receipt
// authorize access. In particular a group id cannot identify a private chat.
type Source=SessionEvent<'user/message'>['data']['source']
export function channelMarker(source:object) {
  return 'rpcId' in source && typeof source.rpcId==='string' && source.rpcId.startsWith('companions-')
}

export function channelRequest(id:unknown) {
  if (typeof id!=='string') return
  const match=/^companions-([a-z0-9-]+)-([a-f0-9]{64})$/.exec(id)
  if (!match) return
  const group=match[1]==='qq-group'
  const platform=group?'qq':match[1]
  if (isPlatform(platform)) return {platform,group,digest:match[2]!}
}

export function requestPlatform(id:unknown):Platform|undefined {
  const request=channelRequest(id)
  return request && !request.group?request.platform:undefined
}
export function channelLabel(source:Source) {
  if (source.kind==='user' && 'rpcId' in source) return requestPlatform(source.rpcId)
}

// Local and private histories are disjoint. Unknown companion markers never
// fall back to local when reading a task's origin or a quoted follow-up.
export function ownerChannel(source:Source) {
  if (source.kind!=='user' || ('principal' in source && source.principal?.kind!=='owner')) return
  return channelMarker(source)?channelLabel(source):'local'
}
