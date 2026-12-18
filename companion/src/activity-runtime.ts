import type { Context } from '@deepseek-ai/cordis'
import type { AgentDefaultModelConfig } from '@deepseek-ai/dsh-agent-default-model'
import type { ActivityJob, ActivityResult, IdleResult } from './activity.js'
import type { AccountJournal } from './journal.js'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Channels } from './channels.js'
import type { Bilibili } from './bilibili/index.js'
import type { WebSearch } from './idle-explore.js'
import { idleVisits } from './idle-options.js'
import { decideIdle, idleMemory } from './idle-decision.js'
import { readActivityFile } from './activity-file.js'
import { inspectIssues } from './activity-github.js'
import { inspectNpm } from './activity-npm.js'
import { planNext } from './concern-plan.js'
import type { Receipt } from './activity-notifications.js'
import { readActivityQQ } from './activity-qq.js'
import { deliverActivity, safeActivity } from './activity-delivery.js'
import type { Roster } from './roster.js'

type Task=NonNullable<ReturnType<Roster['runningActivity']>>
type Active={job:ActivityJob; token:string; task:Task; stop:AbortController; submitted:boolean; confirmed?:IdleResult}
const failed={kind:'failed'} as const
const maxBytes=512*1024
const idleTimeout=45_000

// Only the explicitly selected public repository is sent. No host session,
// private profile, GitHub credential, arbitrary URL, or release body is used.
async function release(watch:NonNullable<Task['watch']>,signal:AbortSignal):Promise<ActivityResult> {
  const response=await fetch('https://api.github.com/repos/'+watch.subject+'/releases/latest',{
    signal,redirect:'error',credentials:'omit',
    headers:{accept:'application/vnd.github+json','user-agent':'dsh-companions',...(watch.etag && {'if-none-match':watch.etag})},
  })
  const etag=response.headers.get('etag')??watch.etag
  const cache=etag && /^(?:W\/)?"[!#-~]{1,160}"$/.test(etag)?{etag}:{}
  if (response.status===304 && watch.result) return {kind:'release',tag:watch.result,...cache}
  if (!response.ok || !response.body || Number(response.headers.get('content-length'))>maxBytes) {
    await response.body?.cancel()
    return failed
  }
  const reader=response.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try {
    for (;;) {
      const {done,value}=await reader.read()
      if (done) break
      if ((size+=value.byteLength)>maxBytes) {await reader.cancel();return failed}
      chunks.push(value)
    }
  } finally {reader.releaseLock()}
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const tag=data?.tag_name
  if (data?.draft || data?.prerelease || typeof tag!=='string' || !/^[\p{L}\d][\p{L}\d._+\/-]{0,79}$/u.test(tag)) return failed
  return {kind:'release',tag,...cache}
}

async function idle(ctx:Context,store:Roster,journal:Pick<AccountJournal,'recall'|'idleContext'>,active:Active,
    valid:()=>boolean,signal:AbortSignal,channels?:Reader,bilibili?:Bilibili):Promise<ActivityResult> {
  const {job,task,token}=active
  const selection=(ctx.get('agentDefaultModel') as AgentDefaultModelConfig|undefined)?.currentSelection()
  const llm=ctx.get('llm') as Context['llm']|undefined
  const profile=store.brainProfile(job.id)
  if (!profile || !task.history) return failed
  const deadline=Date.now()+idleTimeout
  const brain=await idleMemory(journal,job.id,profile)
  signal.throwIfAborted()
  if (!job.manual && brain.lastPrivateAt) {
    const until=brain.lastPrivateAt+task.contactDelayMs
    if (until>Date.now()) return {kind:'deferred',until}
  }
  if (!valid()) return failed
  const model=selection?.provider && selection.model && llm?
    {llm,selection:{provider:selection.provider,model:selection.model}}:undefined
  const visits=idleVisits({id:job.id,manual:!!job.manual,task,signal,token,channels,bilibili,
    web:ctx.get('web') as WebSearch|undefined,
    mood:store.publicMood(job.id),valid,onSubmit:()=>{active.submitted=true}},model)
  if (!task.modes.includes('letter') && !task.modes.includes('creation')) {
    if (!visits.size) return failed
    if (visits.size===1 && (visits.has('qzone') || visits.has('social'))) return visits.values().next().value!.run()
  }
  if (!model) return failed
  return decideIdle(model,task,profile,brain,!!store.groupExpression(job.id)?.manual,visits,valid,signal,deadline,
    entry=>{active.confirmed=entry})
}

