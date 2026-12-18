import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { normalizeCharacterCard, roleTextForCard } from '../../src/character/domain.js'
import type { Companion, ChannelSession } from '../../src/domain.js'
import { httpError } from './http.js'
import { identityFields } from './identity.js'
import { canStoreExchange, importedNotes, maxHabits, maxNotes, type Kind } from './memory.js'
import type { Roster } from './roster.js'
import { isPlatform } from './channel-adapters/definition.js'

type Fields = Record<string,unknown>
type Source = { person:Companion; sessions:ChannelSession[]; directory:string }
type Seed = {
  kind:Kind|'style'; text:string; at:number; status:'active'|'pending'
  importance:number; pinned:boolean; expiresAt?:number
}

const signKey = randomBytes(32)
const sha = (value:string) => createHash('sha256').update(value).digest('hex')
const prefix = (id:string) => 'new-legacy-' + sha(id).slice(0,32) + '-'
const normalize = (name:string) => name.normalize('NFKC').toLowerCase().trim()
const validId = (id:unknown):id is string => typeof id==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id)
const missing = (e:unknown) => (e as NodeJS.ErrnoException)?.code==='ENOENT'
const invalid = () => httpError(409,'旧伙伴资料不完整、已发生变化或目录不受支持，请重新读取。')

// Paths come exclusively from the installed DSH workspace and the local
// plugin's verified manifest. No request field is ever a path component.
async function regular(path:string) {
  const info=await lstat(path)
  if (!info.isFile() || info.nlink!==1 || await realpath(path)!==path) throw invalid()
}
async function document(path:string, expected?:string) {
  await regular(path)
  const file=await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const info=await file.stat()
    if (!info.isFile() || info.nlink!==1 || info.size>16*1024*1024) throw invalid()
    const data=await file.readFile('utf8')
    if (expected && sha(data)!==expected) throw invalid()
    const value=JSON.parse(data)
    if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid()
    return value
  } finally { await file.close() }
}
type LegacyState={companions:Companion[];sessions?:ChannelSession[];channels?:unknown}
export async function visitLegacy(workspace:string,selected:string|undefined,signal:AbortSignal,
  visit:(data:LegacyState,root:string,id?:string)=>void,optional=false) {
  if (basename(workspace)!=='dsh-companions') throw httpError(409,'仅支持从同一 DSH 的默认伙伴目录迁入。')
  const base=join(dirname(resolve(workspace)),'partner')
  const config=await document(join(base,'storage-config.json')).catch(e=>{
    if (missing(e)) return undefined
    throw e
  })
  const root=config?.workspaceRoot ?? process.cwd()
  if (root!==process.cwd() && root!==homedir()) throw invalid()
  if (config?.storageVersion===1) {
    const folder=join(base,'storage-v1')
    const marker=await document(join(folder,'migration-owner.json'))
    if (!config.transactionId || marker.transactionId!==config.transactionId) throw invalid()
    const manifest=await document(join(folder,'state.json'))
    const refs=manifest.privateRefs
    if (manifest.version!==1 || !Array.isArray(refs) || refs.length>256) throw invalid()
    const seen=new Set<string>()
    for (const ref of refs) {
      signal.throwIfAborted()
      if (!validId(ref?.id) || seen.has(ref.id) || typeof ref.hash!=='string' || !/^[a-f0-9]{64}$/.test(ref.hash)) throw invalid()
      seen.add(ref.id)
      if (selected && ref.id!==selected) continue
      const file=join(root,'partners',ref.id,'.partner','state',ref.hash+'.json')
      visit(await document(file,ref.hash),root,ref.id)
    }
  } else {
    if (config && config.storageVersion!==0) throw invalid()
    // A missing commit record must never revive stale pre-migration data.
    try { await lstat(join(base,'storage-v1','state.json')); throw invalid() }
    catch (e) { if (!missing(e)) throw e }
    const old=await document(join(base,'state.json')).catch(e=>{
      if (optional && !config && missing(e)) return undefined
      throw e
    })
    if (!old) return
    if (old.schemaVersion!==14) throw invalid()
    visit(old,root)
  }
}

