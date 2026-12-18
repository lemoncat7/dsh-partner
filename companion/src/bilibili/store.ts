import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { biliSettings, BILI_ACTION_MAP, type BiliSettings } from '../../../src/channels/bilibili/catalog.js'
import type { BiliReceipt } from '../../../src/channels/bilibili/service.js'
import { httpError } from '../http.js'

export type Binding=BiliSettings & {
  partner:string;key:string;revision:number;accountId:string;enabled:boolean
}
export function idleActions(c?:Binding) {
  if (!c?.enabled || !c.autonomousActions) return []
  const allowed=['hot','search']
  if (c.enabledActions.includes('hot') && c.privateActions && c.accountId) allowed.push('like','comment')
  return c.enabledActions.filter(id=>allowed.includes(id))
}
export const stale=()=>httpError(409,'B 站设置已变化，请刷新后重试。')
export function history(rows:unknown) {
  if (!Array.isArray(rows)) return []
  return rows.slice(-20).flatMap(r=>{
    if (!r || !BILI_ACTION_MAP.get(r.action)?.write || !Number.isSafeInteger(r.at) ||
        !['pending','confirmed','failed','unknown'].includes(r.status)) return []
    const {action,at,status,jobId}=r as BiliReceipt
    return [{action,at,status,...(jobId && /^[a-f0-9]{32}$/.test(jobId) && {jobId})}]
  }).reverse()
}

// Tool discovery reads only the in-memory binding. Neither checking a grant
// nor browsing Bilibili reads the history column, opens a vault or writes SQL.
export class BilibiliStore {
  private readonly links=new Map<string,Binding>()
  private readonly live=new Set<string>()
  private ready:boolean
  constructor(private readonly db:DatabaseSync) {
    this.ready=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_bilibili'").get()
    if (!this.ready) return
    for (const row of db.prepare('SELECT config FROM companion_bilibili').iterate()) {
      const c=JSON.parse(String(row.config)) as Binding
      this.links.set(c.partner,c)
    }
  }
  private init() {
    if (this.ready) return
    this.db.exec(`CREATE TABLE IF NOT EXISTS companion_bilibili (
      partner TEXT PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL, receipts TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS companion_bilibili_retired (key TEXT PRIMARY KEY);`)
    this.ready=true
  }
  get(id:string) { return this.links.get(id) }
  edit(id:string,revision:unknown):Binding {
    const old=this.get(id)
    if (revision!==(old?.revision??0)) throw stale()
    return old??{partner:id,key:'bilibili-'+randomUUID(),revision:0,enabled:false,accountId:'',...biliSettings()}
  }
  save(c:Binding) {
    if (c.accountId && [...this.links.values()].some(other=>other.partner!==c.partner && other.accountId===c.accountId))
      throw httpError(409,'这个 B 站账号已绑定另一位同伴。')
    this.init()
    const next={...c,revision:c.revision+1}
    const result=c.revision
      ? this.db.prepare('UPDATE companion_bilibili SET revision=?,config=? WHERE partner=? AND revision=?')
        .run(next.revision,JSON.stringify(next),c.partner,c.revision)
      : this.db.prepare('INSERT OR IGNORE INTO companion_bilibili(partner,revision,config) VALUES(?,?,?)')
        .run(c.partner,next.revision,JSON.stringify(next))
    if (!result.changes) throw stale()
    this.links.set(c.partner,next)
    return next
  }
  private read(id:string) {
    const row=this.db.prepare('SELECT receipts FROM companion_bilibili WHERE partner=?').get(id)
    return JSON.parse(String(row?.receipts??'[]')) as BiliReceipt[]
  }
  recent(id:string) {
    if (!this.get(id)) return []
    return history(this.read(id).map(r=>r.status==='pending' && !this.live.has(r.id)?{...r,status:'unknown'}:r))
  }
  begin(c:Binding,action:string,params:Record<string,unknown>) {
    const fields=Object.keys(params).sort().map(key=>[key,params[key]])
    const id=createHash('sha256').update(JSON.stringify([c.key,c.accountId,action,fields])).digest('hex')
    const rows=this.read(c.partner),at=Date.now()
    if (rows.some(r=>r.id===id && at-r.at<86_400_000 && r.status!=='failed'))
      throw Error('相同 B 站操作已提交或结果尚待核实，请勿重复发送。')
    // An interrupted process cannot still own an older pending request.
    for (const r of rows) if (r.status==='pending' && !this.live.has(r.id)) r.status='unknown'
    rows.push({id,action,at,status:'pending'})
    if (!this.db.prepare('UPDATE companion_bilibili SET receipts=? WHERE partner=? AND revision=?')
      .run(JSON.stringify(rows.slice(-200)),c.partner,c.revision).changes) throw stale()
    this.live.add(id)
    return id
  }
  finish(c:Binding,id:string,status:BiliReceipt['status'],jobId?:string) {
    this.live.delete(id)
    if (this.get(c.partner)?.key!==c.key) return
    const rows=this.read(c.partner)
    const row=rows.find(r=>r.id===id && r.status==='pending')
    if (!row) return
    row.status=status
    if (jobId && /^[a-f0-9]{32}$/.test(jobId)) row.jobId=jobId
    this.db.prepare('UPDATE companion_bilibili SET receipts=? WHERE partner=?').run(JSON.stringify(rows),c.partner)
  }
  failedUpload(c:Binding,jobId:string) {
    const rows=this.read(c.partner)
    const row=rows.find(r=>r.jobId===jobId && (r.action==='upload_draft' || r.action==='image_dynamic'))
    if (row && row.status!=='failed') {
      row.status='failed'
      this.db.prepare('UPDATE companion_bilibili SET receipts=? WHERE partner=?').run(JSON.stringify(rows),c.partner)
    }
  }
  // Runs inside the roster deletion transaction. A crash between the DB
  // commit and vault deletion must leave a durable key to retry next start.
  remove(id:string) {
    const c=this.get(id)
    if (c) {
      this.db.prepare('INSERT OR IGNORE INTO companion_bilibili_retired VALUES(?)').run(c.key)
      this.db.prepare('DELETE FROM companion_bilibili WHERE partner=?').run(id)
    }
    return ()=>{this.links.delete(id)}
  }
  retired() {
    if (!this.ready) return []
    return this.db.prepare('SELECT key FROM companion_bilibili_retired').all().map(row=>String(row.key))
  }
  cleared(key:string) {
    this.db.prepare('DELETE FROM companion_bilibili_retired WHERE key=?').run(key)
  }
}
