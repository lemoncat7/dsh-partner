import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NativeGroup } from './channel-types.js'
import type { GroupLinks } from './group-links.js'
import { channelPrompt, channelReply } from './channel-reply.js'
import { groupCheck } from './memory.js'
import { runNativeTurn } from './native-direct.js'

type Job=Parameters<NativeGroup>[0]

// A community member, relay or autonomous reply has no authority to
// execute actions. Validate the entire public response before yielding it
// to the host. The model's decision envelope never enters the transcript.
async function* publicReply(ctx:Context,job:Job,options:GenerateOptions,signal:AbortSignal):AsyncGenerator<StreamChunk>{
  const text=job.prepared??await channelReply(ctx,job.input,signal,options)
  signal.throwIfAborted()
  job.guard()
  if(!text || !groupCheck(job.input.identity)(text))throw Error('群回复不可用')
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}

// Preserve the group session's model, host instructions, tool schemas and
// approvals. Never replay the session's local-only browser discussion, old
// tool data, another group's messages or unverified speaker instructions.
function ownerReply(llm:LlmRuntime,job:Job,options:GenerateOptions,signal:AbortSignal,index:number){
  const {sessionId:_id,toolHistory:_history,messages,...settings}=options
  const projection=channelPrompt(job.input,options.provider,options.model,true)
  if(!projection)throw Error('群消息不适合公开')
  const current=messages.slice(index+1).filter(message=>{
    if(message.role==='assistant'||message.role==='tool')return true
    if(message.role!=='user'||!message.source||'principal' in message.source)return false
    return ['skill-invocation','skill-catalog','time-context','latest-reminder','agent-instructions'].includes(message.source.kind)
  })
  return llm.stream({...settings,signal,
    system:[options.system,projection.system].filter(Boolean).join('\n'),
    messages:[...messages.filter(m=>m.role==='system'),...projection.messages,...current]})
}

export async function nativeGroupTurn(ctx:Context,links:GroupLinks,session:SessionId,job:Job,
  lifetime:AbortSignal,repeat:boolean,attached:()=>boolean) {
  const {origin,input,digest,status}=job
  const signal=AbortSignal.any([job.signal,lifetime])
  const guard=()=>{
    signal.throwIfAborted()
    job.guard()
    if(!attached() || links.link('qq:'+origin.groupId)?.session!==session || !links.authorized(origin))
      throw Error('群会话或授权已变更')
  }
  guard()
  const actor=links.resolve(session)?.members.find(m=>m.id===origin.partner)
  if(!actor || input.audience!=='group' || input.prompt!==origin.prompt)throw Error('群聊成员已变更')
  const author=origin.member?'群友':'我'
  const text=repeat?'继续回应 · @'+actor.name:author+' → @'+actor.name+'\n'+origin.prompt
  let routed=false
  const turn=await runNativeTurn(ctx,session,{signal,guard,digest,status,text,channel:'qq-group',
    bind(match){
      if(links.incoming.has(session))throw Error('群会话正在处理其他消息')
      links.incoming.set(session,(llm,options)=>{
        const id=match()
        if(!id)return
        guard()
        const index=options.messages.findIndex(m=>m.role==='user' && m.id===id)
        if(index<0)throw Error('无法确认群消息来源')
        const active=options.signal?AbortSignal.any([signal,options.signal]):signal
        // A single group message can address multiple bots. Only the
        // first one can act on it, the others contribute public text.
        const stream=repeat || origin.member || input.previous || job.prepared
          ? publicReply(ctx,job,options,active)
          : ownerReply(llm,job,options,active,index)
        routed=true
        return stream
      })
      return ()=>{links.incoming.delete(session)}
    },
  })
  if(!routed || !groupCheck(input.identity)(turn.reply))throw Error('本轮未获得可公开的群回复')
  if(turn.reply.length>2000)turn.reply=turn.reply.slice(0,1999).replace(/[\uD800-\uDBFF]$/u,'')+'…'
  return turn
}
