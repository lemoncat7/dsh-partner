import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Connection } from './channel-store.js'
import type { QQOrigin, QQExcerpt } from './channel-types.js'
import { httpError } from './http.js'
import { validMentionName } from './room-mention.js'
import type { RoomCast } from './room-runtime.js'
import { publicRoomId } from './shared-state.js'

type Member = {id:string;name:string}
export type Speaker = RoomCast['members'][number] & {version:string}
type Link = {route:string;session:string;title:string;ready:boolean}
type QQReader = (sender:string,group:string)=>QQExcerpt[]

// Use an unambiguous nickname even for cards containing spaces, emoji or
// reserved words. Do not let a bare duplicate silently address the first card.
function aliases(members:Member[]) {
  const names=members.map(({name})=>{
    const clean=Array.from(name.normalize('NFKC').replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu,'')).slice(0,16).join('')
    return clean || '伙伴'
  })
  const count=new Map<string,number>()
  for(const n of names) count.set(n.toLowerCase(),(count.get(n.toLowerCase())??0)+1)
  const taken=new Set(count.keys())
  const result=new Map<string,string>()
  const ordered=members.map(({id},i)=>({id,name:names[i]!})).sort((a,b)=>a.id.localeCompare(b.id))
  for(const {name,id} of ordered){
    if(validMentionName(name)&&count.get(name.toLowerCase())===1){result.set(id,name);continue}
    let candidate='',i=0
    do {
      const suffix='_'+(++i)
      candidate=Array.from(name).slice(0,16-suffix.length).join('')+suffix
    }while(taken.has(candidate.toLowerCase()))
    taken.add(candidate.toLowerCase())
    result.set(id,candidate)
  }
  return members.map(({id})=>({id,name:result.get(id)!}))
}

function qqTitle(event:QQOrigin){
  const name=event.groupName?.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,' ').trim()
  return '[QQ] '+(name?Array.from(name).slice(0,48).join(''):event.groupId)
}

// Store only durable native session links. Membership is computed from the
// current roster and channel grants, never from historical conversation text.
export class GroupLinks {
  readonly incoming=new Map<string,NonNullable<RoomCast['incoming']>>()
  private readonly routes=new Map<string,Link>()
  private readonly sessions=new Map<string,Link>()
  private readonly channels=new Map<string,Connection>()
  private directory:Member[]|undefined
  private readonly names=new Map<string,Member[]>()
  private generation=0
  recent?:QQReader
  constructor(private db:DatabaseSync,private speaker:(member:Member)=>Speaker|undefined,connections:Connection[]){
    db.exec('CREATE TABLE IF NOT EXISTS companion_group_links(session TEXT PRIMARY KEY,route TEXT UNIQUE,title TEXT NOT NULL,ready INTEGER NOT NULL)')
    for(const row of db.prepare('SELECT * FROM companion_group_links').iterate()){
      this.cache({route:row.route===null?'':String(row.route),session:String(row.session),title:String(row.title),ready:!!row.ready})
    }
    for(const c of connections)this.connection(c.partner,c.channel,c)
  }
  private cache(link:Link){
    this.sessions.set(link.session,link)
    if(link.route)this.routes.set(link.route,link)
    return link
  }
  invalidate(){
    this.directory=undefined
    this.names.clear()
  }
  connection(id:string,platform:string,c?:Connection){
    if(platform!=='qq')return
    if(c?.enabled && c.groupReplies!==false)this.channels.set(id,c)
    else this.channels.delete(id)
    this.generation++
    this.names.clear()
  }
  authorized(event:QQOrigin){
    const c=this.channels.get(event.partner)
    return !!c && c.accountId===event.accountId && c.groups.includes(event.groupId) &&
      (event.member ? event.senderId!==c.senderId && event.senderId!==c.accountId &&
        !!c.communityGroups?.includes(event.groupId) : event.senderId===c.senderId) &&
      !!this.speaker({id:event.partner,name:event.name})
  }
  reserved(session:string){return this.sessions.has(session)}
  link(route:string){return this.routes.get(route)}
  reserve(event?:QQOrigin,replace?:string){
    if(event&&!this.authorized(event))throw httpError(409,'QQ 群授权已变更。')
    const route=event?'qq:'+event.groupId:publicRoomId
    const current=this.routes.get(route)
    if(current && (!replace||current.session!==replace))return current
    let title=event?qqTitle(event):'群聊'
    if(event&&Array.from(this.routes.values()).some(row=>row!==current && row.title===title))title+=' · '+event.groupId
    const link={route,title,session:randomUUID(),ready:false}
    this.db.exec('BEGIN IMMEDIATE')
    try{
      if(current)this.db.prepare('UPDATE companion_group_links SET route=NULL WHERE session=? AND route=?').run(current.session,route)
      this.db.prepare('INSERT INTO companion_group_links(session,route,title,ready) VALUES(?,?,?,0)').run(link.session,route,link.title)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
    if(current)this.cache({...current,route:''})
    return this.cache(link)
  }
  finish(link:Link){
    if(this.routes.get(link.route)!==link)throw httpError(409,'群聊会话已变更。')
    this.db.prepare('UPDATE companion_group_links SET ready=1 WHERE session=? AND route=?').run(link.session,link.route)
    this.cache({...link,ready:true})
  }
  private participants(route:string,connections:Connection[]){
    let result=this.names.get(route)
    if(!result){
      this.directory??=this.db.prepare('SELECT id,json_extract(entry,\'$.name\') AS name FROM partners ORDER BY position,id')
        .all().map(row=>({id:String(row.id),name:String(row.name)}))
      const filter=route===publicRoomId?undefined:new Set(connections.map(c=>c.partner))
      result=aliases(this.directory.filter(m=>(!filter||filter.has(m.id))&&this.speaker(m)))
      this.names.set(route,result)
    }
    return result
  }
  resolve(session:string):RoomCast|undefined{
    const link=this.sessions.get(session)
    if(!link)return
    const {route,title}=link
    const qq=route.startsWith('qq:')
    const group=route.slice(3)
    const cast:RoomCast={id:route,name:title,kind:qq?'qq':'public',relay:true,members:[],stamp:'inactive'}
    // Do not let a restored superseded conversation fall through to a normal
    // tool-enabled DSH agent while the plugin is active.
    if(!route||!link.ready)return cast
    const incoming=qq && this.incoming.get(session)
    if(incoming)cast.incoming=incoming
    const connections=qq?[...this.channels.values()].filter(c=>c.groups.includes(group)):[]
    const stamp=[route,qq?String(this.generation):'']
    for(const m of this.participants(route,connections)){
      const actor=this.speaker(m)
      if(!actor)continue
      const {version,...fields}=actor
      stamp.push(m.id,m.name,version)
      cast.members.push(fields)
    }
    cast.stamp=stamp.join('/')
    const owners=new Set(connections.map(c=>c.senderId))
    if(this.recent&&qq&&owners.size===1&&cast.members.length&&cast.members.every(m=>m.memory)){
      cast.qqRecent=this.recent(connections[0]!.senderId,group).map(t=>({prompt:t.prompt,reply:t.name+'：'+t.reply}))
    }
    return cast
  }
}
