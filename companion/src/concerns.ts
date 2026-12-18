import { validWatchPath } from './activity-file.js'
import { validIssueSubject, type IssueState } from './activity-github.js'
import { validNpmSubject } from './activity-npm.js'
import { randomUUID } from 'node:crypto'
import type { qqSources } from './activity-qq.js'
import { httpError } from './http.js'
import { canStoreExchange } from './memory.js'

export type Access={rolePaused:boolean; memory:boolean; bili?:string[]; qq:ReturnType<typeof qqSources>}
export const watchSources={topic:'本人提及',github:'GitHub 正式版',issues:'GitHub Issue 和 PR',npm:'npm 下载量',notice:'群公告',qzone:'空间动态',file:'专属文件'}
export type Watch = {
  id:string; kind:keyof typeof watchSources; subject:string; paused:boolean; since:number
  github?:IssueState; auto?:boolean; plan?:string; lastSuccessAt?:number; unchanged?:number
  checkedAt?:number; nextAt?:number; result?:string; failures?:number; etag?:string; claim?:string; direct?:boolean
  interval?:number; scope?:string; fingerprint?:string; pinned?:boolean; resolved?:boolean; notify?:boolean
  history?:{at:number;action:string}[]
}
export const hour=3_600_000, cooldown=300_000
export const key=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu,'')
export const same=(a:string,b:string)=>key(a)===key(b)
export const period=(w:Watch)=>(w.interval??6)*hour
export const qqChanged='QQ 账号或读取范围已变更，请重新编辑确认。'