type Reader=Pick<Channels,'snowluma'> & Partial<Pick<Channels,'notificationOptions'|'notify'>>
async function inspect(id:string,watch:NonNullable<Task['watch']>,signal:AbortSignal,channels?:Reader,path?:string):Promise<ActivityResult> {
  if (watch.kind==='issues') return inspectIssues(watch,signal)
  if (watch.kind==='npm') return inspectNpm(watch,signal)
  if (watch.kind==='github') return release(watch,signal)
  if (watch.kind==='file' && path) {
    try { return {kind:'change',...await readActivityFile(path,id,watch.subject,signal)} }
    catch (error) {
      if (watch.fingerprint && error instanceof Error && 'code' in error && error.code==='ENOENT')
        return {kind:'change',fingerprint:'missing',text:'文件已移除或改名。'}
      return failed
    }
  }
  const {kind,subject,scope}=watch
  if (!channels || !scope || (kind!=='qzone' && kind!=='notice')) return failed
  return {kind:'change',...await readActivityQQ(channels,id,{kind,subject,scope},signal)}
}

// A cancelled stream may never resolve. Keep the timer and the other
// partners independent even when a host adapter ignores its abort signal.
async function bounded<T>(signal:AbortSignal,run:()=>Promise<T>) {
  signal.throwIfAborted()
  let reject!:()=>void
  const aborted=new Promise<never>((_,fail)=>{reject=()=>fail(signal.reason)})
  signal.addEventListener('abort',reject,{once:true})
  try { return await Promise.race([run(),aborted]) }
  finally { signal.removeEventListener('abort',reject) }
}

