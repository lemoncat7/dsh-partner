import { current, byPriority, groupCheck, sharedNoteAllowed, styleValue, type GroupIdentity, type Note, type Policy } from './memory.js'
import { isPlatform, type Platform } from './channel-adapters/definition.js'

// A DSH roster has one owner. A trusted channel binding aliases its verified
// sender to that owner for ONE companion, independent of conversation id.
// Neither binding nor delivery metadata may come from the panel or model.
type Account = {
  channel: Platform
  connectionId: string
  senderId: string
}
export type OwnerBinding = Account & {
  database: string
  partner: string
  enabled: boolean
  allowDirect: boolean
  groups: readonly string[]
}
export type ChannelDelivery = Account & {
  admitted: boolean
  authorVerified: boolean
  kind: 'direct' | 'group'
  groupId?: string
}
export type Audience = 'direct' | 'group'

function identifier(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' && value.trim() === value
}
export function ownerAudience(database: string, partner: string, binding: OwnerBinding | undefined, event: ChannelDelivery): Audience | undefined {
  if (!binding || binding.enabled !== true || binding.database !== database || binding.partner !== partner ||
      !identifier(database) || !identifier(partner) || event.admitted !== true || event.authorVerified !== true ||
      !isPlatform(event.channel) || event.channel !== binding.channel ||
      !identifier(event.connectionId) || event.connectionId !== binding.connectionId ||
      !identifier(event.senderId) || event.senderId !== binding.senderId) return
  if (event.kind === 'direct' && event.groupId === undefined && binding.allowDirect === true) return 'direct'
  if (event.kind === 'group' && identifier(event.groupId) && Array.isArray(binding.groups) &&
      binding.groups.includes(event.groupId)) return 'group'
}

// Return a projection, not the original Note object. A group must never see
// a quote, prior correction, raw DSH turn id, care item or private prompt.
const projections = new WeakMap<Note, {kind:string; text:string}>()
function project(note: Note) {
  let value = projections.get(note)
  if (!value) {
    const style=note.style ? styleValue(note) : note.text
    value = Object.freeze({kind:note.style?'style':note.kind,text:typeof style==='string'?style:JSON.stringify(style)})
    projections.set(note,value)
  }
  return value
}
export function channelMemories(notes: Note[], policy: Policy, audience: Audience | undefined, now: number, identity?:GroupIdentity) {
  if (policy === 'paused' || (audience !== 'direct' && audience !== 'group')) return []
  const allowed = audience==='group' ? groupCheck(identity) : undefined
  return notes.filter(n=>n.status === 'active' && current(n,now) &&
    (!allowed || (n.groupAllowed === true && sharedNoteAllowed(n,allowed))))
    .sort(byPriority).map(project)
}
