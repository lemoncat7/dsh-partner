import type { DatabaseSync } from 'node:sqlite'
import type { ChannelConfig, Platform } from './channel-types.js'
import { httpError } from './http.js'
import { isPartnerId } from './shared-state.js'

export type Connection = ChannelConfig & {
  partner: string
  // A UI hint after revocation, never a grant.
  lastDirectMode?:'native'|'share'
  key: string
  version: number
  enabled: boolean
}

type StoredFile={path:string;hash:string}
const sha256=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)

// A receipt can only remember the paths that the delivery layer verified.
// Copy just these two fields, checking the same boundaries again on read.
function batch(partner:string,files:unknown):StoredFile[]|undefined {
  if (!Array.isArray(files) || !files.length || files.length>8) return
  const result:StoredFile[]=[]
  for (const item of files) {
    const {path,hash}=item??{}
    if (!sha256(hash) || typeof path!=='string' || path.length>4096 || path.trim()!==path ||
        /[\\\p{Cc}\p{Bidi_Control}]/u.test(path) || result.some(file=>file.path===path)) return
    const parts=path.split('/')
    if (parts.length<2 || (parts[0]!=='generated' && parts[0]!==partner) ||
        parts.some(part=>!part || part.startsWith('.') || /^(?:node_modules|__pycache__|companions-anima)$/i.test(part) ||
          (isPartnerId(part) && part!==partner))) return
    result.push({path,hash})
  }
  return result
}

// Recheck both the current channel and the unique, ready main session in
// the statement itself. The receipt must still be in this binding's ring.
const fileScope=`
  FROM companion_channels c
  JOIN partners p ON p.id=c.partner
  LEFT JOIN companion_channel_files f ON f.partner=p.id AND f.session=p.session
  JOIN json_each(c.receipts) receipt
  WHERE c.partner=? AND c.platform='wechat' AND c.config=? AND p.session=? AND p.ready=1
    AND NOT EXISTS(SELECT 1 FROM partners other WHERE other.session=p.session AND other.id<>p.id)`

