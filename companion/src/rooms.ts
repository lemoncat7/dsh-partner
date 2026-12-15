import { GroupLinks, type Speaker } from './group-links.js'
import type { Connection } from './channel-store.js'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { RoomCast } from './room-runtime.js'
import { httpError } from './http.js'
import { isPartnerId } from './shared-state.js'
import { validMentionName } from './room-mention.js'

type Member = { id:string; name:string }
type Settings = { name:string; members:Member[]; relay:boolean }
type Room = Settings & { id:string; version:number; session:string; ready:boolean }
type Input = Record<string,unknown>
const conflict = () => httpError(409,'群聊已更改，请返回群聊列表刷新。')
const normalize = (name:string) => name.normalize('NFKC').toLowerCase()

function settings(body:Input): Settings {
  const {name,members,relay}=body
  if (typeof name!=='string'||!name.trim()||name.trim().length>30||/[\u0000-\u001f\u007f]/u.test(name))
    throw httpError(400,'请填写 1 至 30 字的群名。')
  if (!Array.isArray(members)||members.length<2||members.length>8||typeof relay!=='boolean')
    throw httpError(400,'请选择 2 至 8 位伙伴和接话方式。')
  const ids=new Set<string>()
  const aliases=new Set<string>()
  const cast=members.map(m=>{
    if (!isPartnerId(m?.id)||ids.has(m.id)) throw httpError(400,'群成员无效或重复。')
    if (typeof m.name!=='string'||!validMentionName(m.name))
      throw httpError(400,'群昵称限 1 至 16 个汉字、字母、数字、短横线或下划线，不能用群称呼。')
    const key=normalize(m.name)
    if (aliases.has(key)) throw httpError(400,'群昵称不能重复，请为同名伙伴设不同的群昵称。')
    aliases.add(key)
    ids.add(m.id)
    return {id:m.id as string,name:m.name as string}
  })
  return {name:name.trim(),members:cast,relay}
}

// One native DSH conversation per membership. DSH owns the transcript.
// Keep just the configuration in the roster, with no polling or turn writes.
export class Rooms {
  readonly groups:GroupLinks
  private readonly items=new Map<string,Room>()
  private readonly linked=new Map<string,Room>()
  constructor(private readonly db:DatabaseSync,private readonly speaker:(member:Member)=>Speaker|undefined,connections:Connection[]=[]){
    this.groups=new GroupLinks(db,speaker,connections)
    db.exec('CREATE TABLE IF NOT EXISTS companion_rooms(id TEXT PRIMARY KEY,version INTEGER NOT NULL,settings TEXT NOT NULL,session TEXT UNIQUE NOT NULL,ready INTEGER NOT NULL)')
    for(const row of db.prepare('SELECT * FROM companion_rooms ORDER BY rowid').iterate()){
      this.cache({...settings(JSON.parse(String(row.settings))),id:String(row.id),version:Number(row.version),
        session:String(row.session),ready:!!row.ready})
    }
  }
  private cache(room:Room){
    const prev=this.items.get(room.id)
    if(prev)this.linked.delete(prev.session)
    this.items.set(room.id,room)
    this.linked.set(room.session,room)
  }
  reserved(session:string){return this.linked.has(session)||this.groups.reserved(session)}
  private get(id:unknown,version:unknown){
    const room=typeof id==='string'&&this.items.get(id)
    if(!room||room.version!==version)throw conflict()
    return room
  }
  private describe({id,name,members,version,relay,ready}:Room){
    return {id,name,members,version,relay,ready}
  }
  manage(body:Input,busy:(id:string)=>boolean){
    if(body.op==='list')return {rooms:Array.from(this.items.values(),r=>this.describe(r))}
    if(body.op!=='save'&&body.op!=='remove'&&body.op!=='reset')throw httpError(400,'群聊操作无效。')
    const old=body.op==='save'&&body.id===undefined?undefined:this.get(body.id,body.version)
    if(old&&busy(old.id))throw httpError(409,'群聊正在打开，请稍后再试。')
    if(body.op==='remove'&&old){
      if(body.confirm!==true)throw httpError(400,'请先确认移除群聊。')
      if(!this.db.prepare('DELETE FROM companion_rooms WHERE id=? AND version=?').run(old.id,old.version).changes)throw conflict()
      this.items.delete(old.id)
      this.linked.delete(old.session)
      return {}
    }
    const reset=body.op==='reset'
    if(reset&&body.confirm!==true)throw httpError(400,'请先确认开始新会话。')
    const data=settings(reset&&old?old:body)
    if(!old&&this.items.size>=32)throw httpError(409,'最多保存 32 个伙伴群聊。')
    for(const room of this.items.values()){
      if(room!==old&&normalize(room.name)===normalize(data.name))throw httpError(409,'已有同名群聊，请换一个群名。')
    }
    if(data.members.some(m=>!this.speaker(m)))throw httpError(409,'群里有已暂停或已移除的角色，请调整成员。')
    const changed=old&&(old.members.length!==data.members.length||old.members.some(m=>!data.members.some(n=>n.id===m.id)))
    if(changed&&old.ready&&body.confirm!==true)throw httpError(409,'成员变动会启用新会话，请先确认。')
    const raw=JSON.stringify(data)
    if(!reset&&old&&JSON.stringify(settings(old))===raw)return {room:this.describe(old)}
    const next={...data,id:old?.id??'room-'+randomUUID(),version:(old?.version??0)+1,
      session:!old||changed||reset?randomUUID():old.session,ready:!!old?.ready&&!changed&&!reset}
    if(!old)this.db.prepare('INSERT INTO companion_rooms(id,version,settings,session,ready) VALUES(?,?,?,?,0)').run(next.id,next.version,raw,next.session)
    else if(!this.db.prepare('UPDATE companion_rooms SET settings=?,session=?,ready=?,version=? WHERE id=? AND version=?')
      .run(raw,next.session,Number(next.ready),next.version,old.id,old.version).changes)throw conflict()
    this.cache(next)
    return {room:this.describe(next)}
  }
  opening(id:unknown,version:unknown){
    const current=this.get(id,version)
    if(current.members.some(m=>!this.speaker(m)))throw httpError(409,'请先调整已暂停或移除的成员。')
    return current
  }
  finish(id:string,version:number,session:string){
    const room=this.opening(id,version)
    if(session!==room.session)throw conflict()
    if(room.ready)return
    if(!this.db.prepare('UPDATE companion_rooms SET ready=1 WHERE id=? AND version=? AND session=?').run(id,version,session).changes)
      throw conflict()
    this.cache({...room,ready:true})
  }
  resolve(session:string):RoomCast|undefined{
    const room=this.linked.get(session)
    if(!room?.ready)return this.groups.resolve(session)
    const stamp=[String(room.version)]
    const cast:RoomCast={id:room.id,name:room.name,relay:room.relay,members:[],stamp:'inactive'}
    for(const m of room.members){
      const member=this.speaker(m)
      if(!member)return {...cast,members:[]}
      const {version,...publicFields}=member
      stamp.push(version)
      cast.members.push(publicFields)
    }
    cast.stamp=stamp.join('/')
    return cast
  }
}
