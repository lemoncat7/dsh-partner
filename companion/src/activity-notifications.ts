import type { NotificationTarget, NotificationOption, NotifyResult } from './channel-notify.js'
import { httpError } from './http.js'

export type Preferences={mode:'session'|'recent'|'selected';targets:NotificationTarget[]}
export type Notice={channel:NotificationTarget['channel']|'recent';binding?:string;status:NotifyResult|'pending'}
export type Receipt={target:NotificationTarget;status:NotifyResult}
export const localOnly:Preferences={mode:'session',targets:[]}
const match=(a:NotificationTarget,b:Notice|NotificationTarget)=>a.channel===b.channel && a.binding===b.binding

// Keep exactly the bindings the owner approved, including in recent mode.
// A later channel addition, rebind or removal must not redirect old consent.
export function preferences(body:Record<string,unknown>,options:NotificationOption[]):Preferences {
  const {mode,targets}=body
  if (!Array.isArray(targets) || targets.length>2 || (mode!=='session' && mode!=='recent' && mode!=='selected') ||
      (mode==='session')!==(targets.length===0))
    throw httpError(400,'请选择主动通知的去向。')
  if (mode==='session') return localOnly
  const stale=()=>httpError(409,'私聊绑定已变更，请重新确认通知去向。')
  const chosen:NotificationTarget[]=[]
  for (const target of targets) {
    const option=options.find(o=>target && o.binding && match(o,target))
    if (!option || chosen.some(c=>c.channel===option.channel)) throw stale()
    chosen.push({channel:option.channel,binding:option.binding})
  }
  if (mode==='recent' && chosen.length!==options.filter(o=>o.binding).length) throw stale()
  return {mode,targets:chosen}
}

export function reserveNotices(prefs:Preferences,options:NotificationOption[]):Notice[] {
  const recent=options.find(o=>o.recent)
  if (prefs.mode==='recent' && (!recent || !prefs.targets.some(t=>match(t,recent)))) {
    return [{channel:'recent',status:'missed'}]
  }
  return prefs.targets.filter(t=>prefs.mode==='selected' || match(t,recent!)).map(t=>({
    ...t,status:options.some(o=>o.ready && match(o,t))?'pending':'missed',
  }))
}

export function permitted(prefs:Preferences,notices:Notice[],target:NotificationTarget,options:NotificationOption[]) {
  return notices.some(n=>n.status==='pending' && match(target,n)) &&
    reserveNotices(prefs,options).some(n=>n.status==='pending' && match(target,n))
}

export function settle(notices:Notice[],receipts:Receipt[]):Notice[] {
  return notices.map(n=>n.status==='pending'
    ? {channel:n.channel,status:receipts.find(r=>match(r.target,n))?.status??'unknown'}
    : n)
}