// No schema write until the first connection is actually saved. Account state
// is independent of editable persona JSON and never passes through imports.
export class ChannelStore {
  private initialized: boolean
  private filesReady=false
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
  private fileTable(c:Connection,session:string,digest?:string) {
    if (!this.initialized || c.channel!=='wechat' || c.enabled!==true || c.nativeDirect!==true || c.allowDirect!==true ||
        !c.senderId || !c.accountId || c.accountId===c.senderId || !isPartnerId(c.partner) ||
        typeof session!=='string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(session)) return false
    if (this.filesReady) return true
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_channel_files'").get()) {
      if (!digest || !this.claimed(c,digest) ||
          !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partners'").get() ||
          !this.db.prepare('SELECT 1 FROM partners WHERE id=? AND session=? AND ready=1').get(c.partner,session)) return false
      // No extra work on poll, claim or normal text replies. Only changing a
      // grant or replacing a session can invalidate the stored batch.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS companion_channel_files (
          partner TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
          platform TEXT NOT NULL, session TEXT NOT NULL, digest TEXT NOT NULL, files TEXT NOT NULL,
          FOREIGN KEY(partner,platform) REFERENCES companion_channels(partner,platform) ON DELETE CASCADE
        );
        CREATE TRIGGER IF NOT EXISTS companion_files_grant AFTER UPDATE OF config ON companion_channels
          WHEN OLD.platform='wechat' AND OLD.config<>NEW.config
          BEGIN DELETE FROM companion_channel_files WHERE partner=OLD.partner; END;
        CREATE TRIGGER IF NOT EXISTS companion_files_session AFTER UPDATE OF session,ready ON partners
          WHEN OLD.session IS NOT NEW.session OR NEW.ready=0
          BEGIN DELETE FROM companion_channel_files WHERE partner=OLD.id; END;
      `)
    }
    this.filesReady=true
    return true
  }
  rememberFiles(c:Connection,session:string,digest:string,files:readonly StoredFile[]):void {
    const verified=batch(c.partner,files)
    if (!verified || !sha256(digest) || !this.fileTable(c,session,digest)) return
    // A slow older background job must not displace a newer attachment.
    this.db.prepare(`INSERT INTO companion_channel_files(partner,platform,session,digest,files)
      SELECT p.id,c.platform,p.session,receipt.value,? ${fileScope}
      AND receipt.value=? AND NOT EXISTS(
        SELECT 1 FROM json_each(c.receipts) newer WHERE newer.value=f.digest AND newer.key>receipt.key)
      ON CONFLICT(partner) DO UPDATE SET session=excluded.session,digest=excluded.digest,files=excluded.files`)
      .run(JSON.stringify(verified),c.partner,JSON.stringify(c),session,digest)
  }
  lastFiles(c:Connection,session:string,originDigest?:string):StoredFile[]|undefined {
    if (!this.fileTable(c,session)) return
    const row=this.db.prepare(`SELECT f.files,f.digest ${fileScope} AND receipt.value=f.digest`)
      .get(c.partner,JSON.stringify(c),session)
    if (!row || !sha256(row.digest) || (originDigest!==undefined && row.digest!==originDigest) || typeof row.files!=='string') return
    try {return batch(c.partner,JSON.parse(row.files))} catch {return}
  }
  // An operation log is independent of the inbox ring and channel version.
  // Reads do not initialize a table. No parameters or response text persist.
  private hasQQHistory() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_qq_operations'").get()
  }
  qqHistory(c:Connection) {
    if (c.channel!=='qq' || !this.hasQQHistory()) return []
    return this.db.prepare(`SELECT action,at,status FROM companion_qq_operations
      WHERE partner=? AND link=? ORDER BY rowid DESC LIMIT 20`).all(c.partner,c.key)
  }
  beginQQ(c:Connection,action:string,id:string,request:string) {
    if (c.channel!=='qq' || !this.active(c) || !c.autonomousActions || !c.enabledActions?.includes(action))
      throw Error('QQ 能力授权已变化。')
    if (!this.hasQQHistory()) this.db.exec(`CREATE TABLE IF NOT EXISTS companion_qq_operations(
      partner TEXT NOT NULL,link TEXT NOT NULL,id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,
      action TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL)`)
    const saved=this.db.prepare(`INSERT OR IGNORE INTO companion_qq_operations
      SELECT partner,?, ?,?,?,?,'pending' FROM companion_channels WHERE partner=? AND platform='qq' AND config=?`)
      .run(c.key,id,request,action,Date.now(),c.partner,JSON.stringify(c))
    if (!saved.changes) {
      const duplicate=this.db.prepare('SELECT status FROM companion_qq_operations WHERE partner=? AND link=? AND (id=? OR request=?)')
        .get(c.partner,c.key,id,request)
      if (!duplicate) throw Error('QQ 连接已变更。')
      return String(duplicate.status)
    }
  }
  finishQQ(c:Connection,id:string,status:'confirmed'|'failed'|'unknown') {
    this.db.prepare("UPDATE companion_qq_operations SET status=? WHERE id=? AND partner=? AND link=? AND status='pending'")
      .run(status,id,c.partner,c.key)
    this.db.prepare(`DELETE FROM companion_qq_operations WHERE partner=? AND rowid IN
      (SELECT rowid FROM companion_qq_operations WHERE partner=? ORDER BY rowid DESC LIMIT -1 OFFSET 256)`)
      .run(c.partner,c.partner)
  }
  retired(id:string) {
    return !!this.db.prepare('SELECT 1 FROM retired WHERE id=?').get(id)
  }
  remove(id:string,channel:Platform) {
    if (this.initialized) this.db.prepare('DELETE FROM companion_channels WHERE partner=? AND platform=?').run(id,channel)
    if (channel==='qq' && this.hasQQHistory())
      this.db.prepare('DELETE FROM companion_qq_operations WHERE partner=?').run(id)
    this.changed?.(id,channel)
  }
}
