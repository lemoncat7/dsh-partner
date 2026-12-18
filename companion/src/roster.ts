import { groupCharacter } from './group-character.js'
import { platforms } from './channel-adapters/definition.js'
import { AttentionProfiles } from './attention-profile.js'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { httpError } from './http.js'
import { Activities, type ActivityJob, type ActivityResult } from './activity.js'
import type { NotificationOption, NotificationTarget } from './channel-notify.js'
import type { Receipt } from './activity-notifications.js'
import { qqSources } from './activity-qq.js'
import { whenAwake } from './life.js'
import { Minds, type BrainResult, type Reflection } from './mind.js'
import type { ObservedTurn } from './turn-observer.js'
import { identityFields, roleDescription, type Lore } from './identity.js'
import { replyInstructions } from './reply-style.js'
import { ChannelStore, type Connection } from './channel-store.js'
import { TtsStore } from './tts/store.js'
import { BilibiliStore, idleActions } from './bilibili/store.js'
import { PrivateContinuity } from './private-continuity.js'
import { Rooms } from './rooms.js'
import type { CareLetter } from './life.js'
import { groupCheck } from './memory.js'
import { ownerAudience, type OwnerBinding, type ChannelDelivery } from './account-memory.js'
import { isPartnerId, isUpload, maxImageBytes, type Entry, type Preferences, type Snapshot } from './shared-state.js'

type Binding = { zone:string; id: string; name:string; text: string; chat: string; replyInstructions: string|undefined; lore: Lore[] }
type Fields = Record<string, unknown>
interface Row {
  entry: string
  prefs: string
  version: number
  session: string | null
  ready: number
}
const groups = ['female', 'male', 'child', 'boy', 'girl']

function record(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, '伙伴资料格式无效。')
  return value as Fields
}
export function partnerId(value: unknown): string {
  if (!isPartnerId(value)) throw httpError(400, '伙伴编号无效。')
  return value
}

function entryFor(input: unknown): Entry {
  const raw = record(input)
  const id = partnerId(raw.id)
  if (
    !groups.includes(String(raw.group)) ||
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.length > 20
  )
    throw httpError(400, '伙伴的分组或名字无效。')
  const entry: Entry = { id, group: raw.group as Entry['group'], name: raw.name.trim() }
  if (typeof raw.role === 'string') entry.role = raw.role.slice(0, 32)
  if (typeof raw.bio === 'string') entry.bio = raw.bio.slice(0, 180)
  if (raw.appearance === 'upload') {
    if (!isUpload(raw.portrait)) throw httpError(400, '上传卡面编号无效。')
    entry.appearance = 'upload'
    entry.portrait = raw.portrait
    entry.cutout = raw.cutout === true
  } else {
    entry.appearance = 'random'
    if (raw.portrait !== undefined) {
      const match = /^(male|female|boy|girl)-(\d\d)$/.exec(String(raw.portrait))
      const children = ['boy', 'girl']
      if (
        !match ||
        (entry.group === 'child' ? !children.includes(match[1]!) : match[1] !== entry.group) ||
        Number(match[2]) < 1 ||
        Number(match[2]) > (children.includes(match[1]!) ? 10 : 20)
      )
        throw httpError(400, '随机卡面编号无效。')
      entry.portrait = String(raw.portrait)
    }
    entry.cutout = true
  }
  if (
    id.startsWith('new-review-') &&
    Number.isInteger(raw.reviewLevel) &&
    Number(raw.reviewLevel) >= 1 &&
    Number(raw.reviewLevel) <= 5
  )
    entry.reviewLevel = Number(raw.reviewLevel)
  return entry
}

// Older files may still contain two drafts and a precedence flag. Project
// those to the active profile without writing on startup or on a GET.
function readPreferences(raw: string): Preferences {
  const prefs = JSON.parse(raw)
  if (prefs.identity && ('corePersona' in prefs.identity || 'documentFirst' in prefs.identity))
    prefs.identity = identityFields(prefs.identity)
  return prefs
}
const storedIdentity = (raw:string) => readPreferences(raw).identity as ReturnType<typeof identityFields> | undefined

