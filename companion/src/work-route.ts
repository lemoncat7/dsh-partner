import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { ChannelAnswer, InboundBlock } from './channel-types.js'
import type { TurnFiles } from './turn-files.js'
import type { VoiceTurn } from './voice/turn.js'
import { taskPosition } from './task-state.js'
import { requestPlatform } from './channel-request.js'

// Only runNativeTurn can install a return address. A user-provided string,
// request id, or the last active transport never grants one.
export interface WorkRoute {
  requestId:string
  partner:string
  group:boolean
  verifiedGroupOwner?:true
  groupOwner?:string
  groupPrompt?:string
  toolGuidance?:string
  publicPersona?:string
  qqStyle?:string
  collection?:import('./qq-collect.js').StickerChoice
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

// A result has no active owner input. Resolve its voice at delivery time.
export const deliveryPersonas=new WeakMap<Context,(sid:string,partner:string,input:string,signal:AbortSignal)=>Promise<string>>()

// Expose only a live observation for this agent and channel. No child
// prompts, filenames, tool names or cross-channel task details are shared.
type Observation={visible:()=>boolean;origin?:string;image?:boolean;requestId?:string}
const running=new WeakMap<Agent,Set<Observation>>()
export function observeBackground(agent:Agent,valid:()=>boolean,task?:{origin:string;image:boolean}) {
  const route=workRoutes.get(agent)
  if (route?.group && (!route.verifiedGroupOwner || !route.groupOwner)) return ()=>{}
  const groupOwner=route?.groupOwner, partner=route?.partner
  const channel=requestPlatform(route?.requestId)
  if (route && !route.group && !channel) return ()=>{}
  const active=running.get(agent)??new Set<Observation>()
  const visible=()=>{
    const current=workRoutes.get(agent)
    if(groupOwner)return !!current?.group && !!current.verifiedGroupOwner &&
      current.partner===partner && current.groupOwner===groupOwner && valid()
    if (!route) return !current && valid()
    return !!current && !current.group && !current.signal?.aborted && current.partner===partner &&
      requestPlatform(current.requestId)===channel && valid()
  }
  const entry:Observation={visible,...(!groupOwner && task && {origin:task.origin,image:task.image,
    ...(route && {requestId:route.requestId})})}
  active.add(entry)
  running.set(agent,active)
  return ()=>{
    if (active.delete(entry) && !active.size) running.delete(agent)
  }
}
export function backgroundActive(agent:Agent) {
  return Array.from(running.get(agent)??[]).some(job=>job.visible())
}

// The supplied projection already belongs to a signed, admitted parent step.
// Count owner inputs only within the same channel. A compacted or ambiguous
// origin still has a live receipt, but cannot be tied to a topic or message.
export function backgroundContext(agent:Agent,messages:GenerateOptions['messages']) {
  const active=running.get(agent),route=workRoutes.get(agent)
  if (!active || route?.group) return
  const channel=requestPlatform(route?.requestId)
  if (route && channel!=='qq' && channel!=='wechat') return
  const jobs=Array.from(active).filter(job=>job.visible())
  if (!jobs.length) return
  const positions=new Map<string,{offset:number;requestId:string|undefined}|null>()
  let count=0
  for (let i=messages.length-1;i>=0 && i>=messages.length-96;i--) {
    const message=messages[i]!
    if (message.role!=='user') continue
    const source=message.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) break
    if (source.kind!=='user') continue
    const rpc='rpcId' in source ? source.rpcId : undefined
    if (route ? requestPlatform(rpc)!==channel || (!count && rpc!==route.requestId) :
        rpc?.startsWith('companions-')) break
    const id=message.id
    if (id) positions.set(id,positions.has(id)?null:{offset:count,requestId:route?rpc:undefined})
    count++
  }
  if (!count) return
  return jobs.map(job=>{
    const at=job.origin && positions.get(job.origin)
    if (!at || !at.offset || at.requestId!==job.requestId) return {来源:'原消息位置未核实'}
    return {来源:taskPosition(at.offset),...(job.image && {事项:'画图'})}
  })
}
