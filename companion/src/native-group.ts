import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmRuntime, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NativeGroup } from './channel-types.js'
import type { GroupLinks } from './group-links.js'
import { channelPrompt, textReply, publicPersona } from './channel-reply.js'
import { groupContent, mayListen, type GroupContent } from './group-dialogue.js'
import { groupSystem } from './model-system.js'
import { ConversationFailure } from './model-text.js'
import { confirmation } from './model-stream.js'
import { stickerStream } from './qq-expression.js'
import { groupReplyCheck } from './memory.js'
import { runNativeTurn } from './native-direct.js'

type Job=Parameters<NativeGroup>[0]

// Keep speaker permissions separate from admission. The group agent runs
// the turn and owns its model, retries, usage and public transcript. Buffer
// untrusted text until the public reply and optional sticker are validated.
async function* guestReply(llm:LlmRuntime,options:GenerateOptions,input:Job['input'],
  request:NonNullable<ReturnType<typeof channelPrompt>>,signal:AbortSignal,guard:()=>void):AsyncGenerator<StreamChunk>{
  let usage:TokenUsage|undefined
  try {
    const answer=textReply(llm,options,input,request,signal,{usage:value=>{usage=value}}).then(text=>{
      signal.throwIfAborted()
      guard()
      if(!text && !mayListen(input))throw Error('群回复不可用')
      return text
    })
    yield* confirmation(answer,()=>usage)
  } catch(error){
    if(!(error instanceof ConversationFailure))throw error
    if(usage)yield {type:'usage',usage}
    yield error.finish
  }
}

function groupStream(llm:LlmRuntime,job:Job,options:GenerateOptions,signal:AbortSignal,
    index:number,body:GroupContent,owner:boolean,guidance?:string) {
  const {sessionId:_id,toolHistory:_history,messages,...settings}=options
  const instructions=[guidance,job.voice && !job.voice.closed &&
    '群语音只能说适合公开的内容，不能发送本地音频文件。'].filter(Boolean).join('\n')
  const projection=channelPrompt(job.input,options.provider,options.model,owner,instructions,body)
  if(!projection)throw Error('群消息不适合公开')
  if(!owner)return guestReply(llm,options,job.input,projection,signal,job.guard)
  // The original agent can use tools only for the bound sender. Preserve
  // this turn's tool loop, without replaying earlier DSH history or local chat.
  const current=messages.slice(index+1).filter(message=>{
    if(message.role==='assistant'||message.role==='tool')return true
    if(message.role!=='user'||!message.source||'principal' in message.source)return false
    return ['skill-invocation','skill-catalog','time-context','latest-reminder','agent-instructions'].includes(message.source.kind)
  })
  const stream=llm.stream({...settings,signal,
    system:[options.system,projection.system].filter(Boolean).join('\n'),
    messages:[...groupSystem(messages),...projection.messages,...current]})
  return job.input.stickers || job.input.collection || mayListen(job.input) ? stickerStream(stream,job.input.stickers,job.input.collection):stream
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
  const members=links.resolve(session)?.members
  const actor=members?.find(m=>m.id===origin.partner)
  if(!actor || input.audience!=='group' || input.prompt!==origin.prompt || !input.prompt.trim() ||
      input.prompt.length>16000 || input.identity.enabled===false)throw Error('群聊成员或输入已变更')
  const owner=!repeat && !origin.member && !input.previous
  const body=groupContent(input,owner,Date.now(),members && members.length>1?actor.name:undefined)
  if(!body)throw Error('群消息不适合公开')
  const allowSilence=mayListen(input)
  let routed=false
  const turn=await runNativeTurn(ctx,session,{signal,guard,digest,status,text:body.text,allowSilence,channel:'qq-group',
    ...(!repeat && job.inbound && {inbound:job.inbound,...(job.collection && {collection:job.collection})}),
    ...(owner && {
      partner:origin.partner,groupPrompt:input.prompt,publicPersona:publicPersona(input),voice:job.voice,
      ...(input.group?.fromOwner && {verifiedGroupOwner:true as const}),
    }),
    bind(match,route,media,text){
      if(links.incoming.has(session))throw Error('群会话正在处理其他消息')
      const projected={...job,guard,input:{...input,...media}}
      const submitted={...body,text}
      if(route?.verifiedGroupOwner){
        route.groupOwner=JSON.stringify([origin.groupId,origin.accountId,origin.senderId])
      }
      links.incoming.set(session,(llm,options)=>{
        const id=match()
        if(!id)return
        guard()
        const index=options.messages.findIndex(m=>m.role==='user' && m.id===id)
        if(index<0)throw Error('无法确认群消息来源')
        const active=options.signal?AbortSignal.any([signal,options.signal]):signal
        const stream=groupStream(llm,projected,options,active,index,submitted,owner,route?.toolGuidance)
        routed=true
        return stream
      })
      return ()=>{links.incoming.delete(session)}
    },
  })
  if (turn.files?.length) {
    turn.reply='附件请在 DSH 群会话中查看。'
    delete turn.files
  }
  if (!routed) throw Error('本轮未获得可公开的群回复')
  if (allowSilence && !turn.reply) return turn
  if (!groupReplyCheck(input.identity)(turn.reply)) throw Error('本轮未获得可公开的群回复')
  if(turn.reply.length>2000)turn.reply=turn.reply.slice(0,1999).replace(/[\uD800-\uDBFF]$/u,'')+'…'
  return turn
}
