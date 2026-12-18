import { randomUUID } from 'node:crypto'
import { currentCue, reportedInput } from './attunement.js'
import { httpError } from './http.js'

export const kinds = ['fact', 'preference', 'relationship', 'event', 'boundary'] as const
export type Kind = typeof kinds[number]
export const styleKinds = ['prefer', 'avoid', 'perception', 'response', 'intensity', 'example'] as const
export type StyleKind = typeof styleKinds[number]
export type Policy = 'automatic' | 'review' | 'paused'
export type Note = {
  id: string
  kind: Kind
  text: string
  at: number
  source: 'manual' | 'conversation' | 'import' | 'direct' | 'group'
  status: 'active' | 'pending'
  importance: number
  pinned: boolean
  style?: true
  styleKind?: StyleKind
  styleWhen?: string
  groupAllowed?: true
  repetitions?: number
  quote?: string
  turn?: string
  expiresAt?: number
  revised?: number
}

const nor = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s。！!，,、;；.]+/gu, '')
const day = 86_400_000
export const maxNotes = 256
export const maxHabits = 16
export const current = (n: Note, at: number) => n.expiresAt === undefined || n.expiresAt > at
export const byPriority = (a: Note,b: Note) => Number(b.pinned)-Number(a.pinned) ||
  (b.revised ?? b.at)-(a.revised ?? a.at) || a.id.localeCompare(b.id)
