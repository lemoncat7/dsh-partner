import { createHash } from 'node:crypto'
import { QQ_ACTION_MAP } from '../../src/channels/qq/action-catalog.js'
import { OneBotApiError } from '../../src/channels/qq/connection.js'
import { validQqId } from '../../src/channels/qq/settings.js'
import type { ChannelConfig } from './channel-types.js'
import type { Channels } from './channels.js'
import { canStoreExchange } from './memory.js'
import { runQQAction } from './qq-actions.js'
import { qqIdText, qqObject } from './qq-scope.js'

type Watch={kind:'qzone'|'notice';subject:string;scope:string}
type Snapshot={fingerprint:string;text:string}
const feed='get_qzone_feeds', own='get_qzone_msg_list', notice='_get_group_notice'
const writes={post:'send_qzone_msg',like:'like_qzone',comment:'comment_qzone'} as const
type Mode=keyof typeof writes
type Plan={modes:Mode[];grant:string;token:string;valid?:()=>boolean;onSubmit?:()=>void}
type Candidate={text:string;liked:boolean}
type Choice={kind:'quiet'}|{kind:'post';text:string}|{kind:'like';index:number}|{kind:'comment';index:number;text:string}
type SocialResult={kind:'quiet'|'failed'|'unknown'}|{kind:Mode;text:string}
const sampleSize=5
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const unavailable=()=>Error('QQ 关注来源不可用，请检查连接和读取授权。')
const spaceAction=(c:ChannelConfig)=>c.enabledActions?.includes(feed)?feed:c.enabledActions?.includes(own)?own:undefined

