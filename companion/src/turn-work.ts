import type { Context } from '@deepseek-ai/cordis'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Roster } from './roster.js'
import type { Channels } from './channels.js'
import { hostLlm } from './host-llm.js'
import { SessionTools } from './scoped-tool.js'
import { registerWorkTools } from './tools/work.js'
import { confirmation } from './model-stream.js'
import { backgroundActive } from './work-route.js'
import { changed, handoff, taskVoice } from './work-handoff.js'
import { resendWechat } from './channel-runtime/wechat-resend.js'
import { bindWorkTurns, type WorkServices } from './work-turns.js'
import { usesReferences } from './tools/execution.js'
export type { WorkServices } from './work-turns.js'

const queuedReason='本次调用未在前台执行，正在检查能否转交，后台尚未启动。'

export function registerWork(ctx:Context,workspaceId:Workspace['id'],store:Roster,channels?:Pick<Channels,'snowluma'>,
    shared?:SessionTools,services:WorkServices={}) {
  const tools=shared??new SessionTools()
  const binding=bindWorkTurns(ctx,workspaceId,store,tools,channels,services)
  const {turns,current}=binding

  // The same host marker protects the identity stream. A nested model call
  // cannot dispatch pending work, even if it copies the parent's session ID.
  const stream=ctx.on('llm/stream',function(options,next){
    const session=options.sessionId
    const work=session && turns.get(session as SessionId)
    if (!work || !work.admitted || options.purpose!==undefined || !hostLlm()?.isAgentLoopRequest(options)) return next()
    if (!work.signed && !work.route?.group) work.history.messages=options.messages
    work.signed=true
    if (work.route?.group) work.route.toolGuidance=[tools.guidance(work.agent),
      work.schedule && work.route.verifiedGroupOwner && backgroundActive(work.agent) &&
        '本群当前发言者有尚未结束的后台任务，不能从中推断具体内容。'
    ].filter(Boolean).join('\n')
    const spoken=work.route?.voice?.transcript
    if (spoken && work.valid()) return confirmation(Promise.resolve(spoken))
    if (!work.schedule?.queued && !work.resend && !work.started) return next()
    let usage:TokenUsage|undefined
    if (!work.started) {
      const voice=taskVoice(ctx,store,this,work,options)
      voice.onUsage=value=>{usage=value}
      work.started=work.resend?resendWechat(store,work,voice,work.resend,options.messages,options.signal):
        handoff(ctx,store,work,voice,(child,calls)=>grantChild(work,child,calls),options.signal)
    }
    return confirmation(work.started,()=>usage)
  },{prepend:true})

  const grantChild=registerWorkTools(tools,store,turns,current,!!channels,!!services.bilibili)
  const detach=shared?undefined:tools.mount(ctx)

  // Reserve each foreground action synchronously, before any await. Only
  // the first two short calls run here, even when dispatched in parallel.
  const before=ctx.on('tools/pre-execute',async(exec,next)=>{
    const work=current(exec.agent)
    if (!work) return next()
    if (work.started || work.resend || work.route?.voice?.closed) return {kind:'deny',reason:'本轮已进入回复阶段。'}
    // In-memory binding and signal checks for ordinary calls. Recheck the
    // durable transport before private media, handoff and each delivery.
    const references=usesReferences(exec.name)
    if (!work.valid(references)) return {kind:'deny',reason:changed}
    const {name,arguments:args,token}=exec
    const {schedule}=work
    const route=schedule?.reserve(token,name,args)
    if (route==='denied') return {kind:'deny',reason:'未交接。请核对本轮可用操作及参数。'}
    if (schedule && route==='background') {
      const {reason,code}=schedule.review(work.prompt)
      return {kind:'deny',reason:reason??queuedReason,info:{name:'CompanionHandoff',code}}
    }
    if (references) {
      const reason=await work.images.check(args)
      if (reason || !work.valid()) return {kind:'deny',reason:reason||changed}
    }
    return next()
  },{prepend:true})
  const after=ctx.on('tools/result',(exec,result)=>{
    const work=current(exec.agent)
    if (!work) return
    if (!work.route && !result.isError) work.outputs.record(exec.name,result.value)
    work.schedule?.record(exec.token,result.content,!!result.isError)
  })
  return ()=>{
    stream();before();after();detach?.()
    binding.dispose()
  }
}
