import type { ChannelConfig, FollowContext, Incoming } from './channel-types.js'
import { tinyScore } from '../attention/features.mjs'
import { addressWeights } from './address-weights.js'
import { canStoreExchange } from './memory.js'
import { validMentionName } from './room-mention.js'

export type QQListener = (group:string,text:string)=>'self'|'other'|undefined
export function tracksGroup(c:ChannelConfig,group:string) {
  return c.followGroups?.includes(group) || c.respondGroups?.includes(group)
}
type PublicNames={name:string;wakeAliases?:readonly string[]}
export type CallEvidence={text:string;score:number}
// Only find the literal recipient here. Longest match wins, then a primary
// name over a nickname, never arbitrary roster order. No phrase list.
export function leadingCall<T>(text:string,members:Iterable<T>,profile:(m:T)=>PublicNames|undefined,exact=false) {
  const prefix=text.slice(0,32).toLowerCase()
  let best=0,chosen:T|null|undefined
  for (const member of members) {
    const candidate=profile(member)
    if (!candidate) continue
    const check=(name:string,primary:boolean)=>{
      if (!prefix.startsWith(name.toLowerCase()) || !validMentionName(name) || (exact && name.length!==text.length)) return
      if (/[a-zA-Z0-9_-]$/.test(name) && /^[a-zA-Z0-9_-]/.test(text.slice(name.length))) return
      const rank=name.length*2+Number(primary)
      if (rank>best) {best=rank;chosen=member}
      else if (rank===best && chosen!==member) chosen=null
    }
    check(candidate.name,true)
    candidate.wakeAliases?.forEach(name=>check(name,false))
  }
  if (chosen===undefined) return undefined
  if (chosen===null) return null
  const tail=text.slice(Math.floor(best/2)).replace(/^[\s，,：:！!？?。~～…]+/u,'')
  const evidence=tail ? {text:tail,score:tinyScore(addressWeights,tail.slice(0,360))} : undefined
  return {member:chosen,evidence}
}

// Rooms, previews and legacy name-only groups don't need to start an ONNX
// process. Reuse the same character model when only a local answer is needed.
export function resolveCall<T>(text:string,members:Iterable<T>,profile:(m:T)=>PublicNames|undefined,exact=false) {
  const hit=leadingCall(text,members,profile,exact)
  if (!hit) return hit
  if (!hit.evidence || hit.evidence.score>=.8) return hit.member
}
function continuation(text:string) {
  return text.length<=120 && /^(?:你刚(?:才|刚)(?:说|讲|提到)|你接着(?:说|讲)|你继续(?:说|讲)|我还想听你|接着刚才|照你刚才说的)/u.test(text)
}

const windowMs=90_000
type Slot={
  link: object
  token: symbol
  received: number
  sent?: number
  context?: FollowContext
  timer: NodeJS.Timeout
}

export function shortQuestion(text:string) {
  return text.length<=80 && !/[@＠\r\n]/u.test(text) && canStoreExchange(text) &&
    /(?:[?？]|[呢吗嘛么][。！!]?|^(?:然后|接着|继续|比如|为什么|怎么|还有|再说说|具体点|详细点)[。！!]?)$/u.test(text)
}

// One intent per owner and room across *all* locally connected QQ accounts.
// A newer real mention supersedes a slow earlier response. Nothing is stored
// in the roster, and a new socket cannot inherit the previous link's intent.
export class QQFollowups {
  private readonly pending=new Map<string,Slot>()
  private readonly tokens=new WeakMap<Incoming,symbol>()
  private readonly recentCalls=new Map<string,number>()

  // Called only for plain owner messages without any real QQ mention.
  // Ignore chatter before polling for group membership or claiming receipts.
  match(config:ChannelConfig,group:string,text:string,prior:FollowContext|undefined,listen?:QQListener) {
    if (text.length>240 || /[@＠\r\n]/u.test(text) || !canStoreExchange(text)) return
    const name=listen?.(group,text)
    const respond=config.respondGroups?.includes(group)
    if (name) {
      if (name!=='self' || !respond) return
      const key=config.senderId+'/'+group
      const now=Date.now()
      if ((this.recentCalls.get(key)??-Infinity)>now-30_000) return
      this.recentCalls.delete(key)
      this.recentCalls.set(key,now)
      if (this.recentCalls.size>512) this.recentCalls.delete(this.recentCalls.keys().next().value!)
      return {named:true as const}
    }
    if (prior && ((config.followGroups?.includes(group) && shortQuestion(text)) ||
        (respond && continuation(text)))) return {follow:prior}
  }

  private clear(key:string) {
    const slot=this.pending.get(key)
    if (slot) clearTimeout(slot.timer)
    this.pending.delete(key)
  }
  private expire(key:string) {
    return setTimeout(()=>this.clear(key),windowMs).unref()
  }
  close(link:object) {
    for (const [key,slot] of this.pending) if (slot.link===link) this.clear(key)
  }
  begin(config:ChannelConfig,link:object,event:Incoming,received:number) {
    const group=event.groupId
    if (!group || event.follow || event.mentions || !tracksGroup(config,group)) return
    const key=config.senderId+'/'+group
    if ((this.pending.get(key)?.received??0)>received) return
    this.clear(key)
    const token=Symbol()
    this.tokens.set(event,token)
    this.pending.set(key,{link,token,received,timer:this.expire(key)})
  }
  confirm(event:Incoming,context:FollowContext) {
    const key=event.senderId+'/'+event.groupId
    const slot=this.pending.get(key)
    if (!slot || slot.token!==this.tokens.get(event)) return
    clearTimeout(slot.timer)
    slot.sent=Date.now()
    slot.context=Object.freeze(context)
    slot.timer=this.expire(key)
  }
  // The next real room event consumes the window, even if its sender,
  // mentions, format or text make it ineligible. Never scan group history.
  take(config:ChannelConfig,link:object,group:string,received:number,time:number) {
    const key=config.senderId+'/'+group
    const slot=this.pending.get(key)
    if (!slot || slot.link!==link) return
    this.clear(key)
    if (slot.sent && received>=slot.sent && received-slot.sent<=windowMs &&
        time>=Math.floor(slot.sent/1000) && Date.now()-slot.sent<=windowMs)
      return slot.context
  }
}