function settings(value: unknown): Preferences {
  const raw = record(value),
    result: Preferences = {}
  if (typeof raw.mood === 'boolean') result.mood = raw.mood
  if (['review', 'automatic', 'paused'].includes(String(raw.memoryMode))) result.memoryMode = raw.memoryMode
  if (['violet', 'blue', 'olive'].includes(String(raw.spaceTheme))) result.spaceTheme = raw.spaceTheme
  if (raw.identity !== undefined) result.identity = identityFields(record(raw.identity))
  if (raw.corrections)
    result.corrections = Object.fromEntries(
      Object.entries(record(raw.corrections))
        .filter(([key, text]) => /^[a-zA-Z0-9-]{1,80}$/.test(key) && typeof text === 'string')
        .map(([key, text]) => [key, (text as string).slice(0, 240)])
    )
  if (raw.channels) {
    const channels = record(raw.channels)
    result.channels = Object.fromEntries(
      platforms
        .filter((k) => channels[k])
        .map((k) => {
          const channel = record(channels[k])
          if (
            !['指定联系人', '指定工作空间'].includes(String(channel.scope)) ||
            !['独立会话', '延续主会话'].includes(String(channel.continuity))
          )
            throw httpError(400, '渠道配置无效。')
          return [k, { scope: channel.scope, continuity: channel.continuity }]
        })
    )
  }
  return result
}

function mergePrefs(base: Preferences, changes: Preferences): Preferences {
  const result = { ...base, ...changes }
  for (const key of ['channels', 'corrections', 'identity']) {
    if (base[key] && changes[key]) result[key] = { ...record(base[key]), ...record(changes[key]) }
  }
  return result
}

function imageBytes(value: unknown, label='卡面'): { bytes: Buffer; mime: string } {
  if (typeof value !== 'string' || value.length > Math.ceil(maxImageBytes / 3) * 4)
    throw httpError(413, label+'文件过大。')
  const bytes = Buffer.from(value, 'base64')
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if ((!webp && !png) || bytes.length > maxImageBytes) throw httpError(400, label+'图片无效。')
  return { bytes, mime: webp ? 'image/webp' : 'image/png' }
}

export class Roster {
  private readonly db: DatabaseSync
  private identities: Map<string, Omit<Binding,'zone'> | null>
  private readonly minds: Minds
  private readonly activities: Activities
  notificationOptions?:(id:string)=>NotificationOption[]
  private readonly sources=new Map<string,ReturnType<typeof qqSources>>()
  private idleChanged: (()=>void) | undefined
  private readonly channelProfiles = new Map<string,{ entry:Entry; identity:ReturnType<typeof identityFields>; version:number }>()
  private readonly ownerPhotos: Set<string>
  private readonly publish: Array<() => void> = []
  private readonly continuity: PrivateContinuity
  private readonly windows=new WeakMap<()=>boolean,Connection>()
  readonly channels: ChannelStore
  readonly tts: TtsStore
  readonly bilibili: BilibiliStore
  readonly attention: AttentionProfiles
  readonly rooms: Rooms
  readonly database: string
  readonly listeners = new Set<(revision: number, source: string) => void>()

