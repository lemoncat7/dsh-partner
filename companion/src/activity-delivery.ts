import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { Session, SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { safeLetter } from './care-runtime.js'
import { hostLlm } from './host-llm.js'

const producer='plugin:@lemoncat7/dsh-companions'
const prefix='companions-activity-'
type Activity={id:string;at:number;text:string;kind?:string}
export function safeActivity({at,id,text,kind}:Activity) {
  return !!id && Number.isSafeInteger(at) && at>0 && typeof text==='string' && !!text.trim() &&
    (kind==='update'?text.length<=512:safeLetter(text)) &&
    !/[\x00-\x08\x0b-\x1f\p{Bidi_Control}]|ATTACHMENT:|!\[|\]\(|\[CQ:|https?:\/\/|<[^>]+>/iu.test(text)
}
type Log=Session & {readEvents?(start:number,end:number):Promise<readonly SessionEvent[]>}
type Receipt={message:UserMessage;pending?:Promise<boolean>;dirty:boolean}
type Receipts={through:number;items:Map<string,Receipt>}
const receipts=new WeakMap<Session,Receipts>()

function remember(seen:Receipts,message:UserMessage,dirty=false):Receipt {
  const receipt={message,dirty}
  seen.items.set(message.id,receipt)
  if (seen.items.size>32) seen.items.delete(seen.items.keys().next().value!)
  return receipt
}

// The scheduler persists its claim before delivery. Only check a short tail
// for a concurrent append or a reload just after the host committed it.
async function recent(ctx:Context,log:Log,end:number,signal:AbortSignal) {
  let seen=receipts.get(log)
  if (!seen) {
    seen={through:log.inheritedEventCount,items:new Map()}
    receipts.set(log,seen)
  }
  const floor=Math.max(seen.through,end-96)
  if (end>floor) {
    signal.throwIfAborted()
    // 0.3 reads live memory. Older controllers can serve one passive page.
    const events=log.readEvents ? await log.readEvents(floor,end) :
      (await ctx.sessionController.events({address:{kind:'session',sessionId:log.id},
        throughSeq:end-1,maxMessages:8},signal)).records.slice(-96).map(record=>record.event as unknown as SessionEvent)
    const first=end-events.length
    if (!events.length || first<0 || events.some((event,i)=>event.seq!==first+i))
      throw Error('主会话记录不完整。')
    for (const event of events)
      if (event.seq>=floor && event.type==='user/message' && event.surfaceOp==='append' &&
          event.data.id.startsWith(prefix) && event.data.source.kind===producer && event.data.source.form==='notice')
        remember(seen,event.data)
  }
  seen.through=Math.max(end,seen.through)
  return seen
}

// A Session may still be live without a mounted browser or an attached
// Agent. Only write to it if DSH also confirms its durable inbox is empty.
function idle(ctx:Context,log:Session) {
  const agents=ctx.get('agents')
  const boundary=agents?.turnBoundaryOf(log)
  if (!agents || !boundary || boundary.lastTurn<1 || boundary.openTurnStartSeq!==null) return false
  const agent=agents.get(log.id)
  if (agent) return agent.session===log && agent.status==='idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length
  const projections=ctx.get('sessionProjections') as {getProjections?(session:Session,keys:string[]):{
    asOfSeq:number;error?:unknown;values:{inbox?:{'next-turn':unknown[];'next-step':unknown[]}}
  }}|undefined
  const state=projections?.getProjections?.(log,['inbox'])
  return state?.asOfSeq===log.seq-1 && !state.error && state.values.inbox?.['next-step'].length===0 &&
    state.values.inbox['next-turn'].length===0
}

// valid() owns the exact companion, workspace and opt-in. A detached log
// stays cold. Never send, queue, follow up, or synthesize a model settlement.
export async function deliverActivity(ctx:Context,session:string,entry:Activity,valid:()=>boolean,signal:AbortSignal):Promise<boolean> {
  const {id,at,text,kind}=entry
  const update=kind==='update'
  if (!session || !safeActivity(entry)) return false
  try {
    const sid=session as SessionId
    const allowed=()=>!signal.aborted && !ctx.workspaceRegistry.archivedSessionIds.includes(sid) && valid()
    if (!allowed()) return false
    const sessions=ctx.get('sessions')
    const log=sessions?.get(sid)
    if (!sessions || !log || log.id!==sid || log.header.origin==='subagent' || !idle(ctx,log)) return false
    const end=log.seq
    const seen=await recent(ctx,log,end,signal)
    if (!allowed() || sessions.get(sid)!==log || !idle(ctx,log)) return false
    const receipt=prefix+createHash('sha256').update(JSON.stringify([session,id])).digest('hex')
    const label=update?'持续关注':'同伴留言'
    const body='【'+label+'】\n'+text
    let prior=seen.items.get(receipt)
    if (prior) {
      const part=prior.message.content[0]
      if (part?.type!=='text' || part.text!==body) return false
    } else {
      const sdk=hostLlm()
      if (!sdk?.createUserMessage || log.seq!==end) return false
      const preview=update ? text.replace(/^(.{48}).+? 有更新\n/u,'$1… 有更新\n') : text
      const line=label+' · '+preview.trim().replace(/\s+/gu,' ')
      const summary=line.length<=120 ? line : line.slice(0,119).replace(/[\uD800-\uDBFF]$/u,'')+'…'
      const message=sdk.createUserMessage({
        source:{kind:producer,form:'notice',summary,activityAt:at},
        content:[{type:'text',text:body}],
      })
      const saved=log.append('user/message',{...message,id:receipt as UserMessage['id']},{surfaceOp:'append'})
      prior=remember(seen,saved.data,true)
      seen.through=log.seq
    }
    if (!prior.dirty) return true
    // Concurrent attempts share the checkpoint. Only an unconfirmed flush
    // may run again, never the append that preceded it.
    prior.pending??=sessions.flush(log).then(()=>{
      prior.dirty=false
      return true
    }).finally(()=>{delete prior.pending})
    return await prior.pending
  } catch {
    // Session disposal, cancellation or a failed persistence checkpoint.
    // A retry with the original activity ID cannot append a second notice.
    return false
  }
}