async function readLegacy(workspace:string,selected:string|undefined,signal:AbortSignal) {
  const entries:Array<{id:string;name:string}>=[]
  let row:Source|undefined
  await visitLegacy(workspace,selected,signal,(value,root,id)=>{
    if (!Array.isArray(value.companions) || value.companions.length>(id?1:128)) throw invalid()
    for (const person of value.companions) {
      if (!validId(person.id) || (id && person.id!==id) || typeof person.name!=='string' || !person.name.trim()) throw invalid()
      entries.push({id:person.id,name:person.name})
      if (selected!==person.id) continue
      row={person,directory:join(root,'partners',person.id,id?'.partner':''),
        sessions:(value.sessions??[]).filter(s=>s.companionId===person.id && s.kind==='local')}
    }
  })
  if (new Set(entries.map(e=>e.id)).size!==entries.length) throw invalid()
  return {entries,row}
}

// One startup scan may serve every pending launch. The returned predicate
// retains only ephemeral digests, never an account list, tokens or profiles.
export async function legacyOccupancy(workspace:string|undefined,signal:AbortSignal):
  Promise<(connection:{channel:string;accountId:string})=>boolean> {
  signal.throwIfAborted()
  if (!workspace || basename(workspace)!=='dsh-companions') return ()=>false
  const digest=(channel:string,id:string)=>createHmac('sha256',signKey)
    .update(JSON.stringify(['channel',channel,id])).digest('hex')
  const occupied=new Set<string>()
  try {
    await visitLegacy(workspace,undefined,signal,({channels})=>{
      if (!Array.isArray(channels)) throw invalid()
      for (const entry of channels) {
        if (typeof entry?.enabled!=='boolean') throw invalid()
        if (!entry.enabled) continue
        const channel=entry.platform==null || entry.platform==='weixin'?'wechat':entry.platform
        if (!isPlatform(channel)) continue
        if (typeof entry.accountId!=='string' || !entry.accountId.trim()) throw invalid()
        occupied.add(digest(channel,entry.accountId.trim()))
      }
    },true)
  } catch {
    signal.throwIfAborted()
    throw httpError(409,'暂时无法核对旧「伙伴」的渠道，请检查旧版存储后重试。')
  }
  signal.throwIfAborted()
  return ({channel,accountId})=>occupied.has(digest(channel,accountId))
}

function role(person:Companion,warnings:string[]) {
  // Only the effective identity, never identityDraft, history, tool grants,
  // drawing paths, schedules, or old channel information.
  const card=person.characterCard?.enabled ? normalizeCharacterCard(person.characterCard) : undefined
  const relation=card ? person.relationshipText ?? card.relationship : ''
  const address=relation.match(/^(?:专属称呼|怎么称呼你|称呼我)[：:][ \t]*([^\r\n]{1,40})$/mu)?.[1]?.trim()
  // The old voice may contain private examples. Keep it in the private
  // document instead of granting it a new public role in group chat.
  const core=card && roleTextForCard({...card,greeting:''})
  const roleText=[person.role,person.description,core].filter(Boolean).join('\n\n')
  if (roleText.length>48000) throw httpError(400,'原身份、简介和人物设定合计超过 48000 字，请先精简原设定。')
  if (person.description?.length>180) warnings.push('原简介超过 180 字，全文保留在人物设定中，主页简介留空。')
  if (card?.exclusivePrompt) warnings.push('保留人物正文，独占系统提示和原有工具权限不随副本生效。')
  if (card?.shortVoiceReplies || card?.stickersEnabled || card?.segmentDelay?.enabled)
    warnings.push('保留表达偏好，暂不自动发送语音、图片表情或按原间隔分条发送。')
  const lore=card?.lore.filter(item=>item.content && item.keywords.length)
    .map((item,index)=>({...item,title:item.title || '背景 '+(index+1)}))
  if (card && lore?.length!==card.lore.length) warnings.push('跳过缺少关键词或正文的背景。')
  return identityFields({
    roleText, address, initialRelation:relation, instructions:person.instructions, lore,
    chatStyle:card?.chatStyle, length:card?.length??'adaptive', narration:card?.narration,
    segmentedReplies:card?.segmentedReplies, stickersEnabled:card?.stickersEnabled,
    shortVoiceReplies:card?.shortVoiceReplies,
  })
}

