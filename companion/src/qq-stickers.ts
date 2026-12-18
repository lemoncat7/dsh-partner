import { qqCustomCatalog } from '../../src/channels/qq/catalog.js'
import type { OneBotConnection } from '../../src/channels/qq/connection.js'
import { groupStickers } from './qq-expression.js'
import type { ChannelConfig, Incoming, QQSticker } from './channel-types.js'

// SnowLuma lists the saved IDs once, then slices to count. It has no offset.
// The existing QQ catalog parser accepts at most 200 entries in each call.
export const catalogLimit=10_000
const pageSize=200
type Row = QQSticker & {nativeId:string}
type Cache = {valid:()=>boolean;until:number;rows:Promise<Row[]|undefined>}

export function stickerCatalog(data:unknown,excluded?:string[]) {
  // Exclude by stable ID before caching. Tags can change or be shared by
  // several different stickers. Counts and offers use the same rows.
  const seen=new Set(excluded), rows:Row[]=[]
  if (!Array.isArray(data)) throw Error('未获得 QQ 收藏表情列表。')
  for (let start=0;start<Math.min(data.length,catalogLimit);start+=pageSize) {
    for (const {id,nativeId,tags} of qqCustomCatalog(data.slice(start,start+pageSize))) {
      if (!nativeId || !tags?.length || seen.has(id)) continue
      seen.add(id)
      Object.freeze(tags)
      rows.push({id,nativeId,tags})
    }
  }
  return rows
}

// The listing belongs to this connection. Each offer belongs only to its
// incoming message. Neither the raw QQ ID nor a preview URL leaves this layer.
export class QQStickers {
  private cache:Cache|undefined
  private changedAt=0
  private readonly arrivals=new WeakMap<Incoming,()=>boolean>()
  private readonly offers=new WeakMap<QQSticker,{event:Incoming;nativeId:string;valid:()=>boolean}>()
  constructor(private config:ChannelConfig,private connection:OneBotConnection,
      private lease:()=>()=>boolean,private messageId:(value:unknown)=>boolean) {}

  invalidate() { this.cache=undefined }

  reset() {
    this.invalidate()
    this.changedAt=Date.now()
  }

  // An event queued for a reply cannot inherit a new socket or a later grant.
  capture(event:Incoming,received:number) {
    if (event.groupId && !event.wakeOnly && received>this.changedAt && groupStickers(this.config))
      this.arrivals.set(event,this.lease())
  }

  private listing(valid:()=>boolean) {
    if (this.cache && this.cache.until>Date.now() && this.cache.valid()) return this.cache.rows
    // Share a bounded read across concurrent turns, never one caller's signal.
    const rows=this.connection.call('fetch_custom_face_detail',{count:catalogLimit},AbortSignal.timeout(2000),()=>{
      if (!valid()) throw Error('QQ 收藏表情授权已变化。')
    }).then(data=>stickerCatalog(data,this.config.excludedStickerIds)).catch(()=>{
      if (this.cache?.rows===rows) this.cache.until=Date.now()+15_000
      return undefined
    })
    this.cache={valid,until:Date.now()+120_000,rows}
    return rows
  }

  // Reuse the same cached listing. A settings request never creates a send permit.
  async count(signal:AbortSignal,allowed:(tag:string)=>boolean) {
    signal.throwIfAborted()
    const valid=this.lease()
    if (!valid() || !groupStickers(this.config))throw Error('QQ 收藏表情未启用。')
    const rows=await this.listing(valid)
    signal.throwIfAborted()
    if(!rows || !valid())throw Error('QQ 收藏表情暂不可用。')
    return rows.filter(item=>item.tags.every(allowed)).length
  }

  async options(event:Incoming,signal:AbortSignal):Promise<readonly QQSticker[]> {
    signal.throwIfAborted()
    const valid=this.arrivals.get(event)
    if (!valid?.()) return []
    const rows=await this.listing(valid)
    signal.throwIfAborted()
    if (!rows || !valid()) return []
    const current=()=>!signal.aborted && valid()
    return rows.map(({id,tags,nativeId})=>{
      const choice=Object.freeze({id,tags})
      this.offers.set(choice,{event,nativeId,valid:current})
      return choice
    })
  }

  async send(event:Incoming,choice:QQSticker,signal:AbortSignal,guard:()=>void) {
    const offer=this.offers.get(choice)
    if (!event.groupId || offer?.event!==event || !offer.valid()) return
    this.offers.delete(choice)
    const sent=await this.connection.call('send_custom_face',
      {group_id:Number(event.groupId),emoji_id:offer.nativeId},signal,()=>{
        guard()
        if (!offer.valid()) throw Error('QQ 收藏表情授权已变化。')
      })
    if (!this.messageId(sent?.message_id)) throw Error('QQ 收藏表情未确认。')
  }
}