export function registerActivity(ctx:Context,store:Roster,journal:Pick<AccountJournal,'recall'|'idleContext'>,
    channels?:Reader,workspace?:Workspace['id'],bilibili?:Bilibili) {
  const lifetime=new AbortController()
  const options=(id:string)=>channels?.notificationOptions?.(id)??[]
  store.notificationOptions=options
  const busy=new Set<string>(), active=new Set<Active>()
  let timer:NodeJS.Timeout|undefined, retryAt=0, failures=0
  function valid(a:Active):boolean {
    if (lifetime.signal.aborted || a.stop.signal.aborted) return false
    const current=store.runningActivity(a.job,a.token)
    return !!current && current.version===a.task.version && (!!a.job.watchId || (current.mind===a.task.mind &&
      current.route===a.task.route && current.modes?.join()===a.task.modes?.join() && JSON.stringify(current.topics)===JSON.stringify(a.task.topics)))
  }
  function delay() {
    failures=Math.min(failures+1,6)
    retryAt=Date.now()+Math.min(300_000,10_000*2**(failures-1))
    ctx.logger?.warn('同伴活动暂时无法保存，稍后自动重试。')
  }
  function schedule() {
    if (lifetime.signal.aborted) return
    if (timer) clearTimeout(timer)
    timer=undefined
    try {
      for (const a of active) if (!valid(a)) a.stop.abort()
      if (busy.size>=2) return
      const now=Date.now()
      const due=retryAt>now?retryAt:store.nextActivity(now,busy)?.at
      if (due!==undefined) timer=setTimeout(run,Math.max(0,Math.min(2_147_483_646,due-now))).unref()
    } catch {
      delay()
      timer=setTimeout(schedule,retryAt-Date.now()).unref()
    }
  }
  async function deliver(id:string,item:NonNullable<ReturnType<Roster['finishActivity']>>) {
    const local=async()=>{
      if (!workspace || !item.delivery) return false
      const session=store.linkedSession(id) as SessionId|undefined
      if (!session) return false
      const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(8000)])
      const eligible=()=>!signal.aborted && !!ctx.workspaceRegistry.get(workspace)?.sessionIds.includes(session) &&
        !ctx.workspaceRegistry.archivedSessionIds.includes(session) && store.canDeliver(id,item.id,session)
      return await bounded(signal,()=>deliverActivity(ctx,session,item,eligible,signal)) && eligible()
    }
    // A missing, archived or busy main session must never prevent direct
    // delivery. Each destination was reserved with the activity in SQLite.
    const jobs:Promise<Receipt>[]=[]
    for (const {channel,binding,status} of item.notices??[]) {
      if (channel==='recent' || !binding || status!=='pending') continue
      const target={channel,binding}
      const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(31_000)])
      const eligible=()=>!signal.aborted && store.canNotify(id,item.id,target)
      const send=async():Promise<Receipt>=>{
        if (!channels?.notify || !safeActivity(item) || !eligible()) return {target,status:'missed'}
        const result=await bounded(signal,()=>channels.notify!(id,target,item.text,signal,eligible))
        return {target,status:result}
      }
      jobs.push(send().catch(()=>({target,status:'unknown' as const})))
    }
    const [sent,receipts]=await Promise.all([local().catch(()=>false),Promise.all(jobs)])
    if (!lifetime.signal.aborted && (sent || receipts.length)) store.delivered(id,item.id,sent,receipts)
  }
  async function run() {
    timer=undefined
    if (lifetime.signal.aborted || busy.size>=2) return
    let executing:string|undefined
    try {
      const now=Date.now(), job=store.nextActivity(now,busy)
      if (!job || job.at>now) return
      executing=job.id
      busy.add(job.id)
      // Commit a unique claim before external I/O. An interrupted claim
      // consumes its slot without repeating any model call or delivery.
      const token=store.claimActivity(job,now)
      if (!token || lifetime.signal.aborted) return
      let result:ActivityResult=failed
      const task=!job.interrupted && store.runningActivity(job,token)
      if (task) {
        const current:Active={job,token,task,stop:new AbortController(),submitted:false}
        active.add(current)
        const timeout=!task.watch?idleTimeout:task.watch.kind==='issues' || task.watch.kind==='npm'?60_000:15_000
        const signal=AbortSignal.any([current.stop.signal,AbortSignal.timeout(timeout)])
        try {
          const answer=await bounded(signal,()=>task.watch?inspect(job.id,task.watch,signal,channels,
            workspace && task.watch.kind==='file'?ctx.workspaceRegistry.get(workspace)?.path:undefined)
            :idle(ctx,store,journal,current,()=>valid(current),signal,channels,bilibili))
          if (!signal.aborted && valid(current)) {
            if (task.watch?.auto && (answer.kind==='release' || answer.kind==='change' || answer.kind==='issues')) {
              const planning=AbortSignal.any([current.stop.signal,AbortSignal.timeout(35_000)])
              const next=await planNext(ctx,task.watch,answer,task.zone,planning).catch(()=>undefined)
              if (next) answer.schedule=next
            }
            if (valid(current)) result=answer
          }
        } catch { /* Never expose transport details or partial model output. */ }
        finally { active.delete(current) }
        // A chat can interrupt the optional note after a platform already
        // confirmed the visit. Keep only that receipt, never the pending note.
        if (!job.watchId) {
          const revoked=!valid(current)
          if (revoked || signal.aborted) result=current.confirmed ??
            (current.submitted?{kind:'unknown'}:revoked?{kind:'deferred'}:failed)
        }
      }
      if (lifetime.signal.aborted) return
      const item=store.finishActivity(job,token,result)
      failures=0
      if (item) await deliver(job.id,item)
    } catch {
      if (!lifetime.signal.aborted) delay()
    } finally {
      if (executing) busy.delete(executing)
      schedule()
    }
  }
  const detach=store.onIdleChange(schedule)
  store.listeners.add(schedule)
  schedule()
  return ()=>{
    lifetime.abort()
    if (timer) clearTimeout(timer)
    for (const a of active) a.stop.abort()
    store.listeners.delete(schedule)
    if (store.notificationOptions===options) delete store.notificationOptions
    detach()
  }
}