function habits({person:c,sessions}:Source,now:number,warnings:string[]):Seed[] {
  if (!c.habits?.length) return []
  const scope=sessions.length===1?'local:'+sessions[0]!.id:undefined
  const baseline=JSON.stringify([c.name,c.role,c.description,c.instructions,c.characterCard,c.relationshipText])
  const result:Seed[]=[]
  if (scope && c.characterCard?.enabled && (c.idleContact?.habitsEnabled??c.idleContact?.selfRefinement)) {
    for (const item of c.habits.slice().reverse()) {
      const expiresAt=item.updatedAt+30*86400000
      if (item.scope!==scope || item.kind!=='expression' || item.status!=='active' || item.baseline!==baseline ||
        !Number.isSafeInteger(item.updatedAt) || item.updatedAt<=0 || item.updatedAt>now || expiresAt<=now ||
        !item.text?.trim() || item.text.length>120 || !canStoreExchange(item.text) || result.length>=maxHabits) continue
      result.push({kind:'style',text:item.text,at:item.updatedAt,status:'active',importance:10,pinned:false,expiresAt})
    }
  }
  if (c.habits.length>result.length) warnings.push('仅迁入当前主会话生效的表达习惯，已跳过 '+(c.habits.length-result.length)+' 条。')
  return result
}

async function memories(row:Source,now:number,warnings:string[]):Promise<Seed[]> {
  const selected=habits(row,now,warnings)
  const path=join(row.directory,'memory','memory.sqlite')
  const types:Record<string,Kind>={profile:'fact',preference:'preference',relationship:'relationship',event:'event'}
  try {
    await regular(path)
    // Avoid opening SQLite while an old journal or shared-memory file is
    // active. The original plugin uses short-lived connections.
    for (const suffix of ['-wal','-shm','-journal']) {
      try { await lstat(path+suffix); throw invalid() }
      catch (e) { if (!missing(e)) throw e }
    }
    const db=new DatabaseSync(path,{readOnly:true,allowExtension:false})
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
      const id=row.person.id
      // Ignore transcripts, inferred impressions, tasks, other accounts,
      // deleted entries and old evidence. Old locks indicate user curation.
      const notes=db.prepare("SELECT kind,content,updated_at,expires_at,importance FROM memories WHERE companion_id=? AND scope_id=? AND locked=1 AND status='active' AND (expires_at IS NULL OR expires_at>?) AND kind IN ('profile','preference','relationship','event') ORDER BY updated_at DESC,id LIMIT ?")
        .all(id,'@local:owner:'+id,now,maxNotes+1)
      const limit=maxNotes-selected.length
      let skipped=0,pins=0
      for (const n of notes.slice(0,limit)) {
        const text=n.content, at=Number(n.updated_at)
        if (typeof text!=='string' || !text.trim() || text.length>400 || !canStoreExchange(text) ||
            !Number.isSafeInteger(at) || at<=0 || at>now || (n.expires_at!=null&&!Number.isSafeInteger(n.expires_at))) {
          skipped++
          continue
        }
        const importance=Math.max(1,Math.min(10,Math.round((Number(n.importance)||0.8)*10)))
        selected.push({kind:types[String(n.kind)]!,text,at,status:'active',importance,pinned:++pins<=6,
          ...(n.expires_at!=null && {expiresAt:Number(n.expires_at)})})
      }
      if (notes.length>limit) warnings.push('已达到 256 条上限，仅选取最近的记录。')
      if (pins>6) warnings.push('仅固定最近的 6 条记忆。')
      if (skipped) warnings.push('已跳过 '+skipped+' 条敏感、过长或时间无效的记忆。')
    } finally { db.close() }
  } catch (e) {
    if (!missing(e)) warnings.push('旧记忆库忙碌或无法安全读取，本次未包含其中的记忆。可稍后重新预览。')
  }
  const notes=importedNotes(selected,now)
  if (notes.length<selected.length) warnings.push('已跳过重复或过期记录。')
  if (notes.some(n=>n.status==='pending')) warnings.push('与其他条目冲突的记忆将进入待确认。')
  return notes.map(({kind,text,at,status,importance,pinned,style,expiresAt})=>({
    kind:style?'style':kind,text,at,status,importance,pinned,...(expiresAt!==undefined && {expiresAt}),
  }))
}

