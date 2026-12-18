import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { NativeDirect, InboundBatch, InboundBlock, ReplyInput } from './channel-types.js'
import { missingMedia, stageMedia } from './channel-runtime/incoming-media.js'
import type { Roster } from './roster.js'
import { TurnFiles } from './turn-files.js'
import { ChannelDeliveryError, deliveryText, hasLocalAttachment } from './channel-files.js'
import { directAttachmentText } from './task-reply.js'
import { workRoutes, type WorkRoute } from './work-route.js'
import { hostReminder } from './turn-observer.js'

type Request=Pick<Parameters<NativeDirect>[0],'text'|'signal'|'guard'|'status'|'voice'> & InboundBatch & {
  channel:string
  digest:string
  partner?:string
  verifiedGroupOwner?:true
  groupPrompt?:string
  allowSilence?:boolean
  publicPersona?:string
  qqStyle?:string
  // The group model projection can only read the matching, admitted input.
  bind?:(match:()=>string|undefined,route:WorkRoute|undefined,media:Pick<ReplyInput,'attachments'|'mediaFailed'>,text:string)=>()=>void
}
type Open=(id:string,source:string)=>Promise<{session:SessionId}>

// These host modules append instructions to a native turn as user-role
// events. They are not new speakers. Keep this exception local to routing:
// their bodies must never be copied into memory or a channel message.
function hostInstruction(event:SessionEvent<'user/message'>) {
  if(hostReminder(event))return true
  const source:{kind:string;form?:string}=event.data.source
  if(event.surfaceOp!=='append' || !source || 'principal' in source || 'rpcId' in source)return false
  // When resuming a program-mode session the host appends a fresh-runtime
  // reminder after the owner input. Its contents are never part of the reply.
  if(source.kind==='ptc-mode' && Object.keys(source).length===1)return true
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

export async function runNativeTurn(ctx:Context,session:SessionId,input:Request):ReturnType<NativeDirect> {
  const {signal,guard}=input
  guard()
  const result=await ctx.sessionController.resolveAgent(session)
  if ('error' in result || result.agent.session.id!==session || result.agent.session.header?.origin==='subagent')
    throw Error('会话暂时不可用')
  const {agent}=result
  const media=await stageMedia(ctx,input,signal,guard,agent)
  guard()
  if (agent.status!=='idle') input.status('会话正在处理其他消息，等待接入')
  return atIdle(agent,signal,guard,async aborted=>{
    input.status('DSH 会话正在回复')
    const requestId=('companions-'+input.channel+'-'+input.digest) as SessionRequestId
    const route:WorkRoute|undefined=input.partner?{
      partner:input.partner,group:input.channel==='qq-group',requestId,signal,guard,
      outputs:new TurnFiles(agent.session.header?.cwd,input.partner),
      ...(media.attachments.length && {attachments:media.attachments}),
      ...(input.channel==='qq-group' && input.groupPrompt && {groupPrompt:input.groupPrompt}),
      ...(input.channel==='qq-group' && input.verifiedGroupOwner && {verifiedGroupOwner:true}),
      ...(input.voice && {voice:input.voice}),
      ...(input.channel==='qq' && media.projection.collection && {collection:media.projection.collection}),
      ...(input.channel==='qq' && {qqStyle:[input.qqStyle,
        '当前是 QQ 私聊。本轮工具生成并核实的图片会随回复发送，其他文件保留在 DSH。当前能力看工具和渠道说明，送达以回执为准。'
      ].filter(Boolean).join('\n')}),
      ...(input.publicPersona && {publicPersona:input.publicPersona}),
    }:undefined
    if (route) workRoutes.set(agent,route)
    try {
      const answer=await submit(ctx,agent,input,requestId,aborted,media,route)
      guard()
      return {...answer,guard,...(route?.completion && {completion:route.completion})}
    } finally {
      if (route && workRoutes.get(agent)===route) workRoutes.delete(agent)
    }
  })
}

// whenIdle is an observation, not a reservation. Two ready deliveries or a
// delivery and a channel input must not both install a route in the same gap.
// A child running in the background never holds this queue.
const lanes=new WeakMap<Agent,Promise<void>>()
export async function atIdle<T>(agent:Agent,signal:AbortSignal,guard:()=>void,
    start:(aborted:Promise<void>)=>Promise<T>) {
  signal.throwIfAborted()
  const prior=lanes.get(agent)??Promise.resolve()
  let release!:()=>void
  const done=new Promise<void>(resolve=>{release=resolve})
  const lane=prior.then(()=>done)
  lanes.set(agent,lane)
  let cancel!:()=>void
  const aborted=new Promise<void>(resolve=>{cancel=resolve})
  const listener=addAbortListener(signal,cancel)
  try {
    // Wait outside the host inbox so revocation while waiting cannot
    // leave an unstarted prompt for a future browser turn to pick up.
    await Promise.race([prior,aborted])
    signal.throwIfAborted()
    await Promise.race([agent.whenIdle(),aborted])
    signal.throwIfAborted()
    guard()
    if(agent.status!=='idle' || agent.inbox.nextStep.length || agent.inbox.nextTurn.length)
      throw Error('会话有待处理输入')
    return await start(aborted)
  } finally {
    listener[Symbol.dispose]()
    release()
    void lane.then(()=>{if(lanes.get(agent)===lane) lanes.delete(agent)})
  }
}

// Follow only the claimed turn. Reading "the latest assistant message" could
// pick up unrelated browser input, a tool preamble or another channel's reply.
export function observeReply(ctx:Context,agent:Agent,text:string,match:(message:UserMessage)=>boolean,status?:Request['status'],
    attachments:readonly InboundBlock[]=[]) {
  const session=agent.session
  type Reply={reply:string;turn:number}
  let finish!:(response:Reply|undefined)=>void
  const complete=new Promise<Reply|undefined>(resolve=>{finish=resolve})
  let turn:number|undefined,claimed:string|undefined,admitted=false,mixed=false,settled=false
  let answer:string|undefined
  const offClaim=ctx.on('agent/inbox/claimed',({agent:owner,turn:n,message})=>{
    if(settled || owner!==agent || n!==turn)return
    const source=message.source
    if(!claimed && match(message)) claimed=message.id
    else if(source.kind==='user' || String(source.kind)==='retry' || 'principal' in source) mixed=true
  })
  const offEvent=ctx.on('session/event',(current,event)=>{
    if(current!==session || settled)return
    if(event.type==='turn/start'){
      turn=event.data.turn
      mixed=admitted=false
      claimed=undefined
      answer=undefined
      return
    }
    if(turn===undefined)return
    if(event.type==='user/message'){
      if(hostInstruction(event))return
      const {content,id}=event.data
      if(admitted || !claimed || claimed!==id || event.surfaceOp!=='append' ||
          !match(event.data) ||
          content.length!==1+attachments.length || content[0]?.type!=='text' || content[0].text!==text ||
          attachments.some(({type,attachment},i)=>{
            const part=content[i+1]
            return part?.type!==type || part.attachment.attachmentId!==attachment.attachmentId ||
              part.attachment.name!==attachment.name || part.attachment.bytes!==attachment.bytes
          })) mixed=true
      else admitted=true
      return
    }
    if(!claimed)return
    const kind:string=event.type
    if(kind==='approval/asked')status?.('等待你在 DSH 会话审批')
    if(kind==='approval/decided')status?.('DSH 会话正在回复')
    if(event.type==='assistant/message' && event.data.turn===turn){
      const {interrupted,message}=event.data
      answer=admitted && !interrupted && event.surfaceOp==='append' && message.source?.kind==='model' &&
        message.content.every(block=>block.type==='text'||block.type==='reasoning')
          ?message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n').trim():undefined
    }
    if(event.type==='turn/end' && event.data.turn===turn){
      settled=true
      finish(!mixed && admitted && event.data.reason.kind==='completed' && answer!==undefined?{reply:answer,turn}:undefined)
      turn=undefined
    }
  })
  return {
    active:()=>turn!==undefined && admitted && !mixed ? claimed : undefined,
    complete,
    dispose(){
      offClaim()
      offEvent()
      // Never cancel the whole shared agent or remove somebody else's input.
      if(!admitted){
        const item=agent.inbox.nextTurn.find(match)
        if(item)agent.inbox.remove(item.id)
      }
    },
  }
}

async function submit(ctx:Context,agent:Agent,input:Request,requestId:SessionRequestId,aborted:Promise<void>,
    media:Awaited<ReturnType<typeof stageMedia>>,route?:WorkRoute) {
  const {signal,status}=input
  const text=media.projection.mediaFailed?input.text+'\n'+missingMedia:input.text
  const watch=observeReply(ctx,agent,text,({source})=>source.kind==='user' && 'rpcId' in source &&
    source.rpcId===requestId && !('principal' in source && source.principal?.kind!=='owner'),status,media.attachments)
  const outputs=route?.outputs
  const offResult=outputs && ctx.on('tools/result',(exec,result)=>{
    if (watch.active() && exec.agent===agent && !result.isError)
      outputs.record(exec.name,result.value)
  })
  let unbind:(()=>void)|undefined
  try {
    unbind=input.bind?.(watch.active,route,media.projection,text)
    const result=await ctx.sessionController.prompt({sessionId:agent.session.id,requestId,
      mode:'queue',content:[{type:'text',text},...media.parts]},signal)
    if(!result.accepted)throw Error('会话未接收来信')
    // A duplicate request, discard or pre-step rejection can go idle
    // without producing a matching user message. Never retry the tool call.
    const response=await Promise.race([watch.complete,agent.whenIdle(),aborted])
    signal.throwIfAborted()
    if (route?.voice?.unknown) throw new ChannelDeliveryError('语音未确认送达，请在渠道核实，未自动重发。')
    if(!response)throw Error('本轮未完成')
    const {reply}=response
    if (route?.voice?.delivered(reply)) return {reply:route.voice.transcript??reply,alreadyDelivered:true as const}
    if (reply.includes('.companion-references-')) throw Error('本轮含有临时参考图路径')
    // A foreground handoff is only an acknowledgement. The child owns the
    // merged receipts, including any earlier writes from the parent.
    const files=route?.resend?.files??(outputs && !route?.completion?await outputs.selected(reply):[])
    if((!reply && !files.length && !input.allowSilence) || /\[CQ:|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/iu.test(reply))
      throw Error('未取得本轮的独立文字答复')
    // DSH already owns the final words. Strip verified local links and
    // transport markers for private channels without another model call.
    let textReply=reply
    if (input.channel==='wechat' || input.channel==='qq') {
      if (files.length && !route?.resend) {
        const text=deliveryText(agent.session.header?.cwd??'',reply,files,true)
        textReply=directAttachmentText(text,files)
      } else if (!files.length && hasLocalAttachment(reply)) {
        textReply='【DSH 状态】附件未能核实，未发送文件或链接。'
      }
    }
    if (textReply.length>16000)
      textReply=textReply.slice(0,15976).replace(/[\uD800-\uDBFF]$/u,'')+'…（完整回复见 DSH 会话）'
    return {reply:textReply,...(files.length && {files}),...(route?.resend && {resendHashes:route.resend.hashes})}
  } finally {
    offResult?.()
    unbind?.()
    watch.dispose()
  }
}