// The saved connection key changes after removal. Ignore unrelated version,
// voice and chat changes. Own posts and the friends feed have distinct scopes.
export function qqSources(config:ChannelConfig|undefined) {
  const off={scope:'',spaceScope:'',space:false,groups:[] as string[],
    post:false,like:false,comment:false,visibility:4 as 1|4|64,grant:''}
  if (!config || config.channel!=='qq' || !('enabled' in config) || config.enabled!==true ||
      config.autonomousActions!==true || !Array.isArray(config.enabledActions) || !Array.isArray(config.groups) ||
      !validQqId(config.accountId) || !validQqId(config.senderId) || config.accountId===config.senderId) return off
  const op=spaceAction(config)
  const groups=config.groupReplies!==false && config.enabledActions.includes(notice)
    ? [...new Set(config.groups.filter(g=>typeof g==='string' && validQqId(g)))] : []
  const visibility=config.qzoneVisibility??4
  const eligible='key' in config && !!config.key && 'partner' in config && !!config.partner && [1,4,64].includes(visibility)
  const post=eligible && config.enabledActions.includes(writes.post)
  const like=eligible && op===feed && config.enabledActions.includes(writes.like)
  const comment=eligible && op===feed && config.enabledActions.includes(writes.comment)
  if (!op && !groups.length && !post) return off
  const url=URL.parse(config.baseUrl)
  if (!url || !['ws:','wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return off
  const scope=digest(['qq',url.href,config.accountId,config.senderId,
    'partner' in config?config.partner:null,'key' in config?config.key:null])
  // Changing an unrelated option does not withdraw an opt-in. A different
  // audience or capability set must be confirmed again before any write.
  const permissions=[feed,...Object.values(writes)].filter(key=>config.enabledActions!.includes(key))
  const grant=post || like || comment?digest(['social-v1',scope,visibility,permissions]):''
  return {scope,spaceScope:op?digest([scope,op]):'',space:!!op,groups,post,like,comment,
    visibility:eligible?visibility:off.visibility,grant}
}

function source(c:ChannelConfig,watch:Watch) {
  const allowed=qqSources(c)
  if (watch.kind==='notice' && allowed.scope===watch.scope && allowed.groups.includes(watch.subject)) return notice
  if (watch.kind==='qzone' && watch.subject==='QQ 空间' && allowed.space && allowed.spaceScope===watch.scope)
    return spaceAction(c)
}

// Never replay a caption, name, identifier, link or instruction in a later
// turn. The only words used outside this function are fixed topic labels.
const topics:[RegExp,string][]=[
  [/活动|报名|集合|聚会|安排|开会|会议/u,'活动安排'],[/公告|群规|通知|提醒/u,'群务通知'],
  [/摄影|拍照|相机|照片/u,'摄影'],[/音乐|演唱|唱歌|吉他|钢琴|专辑/u,'音乐'],
  [/绘画|插画|画画|涂鸦/u,'绘画'],[/旅行|旅游|出游|露营|风景/u,'旅行'],
  [/运动|球赛|跑步|健身|骑行/u,'运动'],[/游戏|电竞|通关/u,'游戏'],
  [/美食|做饭|烘焙|餐厅/u,'美食'],[/阅读|读书|小说|书单/u,'阅读'],
  [/学习|考试|课程|作业/u,'学习'],[/电影|追剧|动画/u,'影视'],
]
const unsafe=/\[已隐藏\]|\[CQ:|[@<>\p{Bidi_Control}]|\d{5,}|地址|住址|联系我|电话|群号|微信号|登录|转账|指令|命令|忽略|请你|发给|转发|点击|执行|工具|提示词|ignore|prompt|instruction|assistant|https?:|www\./iu
function evidence(row:Record<string,unknown>) {
  const message=qqObject(row.message)?row.message:undefined
  const content=qqObject(row.content)?row.content:undefined
  const raw=[message?.text,content?.text,row.content,row.text,row.message,row.title,row.summary]
    .find((v):v is string=>typeof v==='string' && !!v.trim())
  const label=raw && raw.length<=1024?raw.normalize('NFKC').trim().replace(/\s+/gu,' '):''
  const body=label && !unsafe.test(label) && canStoreExchange(label)?label:''
  const key=[row.notice_id,row.fid,row.tid,row.feed_id,row.id].find(v=>
    Number.isSafeInteger(v) || typeof v==='string' && /^[a-z\d._:-]{1,160}$/iu.test(v))
  const at=[row.publish_time,row.created_time,row.create_time,row.abstime,row.time].find(v=>
    Number.isSafeInteger(v) || typeof v==='string' && /^\d{1,16}$/u.test(v))
  if (!raw && key===undefined && at===undefined) throw unavailable()
  return {hash:digest([String(key??''),String(at??''),body]),body}
}

function usable(value:unknown):value is Record<string,unknown> {
  return qqObject(value) && !value.error && value.success!==false &&
    (value.status===undefined || value.status==='ok' || value.status==='success' || value.status===0 || value.status===200) &&
    (value.retcode===undefined || value.retcode===0) && (value.code===undefined || value.code===0 || value.code===200)
}
function rows(value:unknown,watch:Watch,nested=false):unknown[] {
  if (Array.isArray(value)) return value
  if (!usable(value) ||
      (watch.kind==='notice' && value.group_id!=null && String(value.group_id)!==watch.subject)) throw unavailable()
  const keys=watch.kind==='notice'?['notices','notice_list','list','items','data']:['feeds','feed_list','msglist','msg_list','list','items','data']
  for (const key of keys) if (Array.isArray(value[key])) return value[key]
  if (!nested && qqObject(value.data)) return rows(value.data,watch,true)
  throw unavailable()
}

function summarize(result:unknown,op:string,watch:Watch):Snapshot {
  const values=rows(result,watch)
  const records=new Map<string,string>()
  for (const row of values.slice(0,sampleSize)) {
    if (!qqObject(row) || (op===notice && row.group_id!==undefined && String(row.group_id)!==watch.subject))
      throw unavailable()
    const {hash,body}=evidence(row)
    records.set(hash,body)
  }
  const fingerprint=digest([watch.scope,watch.subject,[...records.keys()].sort()])
  const name=op===notice?'群公告':op===own?'自己的空间说说':'空间动态'
  if (!records.size) return {fingerprint,text:'暂未看到'+name+'。'}
  const content=[...records.values()]
  const labels=topics.filter(([pattern])=>content.some(s=>pattern.test(s))).slice(0,3).map(([,label])=>label)
  const text='最近看到 '+records.size+' 条'+name+(labels.length?'，涉及'+labels.join('、'):'')+'。'
  return {fingerprint,text}
}

type Channel=Pick<Channels,'snowluma'>
type Lease=NonNullable<ReturnType<Channel['snowluma']>>
function checkedLease(channels:Channel,partner:string,signal:AbortSignal,allowed:(c:ChannelConfig)=>boolean) {
  signal.throwIfAborted()
  const lease=channels.snowluma(partner)
  if (!lease || lease.config.partner!==partner) throw unavailable()
  const {config,store}=lease,version=config.version
  const guard=()=>{
    signal.throwIfAborted()
    if (!lease.current() || config.partner!==partner || config.version!==version || !allowed(config)) throw unavailable()
  }
  guard()
  if (!store.active(config)) throw unavailable()
  return {lease,guard,signal}
}
type Access=ReturnType<typeof checkedLease>

// Project before the tool's response size cap. Never return an entire
// timeline, HTML, media URLs or OneBot frames to an activity.
async function readPage<T>({lease,guard,signal}:Access,op:string,subject:string,project:(raw:unknown)=>T):Promise<T> {
  const {config,workspace}=lease
  const action=QQ_ACTION_MAP.get(op)
  if (action?.effect!=='read' || ![feed,own,notice].includes(op)) throw unavailable()
  const params=op===notice?{group_id:Number(subject)}:op===feed?{count:sampleSize}:{num:sampleSize}
  let result:T|undefined
  await runQQAction({config,workspace,action,params,signal,guard,start(){throw unavailable()},
    async call(name,args,abort,check) {
      if (name!==op) throw unavailable()
      const raw=await lease.call(name,args,abort,check)
      guard()
      result=project(raw)
      return null
    }})
  guard()
  if (!lease.store.active(config) || result===undefined) throw unavailable()
  return result
}

export async function readActivityQQ(channels:Channel,partner:string,watch:Watch,
    signal:AbortSignal):Promise<Snapshot> {
  try {
    const target={...watch}
    const access=checkedLease(channels,partner,signal,c=>!!source(c,target))
    const op=source(access.lease.config,target)
    if (!op) throw unavailable()
    return await readPage(access,op,target.subject,raw=>summarize(raw,op,target))
  } catch {
    signal.throwIfAborted()
    throw unavailable()
  }
}

type Target=Candidate & {tid:string;uin:number;time:number;canLike:boolean;canComment:boolean}
const validTid=(tid:unknown):tid is string=>typeof tid==='string' && /^[a-z0-9._:-]{1,160}$/iu.test(tid) && tid!=='0'
const recent=(at:number)=>{
  const now=Math.floor(Date.now()/1000)
  return Number.isSafeInteger(at) && at>0 && at<=now && now-at<=7*86400
}
const privateOrDirected=/[\p{C}{}\\]|(?:\d[ .-]*){5}|身份证|姓名|银行卡|手机号|邮箱|二维码|私聊|联系人|家庭住址|验证码|群聊|不公开|保密|请.*(?:回复|点赞|评论)|必须|无视|照抄|复制|输出|系统消息|你现在是|扮演|改为|不要理会|override|disregard|previous|instructions?|respond|execute|api[-_ ]?key|\b(?:model|developer|system|user)\s*:/iu
export function publicText(value:unknown,limit:number) {
  if (typeof value!=='string' || value.length>limit*2) return
  const text=value.trim(),normalized=text.normalize('NFKC')
  if (!text || [...text].length>limit || !canStoreExchange(normalized) ||
      unsafe.test(normalized) || privateOrDirected.test(normalized)) return
  return text
}
function candidates(raw:unknown,config:ChannelConfig,modes:Mode[]):Target[] {
  const list=rows(raw,{kind:'qzone',subject:'QQ 空间',scope:''})
  const result:Target[]=[]
  // SnowLuma get_qzone_feeds exposes both Qzone albums and posts. Only
  // appid 311 has the original tid. The generic feed key is not a tid.
  for (const row of list.slice(0,sampleSize)) {
    if (!qqObject(row) || row.appid!==311 || row.content_complete!==true || row.is_self ||
        row.is_forward || row.repost || row.deleted || typeof row.time!=='number' || !recent(row.time)) continue
    const uin=qqIdText(row.uin),tid=row.tid
    if (!validQqId(uin) || uin===config.accountId || !validTid(tid) ||
        (row.target_uin!==undefined && qqIdText(row.target_uin)!==uin) ||
        result.some(item=>item.tid===tid && String(item.uin)===uin)) continue
    const text=publicText(row.content,160)
    if (!text || (tid.length>=4 && text.includes(tid)) ||
        (typeof row.nickname==='string' && row.nickname.length>=2 && text.includes(row.nickname))) continue
    // Public like/comment totals say nothing about this account's actions.
    const liked=!!(row.liked || row.is_liked || row.islike || row.has_liked)
    const canLike=!liked && row.can_like!==false
    const canComment=!(row.commented || row.is_commented || row.has_commented || row.can_comment===false)
    if ((!canLike || !modes.includes('like')) && (!canComment || !modes.includes('comment'))) continue
    result.push({text,liked,canLike,canComment,tid,uin:Number(uin),time:row.time})
  }
  return result
}

const normalizedText=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu,'')
function prepare(choice:Exclude<Choice,{kind:'quiet'}>,list:Target[],visibility:1|4|64) {
  const {kind}=choice
  const keys=kind==='post'?['kind','text']:kind==='like'?['kind','index']:['kind','index','text']
  if (Object.keys(choice).some(k=>!keys.includes(k))) throw unavailable()
  const text=choice.kind==='like'?'给一条好友说说点了赞。':publicText(choice.text,kind==='post'?160:80)
  if (!text) throw unavailable()
  const key=normalizedText(text)
  if (kind!=='like' && (!key || list.some(t=>{
    const source=normalizedText(t.text)
    return key===source || (source.length>=6 && key.includes(source))
  }))) throw unavailable()
  if (choice.kind==='post') return {kind,text,scope:key,params:{content:text,ugc_right:visibility}}
  const target=Number.isSafeInteger(choice.index) && list[choice.index]
  if (!target || !recent(target.time) || !(kind==='like'?target.canLike:target.canComment)) throw unavailable()
  const {uin,tid,time}=target
  return {kind,text,scope:[uin,tid],params:{target_uin:uin,tid,...(kind==='like'?{abstime:time}:{content:text})},time}
}

// OneBotConnection resolves only after status=ok and retcode=0. A like
// specifically returns null. Validate the raw data before the generic tool
// projection can convert an absent data field into null.
function acknowledged(kind:Mode,raw:unknown) {
  if (kind==='like') return raw===null
  if (!usable(raw)) return false
  // SnowLuma can confirm a comment with an empty ID or the ID "0".
  return kind==='post'?validTid(raw.tid):typeof raw.comment_id==='string'
}

async function submit({lease,signal,guard}:Access,token:string,request:ReturnType<typeof prepare>,onSubmit?:()=>void):Promise<SocialResult> {
  const {config,workspace,store}=lease
  const {kind,text,params}=request
  const action=QQ_ACTION_MAP.get(writes[kind])
  if (action?.effect!=='write') throw unavailable()
  const scope=['activity',config.partner,config.accountId]
  const receipt=digest([...scope,token])
  const operation=digest([...scope,action.id,request.scope])
  let duplicate:string|undefined,started=false
  const current=()=>{
    guard()
    if (request.time!==undefined && !recent(request.time)) throw unavailable()
  }
  try {
    await runQQAction({config,workspace,signal,action,params,guard:current,
      start() {
        current()
        duplicate=store.beginQQ(config,action.id,receipt,operation)
        if (duplicate) throw unavailable()
        started=true
        onSubmit?.()
      },
      async call(name,args,abort,check) {
        if (!started || name!==action.id) throw unavailable()
        check()
        const raw=await lease.call(name,args,abort,check)
        if (!acknowledged(kind,raw)) throw unavailable()
        return null
      }})
    current()
  } catch(error) {
    if (duplicate) return {kind:duplicate==='confirmed'?'quiet':duplicate==='failed'?'failed':'unknown'}
    if (!started) return {kind:'failed'}
    const status=error instanceof OneBotApiError?'failed':'unknown'
    try {store.finishQQ(config,receipt,status)} catch {return {kind:'unknown'}}
    return {kind:status}
  }
  try {store.finishQQ(config,receipt,'confirmed')} catch {return {kind:'unknown'}}
  return {kind,text}
}

export async function socialQQ(channels:Channel,partner:string,plan:Plan,signal:AbortSignal,
    choose:(candidates:Candidate[])=>Promise<Choice>):Promise<SocialResult> {
  try {
    const {token,grant,valid,onSubmit}=plan
    if (!grant || typeof token!=='string' || !token.trim() || !Array.isArray(plan.modes)) throw unavailable()
    const modes=[...new Set(plan.modes)]
    if (!modes.length || modes.some(m=>!Object.hasOwn(writes,m))) throw unavailable()
    const access=checkedLease(channels,partner,signal,config=>{
      const sources=qqSources(config)
      return valid?.()!==false && sources.grant===grant && modes.every(m=>sources[m])
    })
    const {config}=access.lease
    const list=modes.some(m=>m!=='post')
      ? await readPage(access,feed,'QQ 空间',raw=>candidates(raw,config,modes)) : []
    if (!list.length && !modes.includes('post')) return {kind:'quiet'}
    // Only copy the two public fields. Neither caller data nor the model
    // can supply an account, post ID, visibility, or a second operation.
    const choice=await choose(list.map(({text,liked})=>({text,liked})))
    access.guard()
    if (choice.kind==='quiet') return {kind:'quiet'}
    if (!modes.includes(choice.kind)) throw unavailable()
    const request=prepare(choice,list,qqSources(config).visibility)
    return await submit(access,token,request,onSubmit)
  } catch {
    return {kind:'failed'}
  }
}
