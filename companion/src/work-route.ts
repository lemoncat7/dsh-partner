import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ChannelAnswer } from './channel-types.js'
import type { TurnFiles } from './turn-files.js'

// Only runNativeTurn can install a return address. A user-provided string,
// request id, or the last active transport never grants one.
export interface WorkRoute {
  requestId:string
  partner:string
  group:boolean
  publicPersona?:string
  qqStyle?:string
  signal:AbortSignal
  guard():void
  outputs:TurnFiles
  resend?:{files:string[];hashes:string[]}
  completion?:Promise<ChannelAnswer>
}
export const workRoutes=new WeakMap<Agent,WorkRoute>()
export const turnOutputs=new WeakMap<Agent,TurnFiles>()

// Like the identity stream itself, only a signed, admitted parent step with
// the exact assembly signal can take a snapshot. Children have no such step.
export const turnPersonas=new WeakMap<Context,(sid:string,signal:AbortSignal|undefined)=>string>()

// Expose only a live observation for this agent and channel. No child
// prompts, filenames, tool names or cross-channel task details are shared.
const running=new WeakMap<Agent,Set<()=>boolean>>()
export function observeBackground(agent:Agent,valid:()=>boolean) {
  const route=workRoutes.get(agent)
  if (route?.group) return ()=>{}
  const channel=route?.requestId.split('-')[1]
  const active=running.get(agent)??new Set<()=>boolean>()
  const visible=()=>{
    const current=workRoutes.get(agent)
    return !current?.group && current?.requestId.split('-')[1]===channel && valid()
  }
  active.add(visible)
  running.set(agent,active)
  return ()=>{
    active.delete(visible)
    if (!active.size) running.delete(agent)
  }
}
export function backgroundActive(agent:Agent) {
  return Array.from(running.get(agent)??[]).some(visible=>visible())
}
