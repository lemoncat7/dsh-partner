import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { NativeDirect } from './channel-types.js'
import type { Roster } from './roster.js'
import { hostReminder } from './turn-observer.js'

type Request=Pick<Parameters<NativeDirect>[0],'text'|'signal'|'guard'|'status'> & {
  channel:string
  digest:string
  // The group model projection can only read the matching, admitted input.
  bind?:(match:()=>string|undefined)=>()=>void
}
type Open=(id:string,source:string)=>Promise<{session:SessionId}>

// These host modules append instructions to a native turn as user-role
// events. They are not new speakers. Keep this exception local to routing:
// their bodies must never be copied into memory or a channel message.
function hostInstruction(event:SessionEvent<'user/message'>) {
  if(hostReminder(event))return true
  const source:{kind:string;form?:string}=event.data.source
  if(event.surfaceOp!=='append' || !source || 'principal' in source || 'rpcId' in source)return false
  switch(source.form){
    case 'instructions':return source.kind==='agent-instructions' || source.kind==='skill-invocation'
    case 'snapshot':return source.kind==='tmux-context' || source.kind==='todo-reminder'
    case 'notice':return source.kind==='plan-mode' || source.kind==='repeat-tool-reminder' || source.kind==='model-selection'
    default:return false
  }
}

// Only the verified transport calls this function. An RPC id correlates a
// previously admitted message, it never grants a sender access to a session.
export function nativeDirect(ctx:Context,workspace:Workspace,store:Roster,open:Open):NativeDirect {
  return async input=>{
    const {partner,signal}=input
    signal.throwIfAborted()
    input.guard()
    const {session}=await open(partner,'')
    const guard=()=>{
      signal.throwIfAborted()
      input.guard()
      const registry=ctx.workspaceRegistry
      if(registry.archivedSessionIds.includes(session) || !registry.get(workspace.id)?.sessionIds.includes(session) ||
        store.linkedSession(partner)!==session || store.binding(session)?.id!==partner) throw Error('主会话已变更')
    }
    return runNativeTurn(ctx,session,{...input,guard})
  }
}

export async function runNativeTurn(ctx:Context,session:SessionId,input:Request) {
  const {signal,guard}=input
  guard()
  const result=await ctx.sessionController.resolveAgent(session)
  if ('error' in result || result.agent.session.id!==session || result.agent.session.header?.origin==='subagent')
    throw Error('会话暂时不可用')
  const {agent}=result
  let cancel!:()=>void
  const aborted=new Promise<void>(resolve=>{cancel=resolve})
  const listener=addAbortListener(signal,cancel)
  try {
    // Wait outside the host inbox so revocation while waiting cannot
    // leave an unstarted prompt for a future browser turn to pick up.
    if(agent.status!=='idle') input.status('会话正在处理其他消息，等待接入')
    await Promise.race([agent.whenIdle(),aborted])
    guard()
    if(agent.status!=='idle' || agent.inbox.nextStep.length || agent.inbox.nextTurn.length)
      throw Error('会话有待处理输入')
    input.status('DSH 会话正在回复')
    const requestId=('companions-'+input.channel+'-'+input.digest) as SessionRequestId
    const reply=await submit(ctx,agent,input,requestId,aborted)
    guard()
    return {reply,guard}
  } finally {listener[Symbol.dispose]()}
}

// Follow only this RPC's turn. Reading "the latest assistant message" could
// pick up unrelated browser input, a tool preamble or another channel's reply.
async function submit(ctx:Context,agent:Agent,input:Request,requestId:SessionRequestId,aborted:Promise<void>) {
  const {text,signal,status}=input
  const session=agent.session
  let finish!:(reply:string)=>void
  const complete=new Promise<string>(resolve=>{finish=resolve})
  let turn:number|undefined,claimed:string|undefined,admitted=false,mixed=false,answer=''
  const offClaim=ctx.on('agent/inbox/claimed',({agent:owner,turn:n,message})=>{
    if(owner!==agent || n!==turn)return
    const source=message.source
    if(source.kind==='user' && 'rpcId' in source && source.rpcId===requestId &&
        !('principal' in source && source.principal?.kind!=='owner') && !claimed) claimed=message.id
    else if(source.kind==='user' || String(source.kind)==='retry' || 'principal' in source) mixed=true
  })
  const offEvent=ctx.on('session/event',(current,event)=>{
    if(current!==session)return
    if(event.type==='turn/start'){
      turn=event.data.turn
      mixed=admitted=false
      claimed=undefined
      answer=''
      return
    }
    if(turn===undefined)return
    if(event.type==='user/message'){
      if(hostInstruction(event))return
      const {source,content,id}=event.data
      if(admitted || !claimed || claimed!==id || event.surfaceOp!=='append' ||
          source.kind!=='user' || !('rpcId' in source) || source.rpcId!==requestId ||
          ('principal' in source && source.principal?.kind!=='owner') ||
          content.length!==1 || content[0]?.type!=='text' || content[0].text!==text) mixed=true
      else admitted=true
      return
    }
    if(!claimed)return
    const kind:string=event.type
    if(kind==='approval/asked')status('等待你在 DSH 会话审批')
    if(kind==='approval/decided')status('DSH 会话正在回复')
    if(event.type==='assistant/message' && event.data.turn===turn){
      const {interrupted,message}=event.data
      answer=admitted && !interrupted && event.surfaceOp==='append' && message.source?.kind==='model' &&
        message.content.every(block=>block.type==='text'||block.type==='reasoning')
          ?message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n').trim():''
    }
    if(event.type==='turn/end' && event.data.turn===turn){
      finish(!mixed && admitted && event.data.reason.kind==='completed'?answer:'')
      turn=undefined
    }
  })
  let unbind:(()=>void)|undefined
  try {
    unbind=input.bind?.(()=>turn!==undefined && admitted && !mixed ? claimed : undefined)
    const result=await ctx.sessionController.prompt({sessionId:session.id,requestId,
      mode:'queue',content:[{type:'text',text}]},signal)
    if(!result.accepted)throw Error('会话未接收来信')
    // A duplicate request, discard or pre-step rejection can go idle
    // without producing a matching user message. Never retry the tool call.
    const reply=await Promise.race([complete,agent.whenIdle(),aborted])
    signal.throwIfAborted()
    if(!reply || /\[CQ:|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/iu.test(reply))
      throw Error('未取得本轮的独立文字答复')
    return reply.length<=16000?reply:reply.slice(0,15976).replace(/[\uD800-\uDBFF]$/u,'')+'…（完整回复见 DSH 会话）'
  } finally {
    unbind?.()
    offClaim()
    offEvent()
    // Never cancel the whole shared agent or remove somebody else's input.
    if(!admitted){
      const item=agent.inbox.nextTurn.find(m=>m.source.kind==='user' && 'rpcId' in m.source && m.source.rpcId===requestId)
      if(item)agent.inbox.remove(item.id)
    }
  }
}