  publicGuidance?:()=>Promise<string>
  publicState?:import('./anima-runtime.js').AnimaRuntime['publicState']
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS partners (id TEXT PRIMARY KEY, position INTEGER NOT NULL, entry TEXT NOT NULL, prefs TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, session TEXT, ready INTEGER NOT NULL DEFAULT 0, portrait TEXT);
      CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS companion_owner_photos (partner TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS retired (id TEXT PRIMARY KEY);
    `)
    let meta = this.db.prepare('SELECT id FROM meta WHERE singleton=1').get()
    if (!meta) {
      this.db.prepare('INSERT OR IGNORE INTO meta VALUES(1,?,0)').run(randomUUID())
      meta = this.db.prepare('SELECT id FROM meta WHERE singleton=1').get()
    }
    this.minds = new Minds(this.db)
    this.attention = new AttentionProfiles(this.db)
    // The presence flag is enough for chat and the editor. Only an explicit
    // owner preview or generation request may read the photo itself.
    this.ownerPhotos = new Set(this.db.prepare('SELECT partner FROM companion_owner_photos').all().map(row=>String(row.partner)))
    this.channels = new ChannelStore(this.db,(id,channel,c)=>{
      this.tts.channelChanged(id,channel,c)
      this.continuity.connection(id,channel,c)
      this.rooms.groups.connection(id,channel,c)
      if (channel==='qq') {
        this.sources.set(id,qqSources(c))
        this.idleChanged?.()
      }
    })
    this.tts=new TtsStore(this.db,this.channels)
    this.bilibili=new BilibiliStore(this.db)
    const connections=this.channels.list()
    this.continuity = new PrivateContinuity(this.db,connections)
    this.database = String(meta!.id)
    this.identities = this.loadIdentities()
    for (const c of connections) if (c.channel==='qq') this.sources.set(c.partner,qqSources(c))
    this.activities = new Activities(this.db,id=>({
      rolePaused:this.profileFor(id)?.identity.enabled===false,
      memory:this.capabilities(id).memory,
      bili:idleActions(this.bilibili.get(id)),
      qq:this.sources.get(id)??qqSources(undefined),
    }),id=>this.notificationOptions?.(id)??[])
    const shared = new WeakMap<object,ReturnType<Minds['roomNotes']> & { mind:number; persona:string }>()
    this.rooms = new Rooms(this.db, member => {
      const profile=this.profileFor(member.id)
      if(!profile)return
      const {identity,version}=profile
      if (identity.enabled===false) return
      const now=Date.now(), mind=this.mindVersion(member.id)
      let safe=shared.get(identity)
      if (!safe || safe.mind!==mind || now>=safe.until) {
        const {persona}=groupCharacter(identity)
        safe={mind,persona,...this.minds.roomNotes(member.id,now,identity)}
        shared.set(identity,safe)
      }
      const mood=this.publicMood(member.id)
      return {...member,...(mood&&{mood}),zone:this.minds.zone(member.id),version:version+':'+mind+':'+safe.notes.length,persona:safe.persona,
        ...(identity.wakeAliases?.length && {wakeAliases:identity.wakeAliases}),
        ...(identity.segmentedReplies && {segmentedReplies:true}),
        memory:this.minds.capabilities(member.id).memory,notes:safe.notes}
    },connections)
  }
  close(): void {
    this.identities.clear()
    this.channelProfiles.clear()
    this.continuity.close()
    this.minds.clear()
    this.activities.clear()
    this.db.close()
  }
  // Rebuild only on committed roster edits. A model request never reads SQLite.
  private loadIdentities(): Map<string, Omit<Binding,'zone'> | null> {
    const result = new Map<string, Omit<Binding,'zone'> | null>()
    const rows = this.db.prepare('SELECT session,entry,prefs FROM partners WHERE ready=1 AND session IS NOT NULL')
    for (const row of rows.iterate()) {
      const session = String(row.session)
      // Historical browser imports may have linked two cards to one session.
      // An ambiguous link cannot be used for either profile.
      const entry: Entry = JSON.parse(String(row.entry))
      const profile = storedIdentity(String(row.prefs))
      result.set(session, result.has(session) ? null :
        { id: entry.id, name: entry.name, text: roleDescription(entry, profile), chat:roleDescription(entry,profile,false),
          replyInstructions:replyInstructions(profile),lore: profile?.lore ?? [] })
    }
    return result
  }
  binding(session: string): Binding | undefined {
    const value = this.identities.get(session)
    return value?.text ? {...value,zone:this.minds.zone(value.id)} : undefined
  }
  private activityContext(id:string,input:string,now:number) {
    return this.minds.capabilities(id).memory?this.activities.context(id,input,this.minds.zone(id),now,this.minds.automatic(id)):''
  }
  context(id:string,input:string,brainTone?:string) {
    const now=Date.now()
    return [this.minds.context(id,input,now,brainTone),this.activityContext(id,input,now)].filter(Boolean).join('\n')
  }
  brainProfile(id:string,input='') {
    const now=Date.now()
    const profile=this.minds.brainProfile(id,now)
    if (!profile) return
    if (input) profile.life=[profile.life,this.activityContext(id,input,now)].filter(Boolean).join('\n')
    return {...profile,activities:input?this.activities.observations(id,profile.zone,now):[]}
  }
  mindVersion(id: string) { return this.minds.version(id) }
  automaticMemory(id:string) {
    const profile=this.minds.automatic(id) && this.profileFor(id)
    return !!profile && profile.identity.enabled!==false
  }
  journalIds() {
    return this.db.prepare('SELECT id FROM partners').all().map(row=>String(row.id)).filter(id=>this.automaticMemory(id))
  }
  journalChanged(id:string,source:string) {
    this.require(id)
    this.transaction(source,()=>{
      this.continuity.clear(id)
      this.publish.push(this.minds.persist(id,this.minds.touch(id)))
    })
  }
  // Only for a server-side transport after its normal contact/group checks.
  // The HTTP endpoints and assistant tools cannot choose an account or group.
  accountNotes(id:string, binding:OwnerBinding | undefined, delivery:ChannelDelivery) {
    return this.accountContext(id,binding,delivery,'').notes
  }
  accountContext(id:string, binding:OwnerBinding | undefined, delivery:ChannelDelivery, prompt:string) {
    const audience = ownerAudience(this.database,id,binding,delivery)
    if (!audience || (!this.channelProfiles.has(id) && !this.row(id))) return {notes:[]}
    const {identity}=this.channelProfile(id)
    if (identity.enabled===false) return {notes:[]}
    const now=Date.now()
    return {notes:this.minds.accountNotes(id,audience,now,identity),
      ...(audience==='direct' && prompt && {tone:this.minds.directTone(id,prompt,now)})}
  }
  private profileFor(id:string) {
    let profile=this.channelProfiles.get(id)
    if (!profile) {
      const row=this.row(id)
      if (!row) return
      const identity=identityFields((readPreferences(row.prefs).identity ?? {}) as Fields)
      profile={entry:JSON.parse(row.entry),identity,version:row.version}
      this.channelProfiles.set(id,profile)
    }
    return profile
  }
  publicMood(id:string) { return this.minds.publicMood(id) }
  groupExpression(id:string) { return this.minds.groupExpression(id) }
  channelProfile(id:string) {
    const profile=this.profileFor(id)
    if (!profile) throw httpError(409,'这位伙伴已被删除，请关闭弹窗查看最新名册。')
    return {...profile,policyEpoch:this.minds.policyEpoch(id),zone:this.minds.zone(id),mind:this.minds.version(id),memory:this.minds.capabilities(id).memory,automatic:this.minds.automatic(id)}
  }
  privateHistory(c:Connection,binding:OwnerBinding,delivery:ChannelDelivery) {
    if (ownerAudience(this.database,c.partner,binding,delivery)!=='direct' ||
        c.channel!==delivery.channel || c.accountId!==delivery.connectionId || c.senderId!==delivery.senderId) return
    const profile=this.channelProfile(c.partner)
    if (!profile.memory || profile.identity.enabled===false) return
    const window=this.continuity.direct(c)
    if (window) this.windows.set(window.valid,c)
    return window
  }
  nativeWindow(session:string) {
    const id=this.binding(session)?.id
    if (id && this.capabilities(id).memory) return this.continuity.native(id)
  }
  privateWindows(body:Fields) {
    const id=partnerId(body.id)
    this.require(id)
    return this.continuity.manage(id,body)
  }
  rememberDelivery(id:string, binding:OwnerBinding, delivery:ChannelDelivery, prompt:string,
    receipt?:{reply:string;valid:()=>boolean},receivedAt=Date.now()) {
    const audience=ownerAudience(this.database,id,binding,delivery)
    if (!audience || this.channelProfile(id).identity.enabled===false) return
    if (receipt && audience==='direct' && this.capabilities(id).memory) {
      const c=this.windows.get(receipt.valid)
      this.windows.delete(receipt.valid)
      if (c && c.partner===id && c.channel===delivery.channel && c.accountId===delivery.connectionId &&
          c.senderId===delivery.senderId) this.continuity.delivered(id,c.channel,prompt,receipt)
    }
    const now=Date.now()
    this.remember(id,this.minds.channelTurn(id,audience,prompt,now),audience==='direct'?prompt:'',Math.min(now,receivedAt),true)
  }
  capabilities(id: string) { return this.minds.capabilities(id) }
  complete(t: ObservedTurn, hint?: Reflection, brain?: BrainResult) {
    const profile = this.binding(t.sessionId)
    if (!profile) return
    if (brain?.assessment.replayed) return
    this.remember(profile.id,this.minds.turn(profile.id,t,hint,brain),t.prompt,Math.min(t.receivedAt??t.at,t.at))
  }
  private remember(id:string,next:ReturnType<Minds['turn']>,prompt:string,at:number,direct=false) {
    const observation=prompt && this.minds.capabilities(id).memory && this.activities.observation(id,prompt,at,direct)
    if (!next && !observation) return
    this.transaction('',()=>{
      if (next) this.publish.push(this.minds.persist(id,next))
      if (observation) this.publish.push(observation())
    })
  }
  nextLetter(now=Date.now()) {
    let first
    for (const job of this.minds.letters(now)) {
      const profile=this.profileFor(job.id)
      if (profile && profile.identity.enabled!==false && (!first || job.at<first.at)) first={...job,...profile}
    }
    return first
  }
  letterActive(id:string,letter:CareLetter,version:number) {
    const profile=this.profileFor(id)
    return profile?.version===version && profile.identity.enabled!==false && this.minds.letterActive(id,letter,Date.now())
  }
  replaceLetter(id:string,from:CareLetter,to:CareLetter) {
    const next=this.minds.replaceLetter(id,from,to)
    if (!next) return false
    return this.transaction('letter',()=>{
      // The claim must be durable before a billable request can be sent.
      const row=this.db.prepare('SELECT state FROM companion_state WHERE partner=?').get(id)
      if (!row || JSON.parse(String(row.state)).version!==next.version) return false
      this.publish.push(this.minds.persist(id,next))
      return true
    })
  }
  interacting(session:string,busy:boolean) {
    const id=this.identities.get(session)?.id
    if (id && this.activities.touch(id,session,busy,Date.now())) this.idleChanged?.()
  }
  privateInteraction(id:string) {
    const token=Symbol()
    if (this.activities.touch(id,token,true,Date.now())) this.idleChanged?.()
    return ()=>{if (this.activities.touch(id,token,false,Date.now())) this.idleChanged?.()}
  }
  onIdleChange(fn:()=>void) {
    this.idleChanged=fn
    return ()=>{if (this.idleChanged===fn) this.idleChanged=undefined}
  }
  nextActivity(now=Date.now(),skip?:ReadonlySet<string>) {
    let next:ActivityJob|undefined
    for (const id of this.activities.ids()) {
      if (skip?.has(id)) continue
      const job=this.activities.next(id,this.minds.routine(id),now)
      if (!job || (next && job.at>=next.at)) continue
      const profile=this.profileFor(id)
      if (profile && profile.identity.enabled!==false) next=job
    }
    return next
  }
  claimActivity(job:ActivityJob,now:number) {
    if (job.interrupted) return this.activities.token(job)
    const token=randomUUID()
    this.transaction('activity',()=>this.publish.push(this.activities.claim(job,token,now)))
    return token
  }
  runningActivity(job:ActivityJob,token:string,now=Date.now()) {
    const {id}=job
    const item=this.activities.running(job,token)
    if (!item || whenAwake(this.minds.routine(id),now)!==now) return
    const profile=this.profileFor(id)
    if (!profile || profile.identity.enabled===false) return
    return {...item,...profile,mind:this.minds.version(id),zone:this.minds.zone(id)}
  }
  finishActivity(job:ActivityJob,token:string,result:ActivityResult,now=Date.now()) {
    const before=this.activities.latest(job.id)
    this.transaction('activity',()=>{
      const saved=this.activities.finish(job,token,result,now)
      if (saved) this.publish.push(saved)
    })
    const after=this.activities.latest(job.id)
    if (after && after!==before) return this.activities.outbound(job.id,after)
  }
  canDeliver(id:string,entry:string,session:string) {
    const now=Date.now()
    return this.binding(session)?.id===id && !!this.activities.delivery(id,entry) &&
      whenAwake(this.minds.routine(id),now)===now
  }
  canNotify(id:string,entry:string,target:NotificationTarget) {
    const now=Date.now()
    return this.activities.canNotify(id,entry,target) && whenAwake(this.minds.routine(id),now)===now
  }
  delivered(id:string,entry:string,sent=true,receipts:Receipt[]=[]) {
    this.transaction('activity',()=>{
      const saved=this.activities.delivered(id,entry,sent,receipts)
      if (saved) this.publish.push(saved)
    })
  }
  mind(id:string,available?:(session:string)=>boolean) {
    const row=this.require(id)
    const identity=storedIdentity(row.prefs)
    const now=Date.now()
    const detail=this.minds.details(id,now,row.ready && row.session || undefined,identity)
    const linked=!!row.ready && !!row.session && this.identities.get(row.session)?.id===id && (available?.(row.session)??true)
    return {...detail,summary:{...detail.summary,...this.activities.summary(id)},
      activity:this.activities.view(id,this.minds.routine(id),linked,now)}
  }
  private checkLink(session: string): void {
    if (this.identities.get(session) === null) throw httpError(409, '这段会话关联了多个伙伴，暂时无法使用。')
  }
  get revision(): number {
    return Number(this.db.prepare('SELECT revision FROM meta').get()!.revision)
  }
  private row(id: string): Row | undefined {
    return this.db
      .prepare('SELECT entry,prefs,version,session,ready FROM partners WHERE id=?')
      .get(id) as unknown as Row | undefined
  }
  private require(id: string): Row {
    const row = this.row(id)
    if (!row) throw httpError(409, '这位伙伴已被删除，请关闭弹窗查看最新名册。')
    return row
  }
  snapshot(): Snapshot {
    const state: Snapshot = {
      database: this.database,
      revision: this.revision,
      first: null,
      created: [],
      preferences: {},
      links: [],
      missingUploads: [],
    }
    const rows = this.db
      .prepare(
        'SELECT id,entry,prefs,version,ready,portrait,EXISTS(SELECT 1 FROM images WHERE images.id=partners.portrait) AS hasImage FROM partners ORDER BY position,id'
      )
      .all()
    for (const row of rows) {
      const id = String(row.id)
      state.created.push({ ...JSON.parse(String(row.entry)), version: Number(row.version), mind: {...this.minds.summary(id),...this.activities.summary(id)} })
      state.preferences[id] = readPreferences(String(row.prefs))
      if (this.hasOwnerPhoto(id)) state.preferences[id].hasOwnerPhoto = true
      if (row.ready) state.links.push(id)
      if (isUpload(row.portrait) && !row.hasImage) state.missingUploads.push(row.portrait)
    }
    state.first = state.created[0]?.id ?? null
    return state
  }
  image(id: string) {
    if (!isUpload(id)) throw httpError(400, '卡面编号无效。')
    const row = this.db.prepare('SELECT bytes,mime FROM images WHERE id=?').get(id)
    if (!row) throw httpError(404, '服务器还没有收到这张卡面，请在原浏览器打开同伴或重新上传。')
    return { bytes: row.bytes as Uint8Array, mime: String(row.mime) }
  }
  hasOwnerPhoto(id: string): boolean { return this.ownerPhotos.has(id) }
  ownerPhoto(id: string) {
    const row = this.db.prepare('SELECT bytes,mime FROM companion_owner_photos WHERE partner=?').get(partnerId(id))
    if (!row) throw httpError(404, '请先在「名字与卡面」里上传本人的参考照。')
    return { bytes: row.bytes as Uint8Array, mime: String(row.mime) }
  }
  private transaction<T>(source: string, work: () => T, refreshIdentities = false): T {
    this.publish.length = 0
    this.db.exec('BEGIN IMMEDIATE')
    let value: T, revision: number | undefined
    try {
      const count = () => this.db.prepare('SELECT total_changes() AS n').get()!.n
      const before = count()
      value = work()
      if (count() !== before) {
        this.db.exec('UPDATE meta SET revision=revision+1')
        revision = this.revision
      }
      const updated = refreshIdentities && revision !== undefined ? this.loadIdentities() : undefined
      this.db.exec('COMMIT')
      this.publishMind()
      if (updated) {
        this.identities = updated
        this.channelProfiles.clear()
        this.rooms.groups.invalidate()
      }
    } catch (error) {
      this.publish.length = 0
      this.db.exec('ROLLBACK')
      throw error
    }
    if (revision !== undefined) for (const listener of this.listeners) listener(revision, source)
    return value
  }
  private publishMind(): void {
    for (const apply of this.publish) apply()
    this.publish.length = 0
  }
  private prune(previous: unknown): void {
    if (isUpload(previous))
      this.db
        .prepare('DELETE FROM images WHERE id=? AND NOT EXISTS (SELECT 1 FROM partners WHERE portrait=?)')
        .run(previous, previous)
  }
  private saveEntry(body: Fields, importing: boolean): { version: number; missing?: boolean } {
    const entry = entryFor(body.entry)
    const image = body.image === undefined ? undefined : imageBytes(body.image)
    const id = entry.id
    if (this.db.prepare('SELECT 1 FROM retired WHERE id=?').get(id)) {
      if (importing) return { version: 0 }
      throw httpError(409, '这位伙伴已被删除。')
    }
    const row = this.row(id)
    const prev: Entry | undefined = row && JSON.parse(row.entry)
    // A missing field preserves the existing photo. Absolute ownership is
    // determined by this partner ID, never by a client-supplied image ID.
    const photo=importing || body.ownerPhoto===undefined ? undefined :
      body.ownerPhoto===null ? null : imageBytes(body.ownerPhoto,'本人参考照')
    const photoChanged=photo===undefined ? false : photo===null ? this.hasOwnerPhoto(id) :
      !this.db.prepare('SELECT 1 FROM companion_owner_photos WHERE partner=? AND bytes=?').get(id,photo.bytes)
    const prefs: Preferences = row ? readPreferences(row.prefs) : {}
    const nextPrefs = importing
      ? mergePrefs(settings(body.preferences ?? {}), prefs)
      : body.identity !== undefined
        ? mergePrefs(prefs, settings({ identity: body.identity }))
        : prefs
    const data = JSON.stringify(entry),
      opts = JSON.stringify(nextPrefs)
    // The editor posts only changed fields. Check the merged values, including
    // a private address edited after the public call names were saved.
    const identity = nextPrefs.identity as ReturnType<typeof identityFields> | undefined
    if (identity?.wakeAliases?.length) {
      const allowed=groupCheck(identity)
      if (identity.wakeAliases.some(name=>!allowed(name,'fact')))
        throw httpError(400, '唤醒外号用于群聊，请勿填写专属称呼、私人关系或敏感内容。')
    }
    if (!importing) {
      const identical = row?.entry === data && row.prefs === opts && !photoChanged
      // A lost HTTP response can be retried with the same partner and portrait.
      const conflict = body.creating ? row && !identical : !row || (row.version !== body.version && !identical)
      if (conflict) throw httpError(409, '伙伴资料已在另一处更改。请关闭编辑框，再打开查看最新资料。')
      if (identity?.groupPersona && identity.groupPersona !== (prefs.identity as typeof identity)?.groupPersona &&
          !groupCheck(identity)(identity.groupPersona, 'fact'))
        throw httpError(400, '群聊人设可能含有专属称呼、私人关系或敏感内容，请只写适合公开的性格和语气。')
    }
    // An imported browser only fills a missing portrait for its own matching card.
    const portrait = importing && prev ? prev.portrait : entry.portrait
    const canSupply = image && isUpload(portrait) && portrait === entry.portrait
    if (image && !canSupply && !importing) throw httpError(400, '卡面与图片不匹配。')
    if (canSupply) {
      const existing = this.db.prepare('SELECT bytes FROM images WHERE id=?').get(portrait)
      if (!existing) this.db.prepare('INSERT INTO images VALUES(?,?,?)').run(portrait, image.mime, image.bytes)
      else if (!Buffer.from(existing.bytes as Uint8Array).equals(image.bytes))
        throw httpError(409, '相同卡面编号已关联另一张图片。')
    }
    const missing = isUpload(portrait) && !this.db.prepare('SELECT 1 FROM images WHERE id=?').get(portrait)
    if (missing && !importing && prev?.portrait !== portrait) throw httpError(400, '请重新选择需要上传的卡面。')
    if (!row) {
      this.db
        .prepare(
          'INSERT INTO partners(id,position,entry,prefs,portrait) VALUES(?,(SELECT COALESCE(MAX(position),0)+1 FROM partners),?,?,?)'
        )
        .run(id, data, opts, portrait ?? null)
      if (!importing && body.seed !== undefined)
        this.publish.push(this.minds.persist(id, this.minds.seed(record(body.seed))))
      else if (!importing && body.memoryMode==='paused')
        this.publish.push(this.minds.persist(id,this.minds.configure(id,{memoryMode:'paused'})))
    } else if (!importing && (row.entry !== data || row.prefs !== opts || photoChanged)) {
      this.db
        .prepare('UPDATE partners SET entry=?,prefs=?,portrait=?,version=version+1 WHERE id=?')
        .run(data, opts, portrait ?? null, id)
      if (prev?.portrait !== portrait) this.prune(prev?.portrait)
    } else if (importing && opts !== row.prefs)
      this.db.prepare('UPDATE partners SET prefs=?,version=version+1 WHERE id=?').run(opts, id)
    if (photoChanged) {
      if (photo) this.db.prepare('INSERT OR REPLACE INTO companion_owner_photos VALUES(?,?,?)').run(id,photo.mime,photo.bytes)
      else this.db.prepare('DELETE FROM companion_owner_photos WHERE partner=?').run(id)
      this.publish.push(()=>{ if (photo) this.ownerPhotos.add(id); else this.ownerPhotos.delete(id) })
    }
    if (importing && (nextPrefs.mood !== undefined || nextPrefs.memoryMode !== undefined)) {
      const next = this.minds.configure(id, nextPrefs, true)
      if (next) this.publish.push(this.minds.persist(id, next))
    }
    if (
      importing &&
      !row?.session &&
      typeof body.session === 'string' &&
      /^[a-zA-Z0-9_-]{1,160}$/.test(body.session) &&
      !this.rooms.reserved(body.session) &&
      !this.db.prepare('SELECT 1 FROM partners WHERE session=?').get(body.session)
    )
      this.db.prepare('UPDATE partners SET session=?,ready=1 WHERE id=?').run(body.session, id)
    if (storedIdentity(opts)?.enabled===false || (importing && nextPrefs.memoryMode==='paused'))
      this.continuity.clear(id)
    return { version: this.require(id).version, ...(missing ? { missing: true } : {}) }
  }
  change(action: string, body: Fields, source: string): object {
    if (action === 'save') return this.transaction(source, () => this.saveEntry(body, false), true)
    if (action === 'import') {
      const rows = Array.isArray(body.rows) ? body.rows : [body]
      if (rows.length > 128) throw httpError(400, '一次最多可导入 128 位伙伴。')
      return this.transaction(source, () => {
        for (const item of rows) this.saveEntry(record(item), true)
        return {}
      }, true)
    }
    const id = partnerId(body.id)
    if (action === 'mind') {
      const row = this.require(id)
      const identity=storedIdentity(row.prefs)
      if (body.op==='activity') {
        this.transaction(source,()=>{
          const saved=this.activities.edit(id,body,Date.now())
          if (saved) this.publish.push(saved)
        })
        return this.mind(id)
      }
      if ((body.letter==='send' || body.letter==='retry') && identity?.enabled===false)
        throw httpError(409,'请先启用角色再安排留言。')
      const next = this.minds.edit(id, body, Date.now(), identity)
      if (next) this.transaction(source, () => {
        this.publish.push(this.minds.persist(id, next))
        if (body.op==='policy' || body.op==='edit' || body.op==='remove') this.continuity.clear(id)
        if (body.op !== 'policy' && body.op !== 'emotion') return
        const prefs = JSON.parse(row.prefs)
        if (prefs.memoryMode === undefined && prefs.mood === undefined) return
        if (prefs.memoryMode !== undefined) prefs.memoryMode = next.policy
        if (prefs.mood !== undefined) prefs.mood = next.enabled
        this.db.prepare('UPDATE partners SET prefs=? WHERE id=?').run(JSON.stringify(prefs), id)
      })
      return this.mind(id)
    }
    return this.transaction(source, () => {
      if (action === 'remove') {
        const row = this.row(id)
        if (row) {
          this.db.prepare('DELETE FROM partners WHERE id=?').run(id)
          this.db.prepare('INSERT OR IGNORE INTO retired VALUES(?)').run(id)
          this.prune(JSON.parse(row.entry).portrait)
          this.db.prepare('DELETE FROM companion_owner_photos WHERE partner=?').run(id)
          this.publish.push(()=>{this.ownerPhotos.delete(id);this.attention.forget(id)})
          this.continuity.clear(id,true)
          this.publish.push(this.minds.persist(id, undefined),this.activities.remove(id),this.bilibili.remove(id))
        }
      } else if (action === 'preferences') {
        const row = this.require(id)
        if (record(body.changes).identity !== undefined) throw httpError(400, '请通过伙伴资料保存角色设定。')
        const changes = settings(body.changes)
        const next = this.minds.configure(id, changes)
        if (next?.policy==='paused') this.continuity.clear(id)
        if (next) this.publish.push(this.minds.persist(id, next))
        const prefs = JSON.stringify(mergePrefs(JSON.parse(row.prefs), changes))
        if (prefs !== row.prefs) this.db.prepare('UPDATE partners SET prefs=? WHERE id=?').run(prefs, id)
      } else if (action === 'pin') {
        this.require(id)
        this.db
          .prepare(
            'UPDATE partners SET position=(SELECT MIN(position)-1 FROM partners) WHERE id=? AND position>(SELECT MIN(position) FROM partners)'
          )
          .run(id)
      } else throw httpError(404, '未知的同伴操作。')
      return {}
    }, action === 'remove' || action === 'pin')
  }
  linkedSession(id: string): string | undefined {
    const row = this.require(id)
    if (row.session) this.checkLink(row.session)
    return row.ready && row.session ? row.session : undefined
  }
  reserveChat(id: string, source: string, archived: readonly string[] = []) {
    const row = this.require(id)
    const name = (JSON.parse(row.entry) as Entry).name
    if (row.session) {
      this.checkLink(row.session)
      if (!archived.includes(row.session)) return { session: row.session, ready: Boolean(row.ready), name }
    }
    return this.transaction(source, () => {
      const session = randomUUID()
      // Reserve before calling DSH. A retry can finish this same blank
      // session after an interrupted create/rename or a plugin reload.
      const saved = this.db.prepare('UPDATE partners SET session=?,ready=0 WHERE id=? AND session IS ?')
        .run(session, id, row.session)
      if (!saved.changes) throw httpError(409, '会话关联已更改，请重新打开。')
      if (row.session) {
        this.continuity.clear(id)
        const oldSession=row.session
        this.publish.push(()=>{this.activities.touch(id,oldSession,false,Date.now())})
        // Event numbers restart at zero. Long-term memory belongs to the
        // partner, while turn evidence and high-water marks are session-local.
        const mind = this.minds.touch(id)
        if (mind.lastSeq >= 0) this.publish.push(this.minds.persist(id,{...mind,lastSeq:-1}))
      }
      return { session, ready:false, name }
    }, Boolean(row.session))
  }
  finishChat(id: string, session: string, source: string): void {
    this.transaction(source, () => {
      const row = this.require(id)
      if (row.session && row.session !== session) throw httpError(409, '会话关联已更改，请重新打开。')
      if (row.ready) return
      this.db.prepare('UPDATE partners SET session=?,ready=1 WHERE id=?').run(session, id)
    }, true)
  }
}
