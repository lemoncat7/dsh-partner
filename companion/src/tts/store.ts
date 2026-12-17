import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChannelTts, TtsProfile } from '../../../src/voice/domain.js'
import type { ChannelStore, Connection } from '../channel-store.js'
import { audioChannels, type AudioChannel } from '../channel-adapters/definition.js'
import { httpError } from '../http.js'

export type Profile=TtsProfile & {missingKey?:true}
export type Assignment=ChannelTts & {channel:AudioChannel}
type Status='generating'|'sending'|'confirmed'|'failed'|'unknown'
export type Receipt={status:Status;messageId?:string}
const changed=()=>httpError(409,'语音配置已变化，请刷新后重试。')

function binding(c:Connection) {
  return createHash('sha256').update(JSON.stringify([c.key,c.baseUrl,c.accountId,c.senderId,c.targetId])).digest('hex')
}

// Keep service settings out of shared persona documents. No table is created
// on an idle installation, and a normal text turn never writes a TTS record.
export class TtsStore {
  private ready:boolean
  private nextCleanup=0
  private enabled=new Map<string,string>()
  constructor(private db:DatabaseSync,private channels:ChannelStore) {
    this.ready=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_tts_profiles'").get()
    if(this.ready)for(const row of db.prepare(
      'SELECT partner,channel,binding FROM companion_tts_channels WHERE binding IS NOT NULL').iterate())
      this.enabled.set(row.partner+'/'+row.channel,String(row.binding))
  }
  private init() {
    if(this.ready)return
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS companion_tts_profiles (
        partner TEXT REFERENCES partners(id) ON DELETE CASCADE,
        id TEXT NOT NULL, profile TEXT NOT NULL, PRIMARY KEY(partner,id));
      CREATE TABLE IF NOT EXISTS companion_tts_retired (id TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS companion_tts_retire_delete AFTER DELETE ON companion_tts_profiles
        WHEN json_extract(OLD.profile,'$.credentialId') IS NOT NULL BEGIN
          INSERT OR IGNORE INTO companion_tts_retired VALUES(json_extract(OLD.profile,'$.credentialId')); END;
      CREATE TRIGGER IF NOT EXISTS companion_tts_retire_edit AFTER UPDATE OF profile ON companion_tts_profiles
        WHEN json_extract(OLD.profile,'$.credentialId') IS NOT NULL AND
          json_extract(OLD.profile,'$.credentialId') IS NOT json_extract(NEW.profile,'$.credentialId') BEGIN
          INSERT OR IGNORE INTO companion_tts_retired VALUES(json_extract(OLD.profile,'$.credentialId')); END;
      CREATE TABLE IF NOT EXISTS companion_tts_channels (
        partner TEXT REFERENCES partners(id) ON DELETE CASCADE,
        channel TEXT NOT NULL, profile TEXT NOT NULL, voice TEXT NOT NULL,
        binding TEXT, revision INTEGER NOT NULL, PRIMARY KEY(partner,channel));
      CREATE TABLE IF NOT EXISTS companion_tts_receipts (
        partner TEXT REFERENCES partners(id) ON DELETE CASCADE,
        id TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, message TEXT,
        PRIMARY KEY(partner,id));
      CREATE INDEX IF NOT EXISTS companion_tts_expiry ON companion_tts_receipts(at);`)
    this.ready=true
  }
  retired() {
    if(!this.ready)return []
    return this.db.prepare('SELECT id FROM companion_tts_retired').all().map(row=>String(row.id))
  }
  cleared(id:string) {
    this.db.prepare('DELETE FROM companion_tts_retired WHERE id=?').run(id)
  }
  forget(partner:string) {
    for(const channel of audioChannels)this.enabled.delete(partner+'/'+channel)
  }
  // Discovery is on the hot path of every addressed chat. Track only
  // assignment digests here. Status and delivery still read live settings.
  offered(c:Connection) {
    const digest=this.enabled.get(c.partner+'/'+c.channel)
    return c.enabled && !!digest && digest===binding(c)
  }
  channelChanged(partner:string,channel:Connection['channel'],c?:Connection) {
    const token=partner+'/'+channel, expected=this.enabled.get(token)
    if(expected && (!c || binding(c)!==expected))this.enabled.delete(token)
  }
  exists(partner:string) {
    return !!this.db.prepare('SELECT 1 FROM partners WHERE id=?').get(partner)
  }
  profiles(partner:string):Profile[] {
    if(!this.ready)return []
    return this.db.prepare('SELECT profile FROM companion_tts_profiles WHERE partner=? ORDER BY rowid')
      .all(partner).map(row=>JSON.parse(String(row.profile)))
  }
  profile(partner:string,id:string):Profile|undefined {
    if(!this.ready)return
    const row=this.db.prepare('SELECT profile FROM companion_tts_profiles WHERE partner=? AND id=?').get(partner,id)
    if(row)return JSON.parse(String(row.profile))
  }
  private edit(work:()=>void) {
    this.init()
    this.db.exec('SAVEPOINT tts_edit')
    try { work() }
    catch(error) { this.db.exec('ROLLBACK TO tts_edit'); throw error }
    finally { this.db.exec('RELEASE tts_edit') }
  }
  save(partner:string,profiles:Profile[],defaults:Assignment[]=[],expected?:number) {
    this.edit(()=>{
      if(!this.exists(partner))throw changed()
      const current=this.profiles(partner)
      for(const profile of profiles) {
        const old=current.find(p=>p.id===profile.id)
        if(old?.updatedAt!==expected)throw changed()
        if(!old)current.push(profile)
        if(current.length>20)throw httpError(400,'每位同伴最多保存 20 个语音服务。')
        this.db.prepare(`INSERT INTO companion_tts_profiles(partner,id,profile) VALUES(?,?,?)
          ON CONFLICT(partner,id) DO UPDATE SET profile=excluded.profile`)
          .run(partner,profile.id,JSON.stringify(profile))
      }
      // Old preferences are suggestions. They cannot activate speech or
      // replace the owner's choice, including an explicitly cleared choice.
      for(const item of defaults)this.db.prepare(`INSERT OR IGNORE INTO companion_tts_channels
        (partner,channel,profile,voice,revision) VALUES(?,?,?,?,1)`)
        .run(partner,item.channel,item.profileId,item.voice)
    })
  }
  remove(partner:string,id:string,expected:number) {
    this.edit(()=>{
      if(this.profile(partner,id)?.updatedAt!==expected)throw changed()
      for(const channel of audioChannels) {
        const item=this.assignment(partner,channel)
        if(item.enabled && item.profileId===id)throw httpError(409,'请先停用或切换正在使用此服务的渠道。')
      }
      this.db.prepare(`UPDATE companion_tts_channels SET profile='', voice='', binding=NULL, revision=revision+1
        WHERE partner=? AND profile=?`).run(partner,id)
      this.db.prepare('DELETE FROM companion_tts_profiles WHERE partner=? AND id=?').run(partner,id)
    })
  }
  private row(partner:string,channel:AudioChannel) {
    if(this.ready)return this.db.prepare(`SELECT profile,voice,binding,revision FROM companion_tts_channels
      WHERE partner=? AND channel=?`).get(partner,channel)
  }
  assignment(partner:string,channel:AudioChannel,connection=this.channels.get(partner,channel)) {
    const row=this.row(partner,channel)
    const connected=!!(connection?.accountId && connection.senderId)
    // Reflect the paths that can actually enter a tool-enabled DSH turn.
    // These flags are display hints, never authorization for dispatch.
    const channelEnabled=connected && connection?.enabled===true
    const direct=channelEnabled && connection.allowDirect && connection.nativeDirect===true
    const group=channelEnabled && channel==='qq' && connection.groupReplies!==false && !!connection.groups.length
    // Optimistic edits must also detect a concurrent rebind in another tab.
    const version=Number.parseInt(createHash('sha256').update(JSON.stringify([
      connection?.key,connection?.version,row?.revision,
    ])).digest('hex').slice(0,12),16)
    return {channel,connected,channelEnabled,direct,group,version,enabled:!!(connected && row?.binding===binding(connection!)),
      profileId:String(row?.profile??''),voice:String(row?.voice??'')}
  }
  configure(partner:string,config:Assignment,version:unknown) {
    const {channel,enabled,profileId,voice}=config
    let digest:string|undefined
    this.edit(()=>{
      const connection=this.channels.get(partner,channel)
      const prior=this.assignment(partner,channel,connection)
      if(prior.version!==version || !this.exists(partner))throw changed()
      if(enabled && !prior.connected)throw httpError(409,'请先绑定渠道账号。')
      const profile=this.profile(partner,profileId)
      if((enabled || profileId) && !profile)throw httpError(400,'请选择已保存的语音服务。')
      if(enabled && profile?.missingKey)throw httpError(409,'请先补填语音服务的密钥。')
      if(enabled) {
        digest=binding(connection!)
        // A change away from a recipient and back must not revive a grant.
        const fields="'$.key','$.baseUrl','$.accountId','$.senderId','$.targetId'"
        const revoke=`UPDATE companion_tts_channels SET binding=NULL,revision=revision+1
          WHERE partner=OLD.partner AND channel=OLD.platform AND binding IS NOT NULL;`
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS companion_tts_rebind AFTER UPDATE OF config ON companion_channels
          WHEN json_extract(OLD.config,${fields})<>json_extract(NEW.config,${fields}) BEGIN ${revoke} END;
          CREATE TRIGGER IF NOT EXISTS companion_tts_unlink AFTER DELETE ON companion_channels BEGIN ${revoke} END;`)
      }
      this.db.prepare(`INSERT INTO companion_tts_channels(partner,channel,profile,voice,binding,revision)
        VALUES(?,?,?,?,?,1) ON CONFLICT(partner,channel) DO UPDATE SET
        profile=excluded.profile,voice=excluded.voice,binding=excluded.binding,revision=revision+1`)
        .run(partner,channel,profileId,voice,digest??null)
    })
    const token=partner+'/'+channel
    if(digest)this.enabled.set(token,digest)
    else this.enabled.delete(token)
  }
  active(partner:string,channel:AudioChannel) {
    // Discovery runs on every chat turn. A saved but disabled assignment
    // requires no DB or credential access, even if another channel is active.
    const token=partner+'/'+channel
    if(!this.enabled.has(token))return
    const row=this.row(partner,channel)
    if(!row?.binding) {
      this.enabled.delete(token)
      return
    }
    const connection=this.channels.get(partner,channel)
    if(!connection?.enabled || binding(connection)!==row.binding)return
    const profile=this.profile(partner,String(row.profile))
    if(!profile || profile.missingKey)return
    // Recheck all grants in one statement without loading scripts, endpoints
    // or provider templates repeatedly during synthesis and channel upload.
    const live=this.db.prepare(`SELECT 1 FROM companion_tts_channels t
      JOIN companion_channels c ON c.partner=t.partner AND c.platform=t.channel
      JOIN companion_tts_profiles p ON p.partner=t.partner AND p.id=t.profile
      WHERE t.partner=? AND t.channel=? AND t.revision=? AND t.binding=?
        AND json_extract(c.config,'$.enabled')=1 AND json_extract(c.config,'$.version')=?
        AND json_extract(p.profile,'$.updatedAt')=?`)
    return {profile,voice:String(row.voice)||profile.voice,
      current:()=>!!live.get(partner,channel,Number(row.revision),String(row.binding),connection.version,profile.updatedAt)}
  }
  connection(partner:string,channel:AudioChannel) {
    return this.channels.get(partner,channel)
  }
  // Claim before calling a billable service or delivering audio. Persist only
  // a digest and the transport receipt, never the script, audio or route.
  claim(partner:string,id:string,status:'generating'|'sending'):Receipt|undefined {
    this.init()
    const now=Date.now()
    if(now>=this.nextCleanup) {
      this.db.prepare('DELETE FROM companion_tts_receipts WHERE at<?').run(now-7*86400_000)
      this.nextCleanup=now+86400_000
    }
    const inserted=this.db.prepare(`INSERT OR IGNORE INTO companion_tts_receipts(partner,id,at,status)
      VALUES(?,?,?,?)`).run(partner,id,now,status)
    if(inserted.changes)return
    const row=this.db.prepare('SELECT status,message FROM companion_tts_receipts WHERE partner=? AND id=?').get(partner,id)
    if(!row)throw changed()
    return {status:row.status as Status,...(row.message && {messageId:String(row.message)})}
  }
  record(partner:string,id:string,status:Status,messageId?:string) {
    const result=this.db.prepare('UPDATE companion_tts_receipts SET status=?,message=? WHERE partner=? AND id=?')
      .run(status,messageId??null,partner,id)
    if(!result.changes)throw changed()
  }
}