export function blocked(w:Watch,{rolePaused,memory,qq}:Access) {
  if (rolePaused) return '角色已停用。'
  if (w.kind==='topic' && !memory) return '记忆已关闭，已停止记录本人提及。'
  if (w.kind==='notice') {
    if (!qq.groups.includes(w.subject)) return '请在 QQ 开启群聊并授权读取该群公告。'
    if (!w.scope || w.scope!==qq.scope) return qqChanged
  }
  if (w.kind==='qzone') {
    if (!qq.space) return '请在 QQ 授权读取空间动态或说说列表。'
    if (!w.scope || w.scope!==qq.spaceScope) return qqChanged
  }
}
function validate(w:Watch,access:Access) {
  if (w.kind==='github') {
    if (w.subject.length>140 || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/(?!\.{1,2}$)[a-z\d_.-]{1,100}$/i.test(w.subject))
      throw httpError(400,'请填写公开 GitHub 仓库，例如 owner/repo。')
  } else if (w.kind==='issues') {
    if (!validIssueSubject(w.subject)) throw httpError(400,'请填写公开 GitHub 仓库或前缀，例如 owner/repo 或 owner/dsh-*。')
  } else if (w.kind==='npm') {
    if (!validNpmSubject(w.subject)) throw httpError(400,'请填写公开 npm 包名、以逗号分隔的包名或 @scope/前缀*。')
  } else if (w.kind==='file') {
    if (!validWatchPath(w.subject) || !canStoreExchange(w.subject)) throw httpError(400,'请填写专属目录中的文件相对路径。')
  } else if (w.kind==='topic') {
    if ([...key(w.subject)].length<2 || [...w.subject].length>60 || !canStoreExchange(w.subject))
      throw httpError(400,'请填写 2 至 60 字的关键词，请勿包含敏感信息。')
  } else if (w.kind==='notice') w.scope=access.qq.scope
  else if (w.kind==='qzone' && w.subject==='QQ 空间') w.scope=access.qq.spaceScope
  else throw httpError(400,'请选择有效的来源。')
  const reason=blocked(w,access)
  if (reason) throw httpError(409,reason)
}
function flag(value:unknown,previous=false) {
  if (value===undefined) return previous
  if (typeof value!=='boolean') throw httpError(400,'请检查关注设置。')
  return value
}
function record(w:Watch,action:string,at:number) {
  return {...w,history:[{at,action},...w.history??[]].slice(0,12)}
}
export function changeWatch(list:Watch[],b:Record<string,unknown>,access:Access,now:number) {
  const {action,watchId,subject}=b
  const old=action==='add'?undefined:list.find(w=>w.id===watchId)
  if (!old && action!=='add') throw httpError(400,'请选择关注的事项。')
  if ((action==='add' || (action==='restore' && old?.resolved)) && list.filter(w=>!w.resolved).length>=8)
    throw httpError(409,'最多同时关注 8 件事，请先结束一件。')
  if (action==='remove') return {list:list.filter(w=>w!==old),forget:old!.id}
  let w:Watch
  let forget:string|undefined
  if (action==='add' || action==='edit') {
    if (typeof subject!=='string' || !subject.trim() || /[\p{C}<>]/u.test(subject)) throw httpError(400,'请填写关注内容。')
    if (old && b.kind!==old.kind) throw httpError(400,'修改来源类型请新建关注。')
    const kind=b.kind as Watch['kind']
    w={id:old?.id??randomUUID(),kind,subject:subject.trim(),paused:old?.paused??false,since:now}
    validate(w,access)
    if (kind==='npm') w.subject=w.subject.split(',').map(s=>s.trim()).sort().join(',')
    const text=w.subject
    if (list.some(other=>other!==old && other.kind===kind &&
      (kind==='topic'?same(other.subject,text):kind==='file'?other.subject===text:other.subject.toLowerCase()===text.toLowerCase())))
      throw httpError(409,'已有相同关注，请从原事项继续。')
    if (old) {
      if (text===old.subject && old.scope===w.scope) w={...old}
      else {
        // A new target must establish its own baseline. Never transfer a
        // cached ETag, unread quote, delivery or request across bindings.
        forget=old.id
        w.resolved=!!old.resolved
        w.history=old.history??[]
      }
    }
    w.pinned=flag(b.pinned,old?.pinned)
    if (w.kind!=='topic') {
      const interval=b.interval??old?.interval??(kind==='npm'?24:6)
      if (typeof interval!=='number' || ![6,12,24,48].includes(interval)) throw httpError(400,'请选择检查间隔。')
      w.interval=interval
      w.auto=flag(b.auto,old?.auto)
      w.notify=flag(b.notify,old?.notify)
      if (!w.auto) delete w.plan
      if (!w.checkedAt) w.nextAt=now
      else if (w.auto && (!old?.auto || w.claim)) w.nextAt=Math.max(now,w.checkedAt+cooldown)
      else if (!w.auto && (old?.auto || interval!==(old?.interval??6) || w.claim)) w.nextAt=Math.max(now,w.checkedAt+period(w))
    }
    delete w.claim
    w=record(w,action,now)
  } else {
    if (!old) throw httpError(400,'请选择关注的事项。')
    w={...old}
    if (action==='pin') {
      w.pinned=flag(b.pinned,!w.pinned)
      if (!!old.pinned===w.pinned) return {list}
      w=record(w,w.pinned?'pin':'unpin',now)
    } else if (action==='resolve' || action==='restore' || action==='pause' || action==='resume') {
      if (w.resolved && action!=='restore') throw httpError(409,'这件事已经结束。')
      if (action==='restore' && !w.resolved) throw httpError(409,'这件事仍在关注中。')
      if (action==='resolve' && list.filter(item=>item.resolved).length>=8) throw httpError(409,'已保留 8 件结束的事项，请先移除一件。')
      if (!w.resolved && action!=='resolve' && w.paused===(action==='pause')) return {list}
      w.resolved=action==='resolve'
      w.paused=w.resolved || action==='pause'
      w.since=now
      delete w.claim
      if (!w.paused) {
        const reason=blocked(w,access)
        if (reason) throw httpError(409,reason)
        if (w.kind!=='topic') w.nextAt=Math.max(now,(w.checkedAt??0)+cooldown)
      }
      w=record(w,action,now)
    } else if (action==='check' && w.kind!=='topic' && !w.paused && !w.claim && !w.resolved) {
      const reason=blocked(w,access)
      if (reason) throw httpError(409,reason)
      if (w.checkedAt && now-w.checkedAt<cooldown) throw httpError(409,'请在上次检查五分钟后再试。')
      w.nextAt=now
    } else throw httpError(400,'当前不能执行此操作。')
  }
  return {list:old?list.map(item=>item===old?w:item):[w,...list],forget}
}
