import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Roster } from './roster.js'
import type { Channels } from './channels.js'
import type { Bilibili } from './bilibili/index.js'
import type { SessionTools } from './scoped-tool.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { ResendSelection } from './channel-runtime/wechat-resend.js'
import type { Handoff } from './work-handoff.js'
import type { QQWork } from './qq-tool.js'
import type { BilibiliWork } from './bilibili/tool.js'
import { createImagePolicy } from './image-policy.js'
import { channelMarker, channelRequest } from './channel-request.js'
import { TurnFiles } from './turn-files.js'
import { turnOutputs, workRoutes, type WorkRoute } from './work-route.js'
import { WorkSchedule } from './work-schedule.js'
import { previousPrompts } from './task-input.js'

type TurnHistory={messages?:GenerateOptions['messages'];recent?:string[]}
export interface Work extends Handoff,Pick<QQWork,'qq'>,Pick<BilibiliWork,'bilibili'> {
  turn:number
  claims:Set<string>
  admitted:boolean
  signed:boolean
  ownerAccess?:()=>boolean
  cancel:AbortController
  started?:Promise<string>
  resend?:ResendSelection
  history:TurnHistory
  readonly recent:string[]
}

export interface WorkServices {bilibili?:Bilibili|undefined}
// The RPC label alone proves nothing. Keep a receipt for this exact private
// binding only, and recheck it on execution (not on every SDK tool lookup).
function directAccess(store:Roster,route:WorkRoute,request:ReturnType<typeof channelRequest>) {
  if (!request || request.group || route.group) return
  const {platform,digest}=request
  if (platform!=='qq' && platform!=='wechat') return
  try {
    const c=store.channels.get(route.partner,platform)
    if (!c || c.partner!==route.partner || c.enabled!==true || c.nativeDirect!==true || c.allowDirect!==true || c.targetId ||
        !c.accountId || !c.senderId || c.senderId===c.accountId) return
    const confirmed=()=>store.channels.claimed(c,digest)
    if (confirmed()) return confirmed
  } catch { /* Without the binding or receipt the tool stays unavailable. */ }
}