export async function legacyImport(workspace:string,store:Roster,body:Fields,source:string,signal:AbortSignal) {
  signal.throwIfAborted()
  const op=body.op
  if (op!=='list' && op!=='preview' && op!=='copy') throw httpError(400,'未知的迁入操作。')
  const id=op==='list'?undefined:body.id
  if (op!=='list' && !validId(id)) throw httpError(400,'请选择原伙伴。')
  const {entries,row}=await readLegacy(workspace,typeof id==='string'?id:undefined,signal).catch(e=>{
    signal.throwIfAborted()
    if (missing(e)) throw httpError(404,'未找到完整的旧伙伴资料，请检查本机是否已安装「伙伴」。')
    throw invalid()
  })
  signal.throwIfAborted()
  const conflicts=(oldId:string,name:string)=>{
    const roster=store.snapshot().created,key=prefix(oldId)
    return {duplicate:roster.some(p=>p.id.startsWith(key)),nameTaken:roster.some(p=>normalize(p.name)===normalize(name))}
  }
  if (op==='list') {
    const existing=store.snapshot().created
    const names=new Set(existing.map(p=>normalize(p.name)))
    return {items:entries.map(({id,name})=>{
      const key=prefix(id)
      return {id,name,duplicate:existing.some(p=>p.id.startsWith(key)),nameTaken:names.has(normalize(name))}
    })}
  }
  if (!row) throw httpError(404,'原伙伴已移除，请刷新名册。')
  const person=row.person
  const warnings=['只复制原主会话中已锁定且未过期的常规记忆及有效相处习惯，跳过任务、推测和聊天原文。']
  const identity=role(person,warnings)
  const score=person.affection?.score??0
  const notes=await memories(row,Date.now(),warnings)
  signal.throwIfAborted()
  const policy=person.automation?.memory?.enabled?'review':'paused'
  const {name}=person
  const bio=person.description?.length<=180?person.description:''
  const projection={id:person.id,name,bio,identity,score,policy,notes}
  const token=createHmac('sha256',signKey).update(JSON.stringify([store.database,projection])).digest('hex')
  if (op==='preview') return {...projection,token,warnings,...conflicts(person.id,name)}
  if (body.confirm!==true || body.token!==token || typeof body.withMemory!=='boolean')
    throw httpError(409,'请重新核对预览并确认迁入，原资料可能已更改。')
  const group=body.group,alias=typeof body.name==='string'?body.name.trim():''
  if (!alias || alias.length>20 || !['female','male','child'].includes(String(group)) || typeof group!=='string')
    throw httpError(400,'请填写 1 至 20 字的新名字并选择卡面类型。')
  // No asynchronous boundary between the final conflict check and atomic save.
  const current=conflicts(person.id,alias)
  if (current.duplicate) throw httpError(409,'该伙伴已有迁入副本。')
  if (current.nameTaken) throw httpError(409,'名册中已有同名伙伴，请为新副本改名。')
  const target=prefix(person.id)+randomBytes(8).toString('hex')
  const type=group==='child'?(randomInt(2)?'boy':'girl'):group
  const portrait=type+'-'+String(randomInt(1,group==='child'?11:21)).padStart(2,'0')
  store.change('save',{creating:true,entry:{id:target,name:alias,bio,group,portrait},identity,
    seed:{policy,score,notes:body.withMemory?notes:[]}},source)
  return {id:target}
}
