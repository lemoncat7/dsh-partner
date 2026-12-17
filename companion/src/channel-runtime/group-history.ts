import type { Connection } from '../channel-store.js'
import type { QQExchange, QQExcerpt, QQFeed } from '../channel-types.js'
import type { groupCheck } from '../memory.js'

type Member={partner:string;accountId:string;stamp:string;memory:boolean;safe:ReturnType<typeof groupCheck>}
interface Participant {groupMember(sender:string,group:string):Member|undefined}

// Shared by the active QQ connections of one roster. There is no readback
// from DSH: local @ questions and old transcripts cannot flow out to QQ.
type GroupHistory = { stamp:string; items:{eventId:string;at:number;excerpt:QQExcerpt}[] }
export class QQGroupHistory {
  private readonly rooms=new Map<string,GroupHistory>()
  private readonly decided=new Set<string>()
  // A single invitation can reach multiple local bots. Deduplicate that
  // invitation, never a later message by the same speaker or in this group.
  reserveAttention(group:string,sender:string,eventId:string) {
    const key=group+'/'+sender+'/'+eventId
    if(this.decided.has(key))return false
    this.decided.add(key)
    if(this.decided.size>512)this.decided.delete(this.decided.values().next().value!)
    return true
  }
  constructor(private readonly live:ReadonlyMap<string,Participant>,private readonly feed?:QQFeed) {}

  private scope(sender:string,group:string) {
    const members=[]
    for (const runtime of this.live.values()) {
      const member=runtime.groupMember(sender,group)
      if (member) members.push(member)
    }
    const stamp=members.every(m=>m.memory) ? members.map(m=>m.stamp).join('/') : ''
    return {members,stamp}
  }
  disconnect(c:Connection) {
    if (c.channel==='qq') for (const group of c.groups) this.rooms.delete(c.senderId+'/'+group)
  }
  read(sender:string,group:string,exclude?:string) {
    const key=sender+'/'+group
    const room=this.rooms.get(key)
    if (!room) return
    const valid=()=>this.rooms.get(key)===room && this.scope(sender,group).stamp===room.stamp
    const recent=room.items.filter(e=>e.at>Date.now()-30*60_000)
    if (!recent.length || !valid()) { this.rooms.delete(key); return }
    return {turns:recent.filter(e=>e.eventId!==exclude).map(e=>({...e.excerpt})),valid}
  }
  async delivered(event:QQExchange,bound=event.senderId) {
    const {senderId,groupId,prompt,name,reply,eventId}=event
    const {members,stamp}=this.scope(bound,groupId)
    if (!members.some(m=>m.partner===event.partner && m.accountId===event.accountId)) return
    const allowed=(text:string)=>members.every(m=>m.safe(text,'fact'))
    if (!allowed(prompt) || !allowed(name) || !allowed(reply)) return
    if (event.groupName && !allowed(event.groupName)) delete event.groupName
    // A guest's reply can be shown in the group timeline, never in the
    // owner's memory, private conversation or owner-only recent cache.
    if(event.member){await this.feed?.(event);return}
    const key=senderId+'/'+groupId
    // A visible DSH transcript and reusable model context have separate
    // lifetimes. Pausing any member suppresses recall for the entire group.
    if (!stamp) this.rooms.delete(key)
    else {
      const old=this.rooms.get(key)
      const room:GroupHistory=old?.stamp===stamp ? old : {stamp,items:[]}
      const clip=(s:string)=>s.slice(0,600).replace(/[\uD800-\uDBFF]$/u,'')
      room.items.push({eventId,at:Date.now(),excerpt:{name,prompt:clip(prompt),reply:clip(reply)}})
      if (room.items.length>3) room.items.shift()
      this.rooms.delete(key)
      this.rooms.set(key,room)
      if (this.rooms.size>256) this.rooms.delete(this.rooms.keys().next().value!)
    }
    await this.feed?.(event)
  }
}
