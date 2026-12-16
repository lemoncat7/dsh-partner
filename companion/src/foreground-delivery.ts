import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type { BackgroundResult } from './native-background.js'
import type { TurnFiles } from './turn-files.js'
import { hostLlm } from './host-llm.js'
import { confirmation } from './model-stream.js'
import { atIdle, observeReply } from './native-direct.js'
import { fileKind, taskReply, type TaskVoice } from './task-reply.js'

// The persisted trigger contains no user request, instructions, persona or
// filenames. Only the exact live claim can resolve it to the worker result.
export function foregroundDelivery(ctx:Context,agent:Agent,origin:string,voice:TaskVoice,
    outcome:BackgroundResult,outputs:TurnFiles,signal:AbortSignal,guard:()=>void,
    updates?:(messages:GenerateOptions['messages'])=>string[]) {
  return atIdle(agent,signal,guard,async aborted=>{
    const sdk=hostLlm()
    if (!sdk) throw Error('无法使用 DSH 原会话。')
    const result=outcome.files.length && (await outputs.verified(outcome.files)).length!==outcome.files.length
      ?{ok:false,text:'附件已经变化，没能核实原件。',files:[]}:outcome
    guard()
    const files=voice.target==='group'?[]:result.files
    const summary=!result.ok?'任务未完成':files.length?'已备好 '+files.length+' 份'+fileKind(files):'任务已返回结果'
    const trigger=sdk.createUserMessage({
      source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',summary,taskOrigin:origin},
      content:[{type:'text',text:summary}],
    })
    const watch=observeReply(ctx,agent,summary,({id,source})=>id===trigger.id &&
      source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice' &&
      source.taskOrigin===origin && !('principal' in source))
    let composed:Promise<string>|undefined
    const off=ctx.on('llm/stream',function(options,next){
      if (options.sessionId!==agent.session.id || options.purpose!==undefined || !sdk.isAgentLoopRequest(options) ||
          watch.active()!==trigger.id) return next()
      guard()
      if (!options.messages.some(m=>m.role==='user' && m.id===trigger.id))
        throw Error('交付消息已被替换。')
      const {provider,model,reasoningEffort}=options
      const selection={provider,model,...(reasoningEffort!==undefined && {reasoningEffort})}
      const active=options.signal?AbortSignal.any([signal,options.signal]):signal
      // Use this foreground step's provider. Filter the full model answer
      // before publishing it to either DSH or the original channel.
      let usage:TokenUsage|undefined
      composed??=taskReply({...voice,llm:this,selection,followups:updates?.(options.messages)??[],
        onUsage:value=>{usage=value}},active,result).then(async text=>{
        if (files.length && (await outputs.verified(files)).length!==files.length) throw Error('附件已变更。')
        active.throwIfAborted()
        guard()
        if (watch.active()!==trigger.id) throw Error('交付回合已变更。')
        return text
      })
      return confirmation(composed,()=>usage)
    },{prepend:true})
    const block=ctx.on('tools/pre-execute',async (exec,next)=>exec.agent===agent && watch.active()===trigger.id
      ?{kind:'deny',reason:'本轮只交付已有结果。'}:next(),{prepend:true})
    try {
      agent.followup(trigger)
      const completed=await Promise.race([watch.complete,agent.whenIdle(),aborted])
      if (!completed || !composed || !completed.reply || completed.reply!==await composed)
        throw Error('原会话未完成交付。')
      guard()
      if (files.length) agent.session.append('deliverables/presented',{
        turn:completed.turn,callId:('companions-background:'+trigger.id) as ToolCallId,files:files.map(path=>({path})),
      })
      return {reply:completed.reply,...(voice.target==='wechat' && files.length && {files})}
    } finally {
      block()
      off()
      watch.dispose()
    }
  })
}
