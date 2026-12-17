import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ChannelAnswer, InboundBlock } from './channel-types.js'
import type { TurnFiles } from './turn-files.js'
import type { VoiceTurn } from './voice/turn.js'

// Only runNativeTurn can install a return address. A user-provided string,
// request id, or the last active transport never grants one.
export interface WorkRoute {
  requestId:string
  partner:string
  group:boolean
  verifiedGroupOwner?:true
  groupOwner?:string
  ownerThread?:string[]
  toolGuidance?:string
  publicPersona?:string
  qqStyle?:string
  voice?:VoiceTurn
  signal:AbortSignal
  guard():void
  outputs:TurnFiles
  attachments?:readonly InboundBlock[]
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
  if (route?.group && (!route.verifiedGroupOwner || !route.groupOwner)) return ()=>{}
  const groupOwner=route?.groupOwner, partner=route?.partner
  const channel=route?.requestId.split('-')[1]
  const active=running.get(agent)??new Set<()=>boolean>()
  const visible=()=>{
    const current=workRoutes.get(agent)
    if(groupOwner)return !!current?.group && !!current.verifiedGroupOwner &&
      current.partner===partner && current.groupOwner===groupOwner && valid()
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
