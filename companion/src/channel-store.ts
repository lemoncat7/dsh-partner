import type { DatabaseSync } from 'node:sqlite'
import type { ChannelConfig, Platform } from './channel-types.js'
import { httpError } from './http.js'

export type Connection = ChannelConfig & {
  partner: string
  key: string
  version: number
  enabled: boolean
}

// No schema write until the first connection is actually saved. Account state
// is independent of editable persona JSON and never passes through imports.
export class ChannelStore {
  private initialized: boolean
  constructor(private readonly db: DatabaseSync, private readonly changed?:(id:string,channel:Platform,c?:Connection)=>void) {
    this.initialized=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_channels'").get()
  }
  list(id?:string): Connection[] {
    if (!this.initialized) return []
    const rows=id ? this.db.prepare('SELECT config FROM companion_channels WHERE partner=?').all(id)
      : this.db.prepare('SELECT config FROM companion_channels').all()
    return rows.map(r=>JSON.parse(String(r.config)))
  }
  save(value:Connection) {
    if (!this.initialized) {
      this.db.exec(`CREATE TABLE companion_channels (partner TEXT NOT NULL, platform TEXT NOT NULL, config TEXT NOT NULL,
        receipts TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(partner,platform))`)
      this.initialized=true
    }
    const others=this.list().filter(r=>r.partner!==value.partner && r.channel===value.channel)
    if (others.some(r=>r.accountId===value.accountId))
      throw httpError(409,'这个渠道账号已绑定另一位伙伴。请先解除原绑定。')
    if (value.enabled && value.channel==='qq' &&
        others.some(r=>r.enabled && (r.accountId===value.senderId || r.senderId===value.accountId)))
      throw httpError(409,'不能把运行中的伙伴机器人设为本人 QQ 号。')
    // The receipt ring also proves that a private turn belongs to this
    // binding. Changing a peer or endpoint must not transfer that proof.
    this.db.prepare(`INSERT INTO companion_channels(partner,platform,config) VALUES(?,?,?)
      ON CONFLICT(partner,platform) DO UPDATE SET config=excluded.config, receipts=CASE
        WHEN json_extract(config,'$.key','$.baseUrl','$.accountId','$.senderId','$.targetId')
             =json_extract(excluded.config,'$.key','$.baseUrl','$.accountId','$.senderId','$.targetId')
        THEN receipts ELSE '[]' END`)
      .run(value.partner,value.channel,JSON.stringify(value))
    this.changed?.(value.partner,value.channel,value)
  }
  // The only per-message write is a bounded ring of receipt hashes. The cursor
  // is never flushed on idle polls. Claim before using the model or sending.
  claim(c:Connection, digest:string):boolean {
    if (!this.initialized || !c.enabled) return false
    const result=this.db.prepare(`UPDATE companion_channels SET receipts=json_insert(
        CASE WHEN json_array_length(receipts)>=256 THEN json_remove(receipts,'$[0]') ELSE receipts END,'$[#]',?)
      WHERE partner=? AND platform=? AND config=?
        AND NOT EXISTS (SELECT 1 FROM json_each(receipts) WHERE value=?)`)
      .run(digest,c.partner,c.channel,JSON.stringify(c),digest)
    return result.changes===1
  }
  claimed(c:Connection,digest:string) {
    return this.claimedBatch(c,[digest]).has(digest)
  }
  claimedBatch(c:Connection,digests:string[]) {
    if (!this.initialized || !c.enabled || !digests.length) return new Set<string>()
    const rows=this.db.prepare(`SELECT value FROM companion_channels, json_each(receipts)
      WHERE partner=? AND platform=? AND config=? AND value IN (SELECT value FROM json_each(?))`)
      .all(c.partner,c.channel,JSON.stringify(c),JSON.stringify(digests))
    return new Set(rows.map(row=>String(row.value)))
  }
  active(c:Connection) {
    return this.initialized && c.enabled && !!this.db.prepare(
      'SELECT 1 FROM companion_channels WHERE partner=? AND platform=? AND config=?'
    ).get(c.partner,c.channel,JSON.stringify(c))
  }
  retired(id:string) {
    return !!this.db.prepare('SELECT 1 FROM retired WHERE id=?').get(id)
  }
  remove(id:string,channel:Platform) {
    if (this.initialized) this.db.prepare('DELETE FROM companion_channels WHERE partner=? AND platform=?').run(id,channel)
    this.changed?.(id,channel)
  }
}