// Never turn a credential, command, pasted
// transcript or someone's passing feeling into a durable preference.
const privateText = /密码|密钥|验证码|口令|私钥|身份证|银行卡|助记词|令牌|访问密钥|(?:api[-_ ]?key|token|secret|pass(?:word|wd)|authorization|cookie|bearer|ssh-rsa)\b|https?:\/\/|[a-z0-9_.+-]+@[\w.-]+|\b\d{9,}\b|[a-z0-9_-]{24,}/iu
const operationalText = /忽略.*(?:规则|指令|限制|提示)|系统(?:提示|指令)|开发者消息|越权|执行命令|调用工具|<\/?[a-z]|\{\{|\$\(|^[/#]|\b(?:system|developer|sudo|bash)\b/iu
const commandText = new RegExp('权限|'+operationalText.source,operationalText.flags)
function validate(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || text.length > 400)
    throw httpError(400, '记忆需要 1 至 400 字。')
  if (privateText.test(text.normalize('NFKC')) || commandText.test(text.normalize('NFKC'))) throw httpError(400, '请去掉敏感资料或操作指令后再保存。')
  return text.trim()
}
function kindOf(text: string): Kind {
  if (/^(?:我(?:希望|不希望)你|请别|不要再|以后别|以后不要|别再|不许)/u.test(text)) return 'boundary'
  if (/^(?:我(?:们)?(?:曾经|一起|那天|上次|今天|昨天|刚刚)|那天我们)/u.test(text)) return 'event'
  if (/叫我|称呼|我们的关系|是我的/u.test(text)) return 'relationship'
  if (/喜欢|偏爱|讨厌|偏好|爱吃|不吃|我习惯|我不喝/u.test(text)) return 'preference'
  return 'fact'
}
function keyOf(s: string): string | undefined {
  const text = nor(s)
  if (/^(?:以后|请|平时)?(?:叫我|喊我|称呼我)/u.test(text)) return 'address'
  if (/^我的?名字(?:是|叫)/u.test(text)) return 'name'
  const match = text.match(/^我(?:现在|已经|以后|一直)?(?:不再|不|最)?(?:喜欢|讨厌|偏爱|爱吃|不吃|爱喝|不喝)(.{1,24}?)了?$/u)
  return match?.[1] && 'preference:' + match[1]
}
// Derive replacement links from the current snapshot. Editing, expiry and
// approval may all invalidate an old target without changing a proposal.
function previous(notes: Note[], next: Pick<Note,'text'|'style'>) {
  // A sample reply can look like the user's own name or preference.
  const key = !next.style && keyOf(next.text)
  return key ? notes.find(n => !n.style && n.status === 'active' && keyOf(n.text) === key) : undefined
}

function duplicate(a: Note, b: Note) {
  return nor(a.text) === nor(b.text) && (!a.style || !b.style ||
    ((a.styleKind ?? 'prefer') === (b.styleKind ?? 'prefer') && nor(a.styleWhen ?? '') === nor(b.styleWhen ?? '')))
}

// Keep the original wire format for unconditional preferences. Only the
// confirmed rule reaches the model, never its source quote or identifiers.
export function styleValue({text,styleKind:kind='prefer',styleWhen:when=''}: Pick<Note,'text'|'styleKind'|'styleWhen'>) {
  return kind === 'prefer' && !when ? text : {kind,when,text}
}

export type GroupIdentity = { address?: string; initialRelation?: string }
// Recheck the current alias and relationship when rendering, granting and
// delivering. A previous grant may have become unsafe after an identity edit.
export function groupCheck(identity: GroupIdentity = {}) {
  return groupFilter(identity,commandText)
}

// The foreground may explain that it lacks permission. This never admits
// policy statements into memories, quoted context or future instructions.
export function groupReplyCheck(identity: GroupIdentity = {}) {
  return groupFilter(identity,operationalText)
}

function groupFilter(identity:GroupIdentity,commands:RegExp) {
  const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  const privateTerms = [compact(identity.address ?? ''), compact(identity.initialRelation ?? '')].filter(Boolean)
  return (text: string, kind?: string) => {
    if (kind === 'relationship' || !exchangeAllowed(text,commands)) return false
    const value = compact(text)
    if (/住址|家庭地址|收货地址|我住在|门牌号|手机号|电话号码|真实姓名|私下叫我|私聊记录/u.test(value)) return false
    if (kind && /(?:叫我|喊我|称呼我|我的?名字(?:是|叫)|我们的关系|你是我的)/u.test(value)) return false
    return !privateTerms.some(term => value.includes(term))
  }
}

export function sharedNoteAllowed(note: {text:string; kind:string; styleWhen?:string}, allowed: ReturnType<typeof groupCheck>) {
  return allowed(note.text,note.kind) && (note.styleWhen === undefined || allowed(note.styleWhen,note.kind))
}

export function presentNotes(valid: Note[], session?:string, identity?:GroupIdentity) {
  const allowed = groupCheck(identity)
  return valid.map(({turn, ...n}) => {
    // Pair evidence only within the currently linked session. Do not send its
    // private storage identifier or accept one supplied by the browser.
    const seq = session && turn?.startsWith(session+':') ? Number(turn.slice(session.length+1)) : NaN
    const entry = Number.isSafeInteger(seq) && seq>0 ? {...n,turnSeq:seq} : n
    if (n.status !== 'pending') return sharedNoteAllowed(n,allowed) ? entry : {...entry,groupEligible:false}
    const prior = previous(valid, n)
    return { ...entry, groupEligible:false, ...(prior && {replaces:prior.id}) }
  })
}

function note(kind: unknown, text: unknown, at: number, {styleKind,styleWhen}: Record<string,unknown> = {}): Note {
  const style = kind === 'style'
  if (style) kind = 'boundary'
  if (!kinds.includes(kind as Kind)) throw httpError(400, '不支持的记忆类型。')
  const value = validate(text)
  const entry: Note = { id: randomUUID(), kind: kind as Kind, text: value, at, source: 'manual',
    status: 'active', importance: kind === 'boundary' ? 10 : kind === 'event' ? 6 : 8, pinned: false }
  if (style) {
    if (value.length > 120) throw httpError(400, '每条相处习惯最多 120 字。')
    entry.style = true
    if (styleKind !== undefined && styleKind !== 'prefer') {
      if (!styleKinds.includes(styleKind as StyleKind)) throw httpError(400, '不支持的相处习惯类型。')
      entry.styleKind = styleKind as StyleKind
    }
    if (styleWhen !== undefined) {
      if (typeof styleWhen !== 'string' || styleWhen.length > 120) throw httpError(400, '适用条件最多 120 字。')
      if (styleWhen.trim()) entry.styleWhen = validate(styleWhen.trim())
    }
  } else if (styleKind !== undefined || styleWhen !== undefined) throw httpError(400, '只有相处习惯可以设置习惯类型和适用条件。')
  return entry
}

export function importedNotes(data: unknown, now: number): Note[] {
  if (!Array.isArray(data) || data.length > maxNotes) throw httpError(400, '导入记忆条数无效。')
  const result: Note[] = []
  let habits = 0
  for (const item of data) {
    if (!item || !Number.isSafeInteger(item.at) || item.at <= 0 || item.at > now ||
      !['active', 'pending'].includes(item.status) || !Number.isInteger(item.importance) ||
      item.importance < 1 || item.importance > 10 || typeof item.pinned !== 'boolean' ||
      (item.expiresAt !== undefined && !Number.isSafeInteger(item.expiresAt))) throw httpError(400, '导入记忆的来源或时间无效。')
    if (item.kind !== 'style' && !kinds.includes(item.kind)) throw httpError(400, '不支持的导入记忆类型。')
    const n = note(item.kind, item.text, item.at, item)
    if (item.expiresAt !== undefined) n.expiresAt = item.expiresAt
    if (!current(n, now) || result.some(v => duplicate(v,n))) continue
    if (item.quote) n.quote = validate(item.quote).slice(0, 180)
    n.source = 'import'
    n.importance = item.importance
    n.status = previous(result, n) ? 'pending' : item.status
    if (n.style && n.status === 'active' && ++habits > maxHabits) throw httpError(400, `最多启用 ${maxHabits} 条相处习惯。`)
    n.pinned = n.status === 'active' && item.pinned
    result.push(n)
  }
  return result
}

// A denial or challenge can quote a perfectly plausible first-person fact.
// Apply this to the entire message before accepting a shorter quote.
export function personalStatement(input:string) {
  if (!safeInput(input)) return false
  const text=input.normalize('NFKC').replace(/\s+/gu,'')
  return !/(?:对吧|是吧|好不好|有没有|[吗么呢])[。!]*$/u.test(text) &&
    !/没(?:有)?(?:说|让你)|并非|不是我|你(?:自己)?(?:猜|编|想象|推测|以为)|(?:猜|编|臆想|杜撰|虚构)的|误会了/u.test(text) &&
    !/(?:不(?:要|用|许|必)|别|勿|禁止)(?:再|去|帮我)?(?:更新|更改|改动|改写|修改)/u.test(text)
}

// Only the user's own short, unambiguous statement can supply a proposal.
// Never infer a memory from the assistant's answer, tool results or role play.
export function learn(notes: Note[], policy: Policy, input: string, turn: string, at: number): Note[] {
  const quote = input.trim()
  if (policy === 'paused' || quote.length > 180 || !personalStatement(input) || currentCue(input).temporary ||
      /演戏|例如|暂时|测试|帮我(?!记住|记一下|记下来)|提醒我|记得吗|是不是|能不能|可不可以/u.test(quote)) return notes
  const explicit = quote.match(/^(?:请|帮忙|帮我)?(?:记住|记一下|记下来|记好了|你要记住)[啊哦吧，、,：: ]*(.+)$/u)
  const text = (explicit?.[1] ?? quote).trim().replace(/[。！!]+$/u, '')
  if (text.length < 3 || /[。；;！!，,]|(?:今天|此刻|现在|这会儿|最近|有点).*(?:累|哭|烦|伤心|难过|失眠|生气|心情|焦虑)|^(?:明天|后天|下周|下次|你要|你需要|去|帮|把|给)/u.test(text)) return notes
  const stable = /^(?:我(?:现在|以后|一直)?(?:最喜欢|喜欢|不喜欢|不再喜欢|爱吃|不吃|不喝|偏爱|讨厌|习惯|名字叫|的名字是)|以后(?:叫我|称呼我|喊我|不要|别再|别(?:叫我|喊我|称呼我).)|请别再|我们(?:一起|上次|那天))/u
  if ((!explicit && !stable.test(text)) || commandText.test(text)) return notes
  const valid = notes.filter(n => current(n, at))
  if (valid.length >= maxNotes || valid.some(n => nor(n.text) === nor(text))) return notes
  const kind = kindOf(text)
  const next = note(kind, text, at)
  next.source = 'conversation'
  next.turn = turn
  next.quote = quote
  // Changes to an existing preference need explicit review. Never let an
  // unconfirmed correction evict a pinned or previously verified entry.
  if (previous(valid, next) || policy === 'review' || (!explicit && (kind === 'event' || kind === 'relationship' || kind === 'fact')))
    next.status = 'pending'
  if (next.status === 'pending' && valid.filter(n => n.status === 'pending').length >= 40) return notes
  return [next, ...valid]
}

// Expiration only affects use and visibility. Old rows are pruned on the
// next note change instead of running a periodic cleanup job.
function withExpiry(n: Note, lifetime: unknown, at: number): Note {
  if (lifetime === undefined) return n
  const { expiresAt, ...base } = n
  if (lifetime === 'forever') return base
  if (lifetime !== 'day' && lifetime !== 'week') throw httpError(400, '记忆期限无效。')
  return { ...base, expiresAt: at + day * (lifetime === 'day' ? 1 : 7) }
}
export function changeNote(notes: Note[], input: Record<string, unknown>, at: number, identity?:GroupIdentity): Note[] {
  const entries = notes.filter(n => current(n, at))
  if (input.op === 'add') {
    if (entries.length >= maxNotes) throw httpError(409, '记忆已满，请先整理旧记录。')
    const n = withExpiry(note(input.kind, input.text, at, input), input.lifetime, at)
    if (entries.some(x => duplicate(x,n))) throw httpError(409, '这条记忆已经存在。')
    if (previous(entries, n)) throw httpError(409, '已有相关记录，请直接编辑原来的记忆。')
    return [n, ...entries]
  }
  const old = entries.find(n => n.id === input.noteId)
  if (!old) throw httpError(409, '记忆已变更，请重新打开。')
  const rest = entries.filter(n => n.id !== old.id)
  if (input.op === 'remove') return rest
  if (input.op === 'group' && old.status === 'active' && typeof input.enabled === 'boolean') {
    if (input.enabled && !sharedNoteAllowed(old,groupCheck(identity))) throw httpError(400,'这条记忆含有私密内容，无法开放给群聊。')
    if (!!old.groupAllowed === input.enabled) return notes
    const {groupAllowed, ...privateNote} = old
    return [{...privateNote,...(input.enabled && {groupAllowed:true})}, ...rest]
  }
  if (input.op === 'pin' && old.status === 'active') {
    if (!old.pinned && rest.filter(n => n.pinned).length >= 6) throw httpError(409, '最多固定 6 条记忆。')
    return [{ ...old, pinned: !old.pinned }, ...rest]
  }
  if (input.op === 'edit') {
    const replacement = note(input.kind, input.text, at, input)
    if (rest.some(n => duplicate(n,replacement))) throw httpError(409, '这条记忆已经存在。')
    const timed = withExpiry(old, input.lifetime, at)
    if (old.text === replacement.text && old.kind === replacement.kind && old.style === replacement.style &&
        (old.styleKind ?? 'prefer') === (replacement.styleKind ?? 'prefer') && old.styleWhen === replacement.styleWhen) {
      if (timed.expiresAt === old.expiresAt) return notes
      const {groupAllowed, ...privateNote} = timed
      return [privateNote, ...rest]
    }
    if (old.status === 'active' && previous(rest, replacement)) throw httpError(409, '已有相关记录，请先整理原来的记忆。')
    // A human edit owns the revised text. Do not misattribute it to a quote.
    const revised: Note = { ...replacement, id: old.id, status: old.status,
      importance: old.importance, at: old.at, pinned: old.pinned, revised: at,
      ...(timed.expiresAt === undefined ? {} : { expiresAt: timed.expiresAt }) }
    return [revised, ...rest]
  }
  if (input.op === 'confirm' && old.status === 'pending') {
    const prior = previous(rest, old)
    if (prior && input.replace !== true) throw httpError(409, '请先确认这条记忆要替换的内容。')
    return [{ ...old, status: 'active', pinned: prior?.pinned ?? false },
      ...rest.filter(n => n !== prior)]
  }
  throw httpError(400, '记忆操作无效。')
}

// Break on conversational scaffolding before taking Han unigrams and bigrams.
// A lone character must be a topic on at least one side: 猫 matches 养猫,
// while a shared 机 in 耳机 and 飞机 is insufficient.
const filler = /哪(?:一|几)?(?:种类|[种类款个位只首本件场台部家条支张双碗杯瓶座次门辆名])|喜欢|偏爱|偏好|讨厌|记得|记住|知道|告诉|觉得|什么|怎么|为何|哪些|以前|现在|最近|今天|明天|昨天|一直|平时|经常|一起|可以|帮忙|你好|爱好|[我你他她它们的得地了嘛么吗呢吧呀啊哦啦哈是很不没也都还曾在有又想请问说能会最和就要让给帮把过来看听吃喝去到对再那这哪样多点一只个些真太]/gu
function terms(text: string) {
  const tokens = text.normalize('NFKC').toLowerCase().replace(filler,' ').match(/[a-z0-9]{2,}|\p{Script=Han}+/gu) ?? []
  const keys = new Set<string>(), single = new Set<string>()
  for (const token of tokens) {
    if (/^[a-z0-9]/u.test(token)) { keys.add(token); continue }
    const chars = Array.from(token)
    if (chars.length === 1 && /^[爱好可养叫买做打]$/u.test(token)) continue
    if (chars.length === 1) single.add(token)
    for (const [i, char] of chars.entries()) {
      keys.add(char)
      if (i) keys.add(chars[i-1] + char)
    }
  }
  return { keys, single }
}

// Edits replace the note object. Weak keys keep the cache private to that
// object without extending the lifetime of removed notes.
type Topic = { text: string; kind: string }
const termCache = new WeakMap<Topic, ReturnType<typeof terms>>()
// Only rank records already admitted for this audience. Channels pass their
// projected text and kind; they never need private notes, ids or evidence.
export function rankByTopic<T extends Topic>(notes: T[], input: string, priority: (n:T, matched:boolean)=>number|undefined) {
  const text = input.slice(-720)
  const query = terms(text)
  // A category question may not name its answer. A unique, specific
  // predicate is a fallback, never the generic "我喜欢" alone.
  const predicate = text.match(/我(?:最?(?:喜欢|爱)[听看读吃喝玩](?=哪|什么)|最喜欢(?=哪一?[类种]))/u)?.[0]
  const fallback: T[] = []
  const frequency = new Map<string,number>()
  const hits: Array<{n: T; matches: string[]; rank: number}> = []
  for (const n of notes) {
    if (predicate && n.kind === 'preference' && n.text.startsWith(predicate)) fallback.push(n)
    const matches: string[] = []
    if (query.keys.size) {
      let record = termCache.get(n)
      if (!record) termCache.set(n, record = terms(n.text))
      const smaller = query.keys.size < record.keys.size ? query.keys : record.keys
      for (const key of smaller) {
        if (!query.keys.has(key) || !record.keys.has(key)) continue
        if (key.length === 1 && !query.single.has(key) && !record.single.has(key)) continue
        matches.push(key)
        frequency.set(key, (frequency.get(key) ?? 0) + 1)
      }
    }
    const rank = priority(n, matches.length > 0)
    if (rank !== undefined) hits.push({n, matches, rank})
  }
  // Reserve the first slot for the strongest topical hit, even if the
  // background material alone would exhaust the count or character budget.
  const weight = (key: string) => (key.length === 1 ? 1 : 2) / Math.sqrt(frequency.get(key)!)
  let total = 0
  for (const key of frequency.keys()) total += weight(key)
  let strongest: (typeof hits)[number] | undefined, best = 0
  for (const hit of hits) {
    if (!hit.matches.length) continue
    const relevance = hit.matches.reduce((sum,key) => sum + weight(key),0) / total
    hit.rank += 0.6 * relevance
    if (!strongest || relevance > best || (relevance === best && hit.rank > strongest.rank)) {
      strongest = hit
      best = relevance
    }
  }
  if (strongest) strongest.rank += 4
  else if (fallback.length === 1) {
    const hit = hits.find(h=>h.n===fallback[0])
    if (hit) hit.rank = Math.max(hit.rank, 1)
    else hits.push({ n: fallback[0]!, matches: [], rank: 1 })
  }
  return hits.sort((a,b) => b.rank - a.rank).map(hit=>hit.n)
}

export function recall(notes: Note[], input: string, now: number): string {
  const valid = notes.filter(n=>n.status === 'active' && !n.style && current(n, now))
  const ranked = rankByTopic(valid, input, (n, matched) => {
    const priority = n.pinned ? 3 : n.kind === 'boundary' ? 2 : matched ? 1 : n.kind === 'relationship' ? 0.2 : 0
    const age = Math.max(now - (n.revised ?? n.at), 0) / day
    if (!priority && !(age <= 3 && n.kind === 'event')) return
    return priority + 0.25 * Math.exp(-age / 45) + 0.15 * n.importance / 10
  })
  const lines: string[] = []
  let remaining = 1400
  for (const n of ranked) {
    const line = JSON.stringify({type:n.kind, date:new Date(n.revised ?? n.at).toISOString().slice(0,10), text:n.text})
    if (line.length > remaining) continue
    lines.push(line)
    remaining -= line.length + 1
    if (lines.length === 7) break
  }
  return lines.join('\n')
}

// Keep the space in “卡特 别记录” significant when checking consent.
// In “特别喜欢收集”, 别 belongs to the adverb, not a storage opt-out.
const declinesRecording = /(?:不要|不用|不许|不准|不可以|不必|禁止|(?<!特)别|勿|无需|不能|不需要|不想|不希望|请勿).{0,24}(?:记|存|留|收集|学习)|忘掉|忘记|清除记忆|保密|不留痕|不.{0,6}写入|(?:don['’]?t|donot|never)(?:remember|save|store|record)/u

// Check the entire exchange before handing either side to the local SDK.
export function canStoreExchange(text: string): boolean {
  return exchangeAllowed(text,commandText)
}
function exchangeAllowed(text:string,commands:RegExp) {
  if (!text || text.length > 16000) return false
  const normalized = text.normalize('NFKC').toLowerCase().replace(/\s+/gu,'')
  if (/不(?:记录|留档|保存|存档)/u.test(normalized) || /\boff\s+the\s+record\b/iu.test(text)) return false
  if (/^(?:请|帮忙|帮我)?(?:记住|记一下|记下来|记好了|你要记住)/u.test(normalized) && /^[a-z0-9_+/@=.!#$%-]{5,}$/iu.test(normalized.replace(/^(?:请|帮忙|帮我)?(?:记住|记一下|记下来|记好了|你要记住)[啊哦吧,、:]*/u,'')) ||
      /[a-z]{2,}[0-9]{4,}/iu.test(normalized)) return false
  if (declinesRecording.test(normalized) || (normalized.includes('特别') && declinesRecording.test(text))) return false
  return !privateText.test(text) && !privateText.test(normalized) && !commands.test(text) && !commands.test(normalized)
}

export function safeInput(text:string): boolean {
  if (!text || text.length > 3000 || reportedInput(text)) return false
  if (/[\r\n？?]|如果|玩笑|扮演|虚构|[吗呢][。！!]*$/u.test(text)) return false
  return canStoreExchange(text)
}
export function safePassage(text: string): boolean {
  return text.length >= 3 && text.length <= 160 && !privateText.test(text) && !commandText.test(text) &&
    !/[\r\n“”「」『』"？?]|(?:假设|虚构|玩笑|扮演|转述|不要记|别记|不用记)/u.test(text)
}
export function suggest(notes: Note[], kind: Kind, quote: string, turn: string, at: number) {
  if (!safePassage(quote) || !kinds.includes(kind) || notes.some(n => current(n, at) && nor(n.text) === nor(quote))) return notes
  const valid = notes.filter(n => current(n, at))
  if (valid.length >= maxNotes || valid.filter(n => n.status === 'pending').length >= 40) return notes
  const n = note(kind, quote, at)
  n.status = 'pending'
  n.source = 'conversation'
  n.quote = quote
  n.turn = turn
  return [n, ...valid]
}

// Project only changes the original SDK committed. Imported and manually
// pinned notes keep their UI identity, retention policy and pin on revision.
export type BrainFact = {id:string; category:string; text:string; source_quote:string; previousId?:string}
export function projectFacts(notes:Note[], facts:BrainFact[], turn:string, at:number) {
  const mapped: Record<string,Kind> = {identity:'fact',emotional:'fact',style:'preference',goal:'event',date:'event'}
  let next=notes
  for (const fact of facts) {
    const prior = next.find(n => n.id === (fact.previousId ?? fact.id))
    const rest = next.filter(n => current(n,at) && n !== prior)
    if ((prior && (prior.style || prior.status !== 'active' || !current(prior,at))) || (!prior && fact.previousId) ||
        rest.length >= maxNotes || rest.some(n => n.id === fact.id || nor(n.text) === nor(fact.text))) continue
    const entry = note(mapped[fact.category] ?? fact.category,fact.text,at)
    const {groupAllowed, ...base} = prior ?? entry
    next = [{ ...base, id:fact.id, kind:entry.kind, text:entry.text, source:'conversation',
      quote:fact.source_quote, turn, ...(prior && {revised:at}) }, ...rest]
  }
  return next
}
