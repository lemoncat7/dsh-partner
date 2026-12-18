import type { Roster } from './roster.js'
import { scopedTool, type ToolAccess } from './scoped-tool.js'
import { toolNames } from './tools/names.js'
import { validIssueSubject } from './activity-github.js'
import { validNpmSubject } from './activity-npm.js'
import { watchSources } from './concerns.js'

// This is deliberately narrower than the owner panel. Conversation tools
// cannot enable QQ, change recipients, delete history, or override a
// pause or pin the owner set. Only the current owner's words grant scope.
const operations=['list','add','pause','check','resolve']
type Work={partner:string;prompt:string;recent?:string[];valid:()=>boolean}
export const expectsConcern=(prompt:string)=>/关注|跟进|留意|订阅|盯住|盯着|盯一下|跟踪|监测|watch|subscribe/iu.test(prompt)
const scope=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/\s+/gu,'')
const issues=/(?:\bissues?\b|\bprs?\b|pull\s*requests?|拉取请求|合并请求|议题)/iu
function issueTarget(prompt:string,subject:string) {
  if (!validIssueSubject(subject) || !issues.test(prompt)) return false
  const text=prompt.normalize('NFKC').toLowerCase().replace(/\b(?:https?:\/\/)?github\.com\//gu,'github ')
  return familyTarget(text,subject.toLowerCase(),'github')
}
function familyTarget(text:string,subject:string,source:'github'|'npm') {
  const [owner,name]=subject.split('/') as [string,string]
  const terms=(text.match(/[a-z\d_.*-]+(?:\/[a-z\d_.*-]+)?/gu)??[]).map(term=>term.replace(/\.$/u,''))
  if (terms.includes(owner+'/'+name)) return true
  if (!terms.includes(owner) || !terms.includes(source)) return false
  if (!name.endsWith('*')) return terms.includes(name)
  // "owner GitHub 上的 xyz 插件" can authorize owner/xyz-* as a
  // family. A named single repo does not grant the entire prefix.
  if (terms.includes(name)) return true
  const family=name.slice(0,-2)
  return name.endsWith('-*') && !!family && terms.includes(family) &&
    /插件|所有|全部|前缀|一系列/u.test(text) && !terms.some(t=>t.startsWith(family+'-'))
}

// Resolve package identifiers only from the owner. On a short follow-up
// the preceding request in the same private channel may name the scope.
// A model summary, tool result or a line from the group cannot name it.
function npmTarget(work:Work,subject:string) {
  if (!validNpmSubject(subject)) return false
  const current=work.prompt.normalize('NFKC').toLowerCase()
  const previous=work.recent?.at(-1)
  const text=previous && !/[a-z\d@]/u.test(current) && expectsConcern(previous) &&
    !/[「“『"？?]|取消|停止|不再|不要|别|无需/u.test(previous) ? previous.normalize('NFKC').toLowerCase() : current
  if (!text.includes('npm') && !text.includes('下载')) return false
  const ids:string[]=text.match(/@?[a-z\d_.*-]+(?:\/[a-z\d_.*-]+)?/gu)??[]
  return subject.split(',').every(value=>{
    const name=value.trim()
    if (ids.includes(name)) return true
    return name.startsWith('@') && name.endsWith('-*') && familyTarget(text,name.slice(1),'npm')
  })
}

export function manageConcern(store:Roster,work:Work,args:Record<string,unknown>) {
  // Private owners may inspect their list with the ordinary DSH tools.
  // The session grant also checks the speaker and request in public groups.
  if (!work.valid() || (args.action!=='list' && !expectsConcern(work.prompt)))
    throw Error('请在已授权的本人会话中明确提出关注需求。')
  const {partner:id,prompt}=work
  const {action,kind,subject,watchId,version}=args
  if (typeof action!=='string' || !operations.includes(action)) throw Error('不支持的关注操作。')
  const summary=()=>{
    const {version,watches,notifications}=store.mind(id).activity
    // Never return an account excerpt, private message or raw external text.
    return {version,notificationMode:notifications.mode,watches:watches.map(w=>({id:w.id,kind:w.kind,subject:w.subject,pinned:!!w.pinned,
      paused:!!w.paused,resolved:!!w.resolved,running:!!w.running,failed:!!w.failed,
      ...(w.blocked && {blocked:w.blocked}),...(w.checkedAt && {checkedAt:w.checkedAt}),
      ...(w.nextAt && {nextAt:w.nextAt}),...(w.kind!=='topic' && {auto:!!w.auto,notify:!!w.notify,...(w.plan && {plan:w.plan}),
        ...(!w.auto && {interval:w.interval??6}),...(w.result && {result:w.result})})}))}
  }
  if (action==='list') return summary()
  if ((/[?？]/u.test(prompt) && !/(?:请|帮我|替我).{0,6}(?:关注|跟进|留意|订阅)/u.test(prompt)) ||
      /[「“『"\x60][^」”』"\x60]*(?:关注|跟进|留意|订阅|watch)|(?:不要|别|无需|不用|取消|不再)(?:再)?(?:添加|创建|修改|恢复|暂停|结束|解决|结案|检查|刷新)|(?:能否|是否|有没有|如何|怎么).{0,12}(?:关注|跟进|订阅)/iu.test(prompt))
    throw Error('请先确认要进行的调整。')
  const state=summary()
  const mentions=(target:string)=>scope(prompt).includes(scope(target))
  const body:Record<string,unknown>={id,op:'activity',action,activityVersion:state.version}
  if (action==='add') {
    if (typeof kind!=='string' || !Object.hasOwn(watchSources,kind))
      throw Error('请选择支持的关注来源：'+Object.keys(watchSources).join('、')+'。')
    if (typeof subject!=='string' || !subject.trim() || /取消|停[止掉]|暂停|不[再用要]|别|无需|能否|怎么样|哪些|如何|关闭关注/u.test(prompt))
      throw Error('请先明确要持续关注的具体对象。')
    if (kind==='npm') {
      if (!npmTarget(work,subject)) throw Error('npm 下载量的 subject 需为本人指定的公开包名或前缀（例如 @scope/dsh-*），多个包用英文逗号分隔。')
    } else if ((kind==='github' || kind==='topic') && issues.test(prompt) && /github|[\w-]+\/[\w-]+/iu.test(prompt)) {
      throw Error('GitHub Issue 和 PR 请用 kind=issues。')
    } else if (!(kind==='issues'?issueTarget(prompt,subject):mentions(subject))) {
      throw Error(kind==='topic'?'topic 只能填写本人原话中的聊天关键词。联网检查请按数据来源选 kind，例如 npm 下载量用 kind=npm。':'请确认本人指定的关注对象。')
    }
    body.kind=kind
    body.subject=subject
    if (kind!=='topic') {
      body.auto=kind!=='npm' && args.interval===undefined
      if (args.interval!==undefined) body.interval=args.interval
      body.notify=state.notificationMode!=='session' || /通知|告诉我|提醒我|跟我说/u.test(prompt)
    }
  } else {
    const watch=state.watches.find(w=>w.id===watchId)
    if (version!==state.version || !watch || !mentions(watch.subject)) throw Error('请先查看最新列表并确认具体关注对象。')
    if (watch.resolved || watch.paused || (watch.pinned && action!=='check')) throw Error('这件事已暂停、结束或置顶，请在持续关注中调整。')
    if (action==='check' ? !/检查|查一下|刷新|看看|更新|check/iu.test(prompt) :
        action==='pause' ? !/暂停|停止|取消|别再|不用再|停掉|pause/iu.test(prompt) :
        !/结束|解决|完成|结案|resolve/iu.test(prompt)) throw Error('请确认本次调整。')
    body.watchId=watchId
  }
  store.change('mind',body,'concerns')
  return summary()
}

export function concernTool(store:Roster,access:ToolAccess<Work>) {
  return scopedTool(access,{
    name:toolNames.concerns,title:'持续关注',
    denied:'请在已授权的本人会话中管理持续关注。',
    guidance:'持续关注用 tool='+toolNames.concerns+'，不能用 web_fetch 代替。新建直接传 arguments={action:"add",kind:"issues",subject:"owner/repo"}，GitHub Issue/PR 也支持 owner/dsh-*。npm 下载用 kind="npm" 和包名或 @scope/dsh-*，默认每日查。其他外部来源由模型自动计划。已有项先用 arguments.action=list，调整传 version、watchId。以工具成功返回的列表为准。',
    description:'list 查列表，add 新建。subject 只填具体对象。issues 查 GitHub Issue 和 PR，填 owner/repo 或 owner/dsh-*。github 只查正式版。npm 查公开包下载量和发版时间，填包名、英文逗号分隔的包名或 @scope/dsh-*，按 UTC 日统计，不能得出独立用户数。topic 只记本人日后提及的原文关键词，file 为同伴目录内相对路径，qzone 为 QQ 空间，notice 为已授权群号。外部来源首次建立基准，interval 可指定固定小时数，变化通知沿用已有去向。暂停、结束或立即检查时先 list，再传 version 与 watchId。只按本人原话授权，返回列表确认前不能说已记下。',
    parameters:{type:'object',required:['action'],additionalProperties:false,properties:{
      action:{type:'string',enum:operations},kind:{type:'string',enum:Object.keys(watchSources)},interval:{type:'integer',enum:[6,12,24,48]},
      subject:{type:'string',maxLength:180},version:{type:'integer',minimum:0},watchId:{type:'string'},
    }},
    execute:(work,args)=>manageConcern(store,work,args as Record<string,unknown>),
  })
}
