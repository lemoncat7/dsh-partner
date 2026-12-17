import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { NativeGroup } from './channel-types.js'
import type { GroupLinks } from './group-links.js'
import { channelPrompt, channelReply, publicPersona } from './channel-reply.js'
import { mayListen } from './group-dialogue.js'
import { stickerStream } from './qq-expression.js'
import { groupReplyCheck } from './memory.js'
import { runNativeTurn } from './native-direct.js'

type Job=Parameters<NativeGroup>[0]

// The full group context is useful for conversation, but only the verified
// speaker's own exchange can resolve "do that in the background".
export function ownerThread(input:Job['input']) {
  if(!input.group?.fromOwner || input.previous)return []
  const {attention}=input
  if(!attention)return input.follow?[input.follow.prompt,input.follow.reply]:
    (input.recentGroup??[]).filter(item=>item.name===input.entry.name).flatMap(item=>[item.prompt,item.reply])
  const {timeline,peer,context}=attention
  if(!peer || !timeline || timeline.length+1!==context.length)return []
  const lines:string[]=[]
  for(let i=timeline.length-1;i>=0 && lines.length<6;i--){
    const row=timeline[i]!
    if(row.actor!==peer)continue
    if(row.target==='other' || row.target==='unknown')break
    lines.unshift(context[i+1]!)
  }
  return lines
}

// Only the display alias and the verified trigger belong in the transcript
// heading. A model deciding to join the conversation is not a QQ mention.
function groupHeading({origin,input}:Job,name:string,repeat:boolean) {
  const author=origin.member?'群友':'我'
  const trigger=input.group?.trigger ?? input.attention?.trigger ??
    (input.previous?'relay':input.follow?'follow':input.attention?.addressed===false?'ambient':'mention')
  switch (trigger) {
    case 'check-name':return author+'发言 · '+name+'回应'
    case 'ambient':return author+'发言 · '+name+'主动接话'
    case 'ordinary':return author+'发言 · '+name+'回应'
    case 'name':return author+'点名了'+name
    case 'reply':return author+'引用了'+name+'的消息'
    case 'continuation':
    case 'follow':return author+'和'+name+'继续聊'
    case 'relay':return name+'接力回应'
    case 'mention':return repeat?'继续回应 · @'+name:author+' → @'+name
  }
}

// A community member, relay or repeated reply has no authority to
// execute actions. Validate the entire public response before yielding it
// to the host. The model's decision envelope never enters the transcript.
async function* publicReply(ctx:Context,job:Job,options:GenerateOptions,signal:AbortSignal):AsyncGenerator<StreamChunk>{
  const text=job.prepared??await channelReply(ctx,job.input,signal,options)
  signal.throwIfAborted()
  job.guard()
  if(!text || !groupReplyCheck(job.input.identity)(text))throw Error('群回复不可用')
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}

// Preserve the group session's model, host instructions, tool schemas and
// approvals. Never replay the session's local-only browser discussion, old
// tool data, another group's messages or unverified speaker instructions.
function ownerReply(llm:LlmRuntime,job:Job,options:GenerateOptions,signal:AbortSignal,index:number,guidance?:string){
  const {sessionId:_id,toolHistory:_history,messages,...settings}=options
  const projection=channelPrompt(job.input,options.provider,options.model,true)
  if(!projection)throw Error('群消息不适合公开')
  const current=messages.slice(index+1).filter(message=>{
    if(message.role==='assistant'||message.role==='tool')return true
    if(message.role!=='user'||!message.source||'principal' in message.source)return false
    return ['skill-invocation','skill-catalog','time-context','latest-reminder','agent-instructions'].includes(message.source.kind)
  })
  const stream=llm.stream({...settings,signal,
    system:[options.system,projection.system,guidance,job.voice && !job.voice.closed &&
      '群语音只能说适合公开的内容，不能发送本地音频文件。'].filter(Boolean).join('\n'),
    messages:[...messages.filter(m=>m.role==='system'),...projection.messages,...current]})
  return job.input.stickers || mayListen(job.input) ? stickerStream(stream,job.input.stickers):stream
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
  const heading=groupHeading(job,actor.name,repeat)
  const text=repeat?heading:heading+'\n'+origin.prompt
  const owner=!repeat && !origin.member && !input.previous && !job.prepared
  const allowSilence=owner && mayListen(input)
  let routed=false
  const turn=await runNativeTurn(ctx,session,{signal,guard,digest,status,text,channel:'qq-group',
    ...(!repeat && job.inbound && {inbound:job.inbound}),
    ...(owner && {
      partner:origin.partner,publicPersona:publicPersona(input),voice:job.voice,allowSilence,
      ...(input.group?.fromOwner && {verifiedGroupOwner:true as const}),
    }),
    bind(match,route,media){
      if(links.incoming.has(session))throw Error('群会话正在处理其他消息')
      const projected={...job,input:{...input,...media}}
      if(route?.verifiedGroupOwner){
        route.groupOwner=JSON.stringify([origin.groupId,origin.accountId,origin.senderId])
        if(input.attention?.addressed!==false)route.ownerThread=ownerThread(input)
      }
      links.incoming.set(session,(llm,options)=>{
        const id=match()
        if(!id)return
        guard()
        const index=options.messages.findIndex(m=>m.role==='user' && m.id===id)
        if(index<0)throw Error('无法确认群消息来源')
        const active=options.signal?AbortSignal.any([signal,options.signal]):signal
        // A single group message can address multiple bots. Only the
        // first one can act on it, the others contribute public text.
        const stream=owner ? ownerReply(llm,projected,options,active,index,route?.toolGuidance)
          : publicReply(ctx,projected,options,active)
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
