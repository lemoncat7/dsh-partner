import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Roster } from '../roster.js'
import type { Work } from '../work-turns.js'
import { changed } from '../work-handoff.js'
import type { WorkCall } from '../work-schedule.js'
import type { SessionTools, ToolAccess } from '../scoped-tool.js'
import { requestPlatform } from '../channel-request.js'
import { resendTool } from '../channel-runtime/wechat-resend.js'
import { workRoutes } from '../work-route.js'
import { expectsConcern, concernTool } from '../concern-tool.js'
import { qqTool } from '../qq-tool.js'
import { bilibiliTool } from '../bilibili/tool.js'
import { voiceTool } from '../voice/tool.js'
import { backgroundTool } from './background.js'
import { channelOperation, toolNames } from './names.js'

export function registerWorkTools(tools:SessionTools,store:Roster,turns:ReadonlyMap<SessionId,Work>,
    current:(agent:Agent)=>Work|undefined,channels:boolean,bilibili:boolean) {
  const children=new WeakMap<Agent,{owner:Work;tools:Set<string>}>()
  // Declaring a tool can precede the signed model call. Execution must
  // resolve the exact same agent on a signed, admitted and live turn.
  const parent:ToolAccess<Work>=(agent,phase)=>{
    const work=phase==='execute'?current(agent):turns.get(agent.session.id)
    if (work?.agent!==agent || work.signal.aborted || work.started || work.resend || work.route?.voice?.closed) return
    if (workRoutes.get(agent)===work.route) return work
  }
  function inherited(agent:Agent,phase:Parameters<ToolAccess<Work>>[1],name:string) {
    const child=children.get(agent)
    return child ? child.tools.has(name)?child.owner:undefined : parent(agent,phase)
  }
  function authorized(work:Work,phase:Parameters<ToolAccess<Work>>[1]) {
    if (!work.ownerAccess || work.signal.aborted) return false
    try { return phase==='declare' || work.ownerAccess() } catch { return false }
  }
  tools.add(concernTool(store,(agent,phase)=>{
    const work=parent(agent,phase)
    if (work && (!work.route?.group || expectsConcern(work.prompt)) &&
        authorized(work,phase)) return work
  }))
  if (channels) tools.add(qqTool((agent,phase)=>{
    const work=inherited(agent,phase,toolNames.qq)
    if (work?.qq && !work.signal.aborted) return work
  }))
  if (bilibili) tools.add(bilibiliTool((agent,phase)=>{
    const work=inherited(agent,phase,toolNames.bilibili)
    if (work?.bilibili && authorized(work,phase)) return work
  }))
  tools.add(resendTool((agent,phase)=>{
    const work=parent(agent,phase)
    if (!work || work.schedule?.queued || requestPlatform(work.route?.requestId)!=='wechat' || !authorized(work,phase)) return
    return {prompt:work.prompt,select(choice){
      if (!work.valid()) throw Error(changed)
      work.resend=choice
    }}
  }))
  tools.add(voiceTool((agent,phase)=>{
    const work=parent(agent,phase),voice=work?.route?.voice
    if (!work || !voice || work.schedule?.queued) return
    return {voice,signal:work.signal,guard(){
      if (current(agent)!==work || workRoutes.get(agent)!==work.route || !work.valid() ||
          work.started || work.schedule?.queued) throw Error(changed)
    }}
  }))
  tools.add(backgroundTool((agent,phase)=>{
    const work=parent(agent,phase)
    if (work?.schedule) return {schedule:work.schedule,prompt:work.prompt,valid:work.valid}
  }))

  return (work:Work,child:Agent,pending:readonly WorkCall[])=>{
    // Carry only the queued operation's service, never all of the
    // parent's grants. A background description alone grants nothing.
    const granted=new Set<string>()
    for (const call of pending) {
      const name=channelOperation(call.name,call.args)
      if ((name===toolNames.qq && work.qq) ||
          (name===toolNames.bilibili && work.bilibili && work.ownerAccess)) granted.add(name)
    }
    if (granted.size) {
      children.set(child,{owner:work,tools:granted})
      child.ctx.effect(()=>()=>{children.delete(child)})
    }
  }
}
