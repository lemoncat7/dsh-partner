import { taskFailure } from './task-state.js'
import { usesReferences } from './tools/execution.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { ChannelAnswer } from './channel-types.js'
import type { Roster } from './roster.js'
import type { TurnFiles } from './turn-files.js'
import type { createImagePolicy } from './image-policy.js'
import type { WorkCall, WorkSchedule } from './work-schedule.js'
import { backgroundFailure, liveParent, startNativeBackground, type BackgroundResult } from './native-background.js'
import { foregroundDelivery } from './foreground-delivery.js'
import { requestPlatform } from './channel-request.js'
import { groupReplyCheck } from './memory.js'
import { taskUpdates } from './task-input.js'
import { taskReply, type TaskVoice, type TaskOutcome } from './task-reply.js'
import { deliveryPersonas, observeBackground, turnPersonas, type WorkRoute } from './work-route.js'
import { publicFeeling } from './channel-reply.js'
import { moodLabels } from './emotion.js'
import { localReplyStyle } from './reply-style.js'

export const changed='原会话或伙伴设定已变更。'
export interface Handoff {
  agent:Agent
  partner:string
  route:WorkRoute|undefined
  firstId:string
  prompt:string
  requestedAt?:number
  valid(transport?:boolean):boolean
  signal:AbortSignal
  images:ReturnType<typeof createImagePolicy>
  outputs:TurnFiles
  schedule:WorkSchedule|undefined
  // Installed only after a real child has taken ownership of the resources.
  release?:()=>void
}

export function taskVoice(ctx:Context,store:Roster,llm:LlmRuntime,work:Handoff,options:GenerateOptions):TaskVoice {
  const {provider,model,reasoningEffort,signal}=options
  const {route,partner,agent}=work
  const sid=agent.session.id
  const profile=store.channelProfile(partner)
  const group=route?.group
  const channel=requestPlatform(route?.requestId)
  const source=turnPersonas.get(ctx)
  const localVoice=()=>{
    const binding=store.binding(sid)
    return binding && [binding.chat,localReplyStyle(binding.replyInstructions)].filter(Boolean).join('\n')
  }
  const persona=group?route.publicPersona||'你是群聊中的'+profile.entry.name+'。只说公开信息。':
    source?source(sid,signal):localVoice()
  if (!persona) throw Error(changed)
  return {
    llm,selection:{provider,model,...(reasoningEffort!==undefined && {reasoningEffort})},
    prompt:work.prompt,image:work.schedule?.needsReferences??false,
    zone:profile.zone,...(work.requestedAt && {requestedAt:work.requestedAt}),
    target:group?'group':!route?'local':channel==='wechat' || channel==='qq'?channel:'text',
    allowed:group?groupReplyCheck(profile.identity):()=>true,
    // Do not re-open the most recent turn when another question arrives.
    // Revoke the old context if its memory has since been edited or cleared.
    persona:()=>group || store.channelProfile(partner).mind===profile.mind
      ?persona:[localVoice(),store.context(partner,work.prompt)].filter(Boolean).join('\n'),
  }
}

async function deliver(ctx:Context,store:Roster,work:Handoff,voice:TaskVoice,result:BackgroundResult):Promise<ChannelAnswer> {
  const {agent,firstId,outputs,signal}=work
  const guard=()=>{
    if (!work.valid() || !liveParent(ctx,agent)) throw Error(changed)
  }
  guard()
  const project=async(messages:GenerateOptions['messages'],active:AbortSignal)=>{
    const id=work.partner
    if (work.route?.group) {
      // A public result can only sample the same public affect as QQ.
      const expression=store.groupExpression?.(id)
      const state=expression && !expression.manual && await store.publicState?.(id)
      const mood=state?publicFeeling[state]:expression && moodLabels[expression.mood]
      return {persona:()=>[voice.persona(),mood].filter(Boolean).join('\n'),zone:store.channelProfile(id).zone}
    }
    const read=deliveryPersonas.get(ctx)
    const persona=read?await read(agent.session.id,id,work.prompt,active):voice.persona()
    if (!persona) throw Error(changed)
    const followups=taskUpdates(messages,firstId,work.route?.requestId,digests=>{
      try {
        const platform=requestPlatform(work.route?.requestId)
        const connection=platform && store.channels.get(work.partner,platform)
        return !!connection && store.channels.claimedBatch(connection,digests).size===digests.length
      } catch { return false }
    })
    return {persona:()=>persona,zone:store.channelProfile(id).zone,followups}
  }
  return foregroundDelivery(ctx,agent,firstId,voice,result,outputs,signal,guard,project)
}

export async function handoff(ctx:Context,store:Roster,work:Handoff,voice:TaskVoice,
    grantChild:(child:Agent,pending:readonly WorkCall[])=>void,parent?:AbortSignal) {
  const schedule=work.schedule
  if (!schedule || !work.valid()) throw Error(changed)
  const batch=schedule.take(work.prompt)
  const signal=parent?AbortSignal.any([work.signal,parent]):work.signal
  const respond=async(outcome:TaskOutcome)=>{
    if (!work.valid()) throw Error(changed)
    const text=await taskReply(voice,signal,outcome,batch.ok?batch.ack:undefined)
    if (!work.valid()) throw Error(changed)
    return text
  }
  const failed=(text:string)=>respond(taskFailure('未启动',text))
  if (!batch.ok) return failed(batch.reason)
  const {prompt,completed,pending}=batch
  for (const call of pending) {
    if (!usesReferences(call.name)) continue
    try {call.args=await work.images.prepare(call.args)}
    catch (error) {return failed(error instanceof Error?error.message:'未能准备参考图。')}
  }
  const handle=await startNativeBackground(ctx,work.agent,{
    partner:work.partner,prompt,outputs:work.outputs,completed,pending,signal:work.signal,valid:work.valid,
    ...(work.route?.attachments && {attachments:work.route.attachments}),
    onChild(child){
      grantChild(child,pending)
      child.ctx.on('tools/pre-execute',async(exec,next)=>{
        if (exec.agent!==child || !usesReferences(exec.name)) return next()
        const reason=await work.images.check(exec.arguments)
        if (reason) return {kind:'deny',reason}
        return next()
      })
    },
  }).catch(error=>{
    const reason=backgroundFailure(error)
    ctx.logger.warn('同伴后台任务交接失败。'+reason.text)
    return reason
  })
  if ('stage' in handle) return respond(handle)
  // A fast child may finish before the model even acknowledges the job.
  // Release worker resources immediately. Keep the receipt visible while
  // waiting for the original session, up to its result turn or cancellation.
  const ended=new Promise<void>(resolve=>{work.release=resolve})
  const stopObserving=observeBackground(work.agent,work.valid,{origin:work.firstId,image:voice.image})
  const completion=handle.result.finally(async()=>{
    await handle.dispose().catch(()=>{})
    await work.images.dispose().catch(()=>{})
  }).then(async result=>{
    if (!work.signal.aborted) await ended
    return deliver(ctx,store,work,voice,result)
  }).finally(stopObserving)
  void completion.catch(()=>{
    if (!work.signal.aborted && work.valid()) ctx.logger.warn('同伴未能完成原会话的后台交付。')
  })
  if (work.route) work.route.completion=completion
  return respond('accepted')
}