// Scope work to the original turn. The parent signal ends at turn/end, so a
// child owns a separate lifetime, revoked by shutdown, cancellation or unlink.
export function bindWorkTurns(ctx:Context,workspaceId:Workspace['id'],store:Roster,tools:SessionTools,
    channels:Pick<Channels,'snowluma'>|undefined,services:WorkServices) {
  const turns=new Map<SessionId,Work>()
  const mixed=new WeakMap<Agent,number>()
  const lifetime=new AbortController()
  function current(agent?:Agent) {
    const work=agent && turns.get(agent.session.id)
    return work?.agent===agent && work?.signed && work.admitted?work:undefined
  }
  function finish(sid:SessionId,completed=false) {
    const work=turns.get(sid)
    if (!work) return
    turns.delete(sid)
    turnOutputs.delete(work.agent)
    delete work.history.messages
    delete work.history.recent
    if (!completed || !work.release) work.cancel.abort()
    work.release?.()
    if (!work.release) void work.images.dispose().catch(()=>{})
  }
  const claim=ctx.on('agent/inbox/claimed',({agent,message,turn})=>{
    const {session}=agent, sid=session.id
    if (session.header?.origin==='subagent' || mixed.get(agent)===turn) return
    const source=message.source
    if (source.kind!=='user' && !('principal' in source)) return
    const prior=turns.get(sid)
    if (source.kind!=='user' || ('principal' in source && (!source.principal || typeof source.principal!=='object' ||
        !('kind' in source.principal) || source.principal.kind!=='owner'))) {
      mixed.set(agent,turn)
      prior?.cancel.abort()
      return
    }
    const prompt=message.content.filter(p=>p.type==='text').map(p=>p.text).join('\n').trim()
    if (prior?.turn===turn) {
      // A local owner can steer the same job without resetting its budget.
      // A second speaker must never take over a channel delivery.
      if (prior.route || prior.started || prior.agent!==agent || !prior.valid() ||
          !prompt || message.content.some(p=>p.type!=='text')) {
        prior.cancel.abort()
        return
      }
      prior.claims.add(message.id)
      if (channelMarker(source)) delete prior.ownerAccess
      prior.admitted=false
      prior.prompt+='\n'+prompt
      void prior.images.dispose().catch(()=>{})
      prior.images=createImagePolicy(ctx.workspaceRegistry.get(workspaceId)!.path,store,prior.partner,prior.prompt,true,prior.signal,()=>prior.recent)
      return
    }
    if (prior) finish(sid)
    const route=workRoutes.get(agent)
    if (route && (!('rpcId' in source) || source.rpcId!==route.requestId)) return
    const partner=route?.group?route.partner:store.binding(sid)?.id
    if (!partner || (route && partner!==route.partner)) return
    const workspace=ctx.workspaceRegistry.get(workspaceId)
    if (!workspace?.sessionIds.includes(sid) || ctx.workspaceRegistry.archivedSessionIds.includes(sid)) return
    const profile=store.channelProfile(partner)
    if (profile.identity.enabled===false) return
    const cancel=new AbortController()
    const signal=AbortSignal.any([lifetime.signal,cancel.signal,...(route?[route.signal]:[])])
    const valid=(transport=true)=>{
      try {
        if (signal.aborted || ctx.workspaceRegistry.archivedSessionIds.includes(sid) ||
            !ctx.workspaceRegistry.get(workspaceId)?.sessionIds.includes(sid)) return false
        if (transport) route?.guard()
        return (route?.group || store.binding(sid)?.id===partner) && store.channelProfile(partner).version===profile.version
      } catch { return false }
    }
    // Retain the input projection only until turn end. Resolve earlier
    // speaker text lazily if an operation actually needs it.
    const history:TurnHistory={},firstId=message.id
    const recent=()=>history.recent??=(history.messages?previousPrompts(history.messages,firstId):[])
    // Group history and quoted lines are display context, never task input.
    // Only the matching, live transport can supply the speaker's own words.
    const text=route?.group?route.groupPrompt:prompt
    if(!text)return
    // A group receipt is bound to the exact agent by nativeGroupTurn. Its
    // guard rechecks the live group, owner, partner and transport together.
    // Neither a prompt heading nor an RPC prefix proves group ownership.
    const request=channelRequest(route?.requestId)
    const verified=route ? request?.group===route.group && (!route.group || !!route.verifiedGroupOwner)
      : !channelMarker(source)
    const bilibili=verified?services.bilibili?.grant(partner):undefined
    const ownerAccess=route?.group ? (verified?valid:undefined)
      : route ? valid()?directAccess(store,route,request):undefined
      : verified?()=>true:undefined
    const images=createImagePolicy(workspace.path,store,partner,text,!route?.group,signal,recent)
    const outputs=route?.outputs??new TurnFiles(workspace.path,partner)
    turnOutputs.set(agent,outputs)
    const qq=verified && (!route || request?.platform==='qq') ?
      channels?.snowluma(partner):undefined
    turns.set(sid,{agent,turn,outputs,qq:route && !route.group && !qq?.config.nativeDirect?undefined:qq,claims:new Set([message.id]),admitted:false,signed:false,partner,route,prompt:text,
      history,get recent(){return recent()},firstId,bilibili,...(ownerAccess && {ownerAccess}),
      schedule:profile.identity.forceBackground===false?undefined:new WorkSchedule(args=>tools.canTransfer(agent,args)),valid,images,cancel,signal})
  })
  const event=ctx.on('session/event',(session,event)=>{
    const work=turns.get(session.id)
    if (!work) return
    if (event.type==='user/message') {
      const {source,id}=event.data
      if (source.kind==='user' && work.claims.delete(id) && event.surfaceOp==='append' &&
          !('principal' in source && source.principal?.kind!=='owner')) {
        if (work.route ? !('rpcId' in source) || source.rpcId!==work.route.requestId : channelMarker(source))
          delete work.ownerAccess
        work.admitted=work.claims.size===0
        work.requestedAt??=event.time
      }
      else if (source.kind==='user' || 'principal' in source) work.cancel.abort()
    } else if (event.type==='turn/end' && event.data.turn===work.turn) {
      finish(session.id,event.data.reason.kind==='completed')
    }
  })
  const disposed=ctx.on('session/disposed',session=>finish(session.id))

  return {turns,current,dispose(){
    lifetime.abort()
    claim();event();disposed()
    for (const sid of turns.keys()) finish(sid)
  }}
}
