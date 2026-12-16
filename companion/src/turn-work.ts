import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { GenerateOptions, LlmRuntime, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ChannelAnswer } from './channel-types.js'
import type { Roster } from './roster.js'
import { hostLlm } from './host-llm.js'
import { foregroundDelivery } from './foreground-delivery.js'
import type { Channels } from './channels.js'
import { registerConcernTool } from './concern-tool.js'
import { registerQQTool, type QQWork } from './qq-tool.js'
import { registerScopedTool } from './scoped-tool.js'
import { createImagePolicy, imageFollowup } from './image-policy.js'
import { canStoreExchange, groupCheck } from './memory.js'
import { backgroundFailure, liveParent, startNativeBackground, type BackgroundTask, type BackgroundResult } from './native-background.js'
import { attachmentReply, fileType, sensitive, taskReply, type TaskVoice } from './task-reply.js'
import { channelLabel, isHostReminder } from './turn-observer.js'
import { activityNotice, requestedType, resendRequest } from './conversation-input.js'
import { confirmation } from './model-stream.js'
import { TurnFiles } from './turn-files.js'
import { observeBackground, turnOutputs, turnPersonas, workRoutes, type WorkRoute } from './work-route.js'

type Call=BackgroundTask['pending'][number]
type Attempt=Call & {result:string;isError?:boolean}
interface Work extends QQWork {
  agent:Agent
  turn:number
  claims:Set<string>
  admitted:boolean
  signed:boolean
  route:WorkRoute|undefined
  partner:string
  prompt:string
  requestedAt?:number
  force:boolean
  valid:(transport?:boolean)=>boolean
  images:ReturnType<typeof createImagePolicy>
  cancel:AbortController
  signal:AbortSignal
  running:Map<unknown,Attempt>
  programs:Map<unknown,Call>
  completed:Attempt[]
  pending:Call[]
  task?:string
  started?:Promise<string>
  handed?:boolean
  end?:()=>void
  recent:string[]
  firstId:string
  outputs:TurnFiles
  acted?:boolean
}

function slow({name,args}:Call) {
  if (/^(?:generate_(?:image|video|music)|edit_image|render_video|deep_research)$/.test(name)) return true
  if (!/^(?:shell|bash|exec_command|run_command|terminal)$/.test(name) || !args || typeof args!=='object') return false
  const command='command' in args?args.command:'cmd' in args?args.cmd:undefined
  return typeof command==='string' &&
    /(?:^|[;&|\n])\s*(?:sleep\s|(?:npm|pnpm|yarn)\s+(?:ci|install|(?:run\s+)?(?:build|test))\b|(?:cargo|go|docker)\s+(?:build|test|pull)\b|(?:ffmpeg|pytest|make)\b)/.test(command)
}

function receipt(content:unknown) {
  if (!Array.isArray(content)) return '工具已返回。'
  let text=''
  for (const block of content) {
    if (block?.type==='text' && typeof block.text==='string') text+=block.text.slice(0,4000-text.length)
    if (text.length>=4000) break
  }
  return text || '工具已返回非文本结果。'
}

const changed='原会话或伙伴设定已变更。'
const queued='本次调用未在前台执行，等待交给同伴后台。'

// Read only the current, signed request projection. Ignore tools and host
// reminders. A different speaker, platform or non-text input ends the chain.
function previousPrompts(messages:GenerateOptions['messages'],id:string) {
  const recent:string[]=[]
  let index=messages.length-1
  while (index>=0 && index>=messages.length-96 && messages[index]?.id!==id) index--
  const input=messages[index]
  if (input?.role!=='user' || input.id!==id || input.source?.kind!=='user') return recent
  const channel=channelLabel(input.source)
  for (let i=index-1;i>=0 && i>=index-96 && recent.length<6;i--) {
    const m=messages[i]!
    if (m.role!=='user') continue
    const source=m.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) break
    if (source.kind!=='user') continue
    if (channelLabel(source)!==channel || m.content.length!==1 || m.content[0]?.type!=='text') break
    const text=m.content[0].text.trim()
    if (!text || text.length>600 || sensitive.test(text)) break
    recent.unshift(text)
  }
  return recent
}

// Read only the bounded, signed projection already available for this
// completion. Stop at a different speaker, a new job, or another delivery.
// A transport must also confirm all the inputs in its current receipt ring.
export function taskUpdates(messages:GenerateOptions['messages'],origin:string,requestId?:string,
    admitted?:(digests:string[])=>boolean) {
  const items:string[]=[],digests:string[]=[]
  let start=messages.length-1
  while (start>=0 && start>=messages.length-96 && messages[start]?.id!==origin) start--
  const first=messages[start]
  if (first?.role!=='user' || first.id!==origin || first.source?.kind!=='user' ||
      ('principal' in first.source && first.source.principal?.kind!=='owner')) return []
  const platform=channelLabel(first.source)
  if (requestId ? (!platform || !('rpcId' in first.source) || first.source.rpcId!==requestId) : platform) return []
  let replied=false
  for (let i=start+1;i<messages.length;i++) {
    const message=messages[i]!
    if (message.role==='assistant') {
      if (replied && message.content.some(p=>p.type==='tool-call' && p.name!=='companions_reflect')) return []
      if (!message.content.some(p=>p.type==='tool-call') &&
          message.content.some(p=>p.type==='text' && p.text.trim())) replied=true
      continue
    }
    if (message.role!=='user') continue
    const source=message.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return []
    if (activityNotice(message)) continue
    if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (source.taskOrigin!==origin || 'principal' in source || 'rpcId' in source || source.qqPrivate) return []
      if (items.length && platform && (digests.length!==items.length || !admitted?.(digests))) return []
      return items
    }
    if (isHostReminder(source) || source.kind==='ptc-mode') continue
    if (source.kind!=='user' || !replied || channelLabel(source)!==platform || message.content.length!==1 ||
        message.content[0]?.type!=='text' || items.length>=4) return []
    const text=message.content[0].text.trim()
    if (!text || text.length>600 || !canStoreExchange(text)) return []
    items.push(text)
    if (platform && 'rpcId' in source) digests.push(String(source.rpcId).slice(-64))
  }
  return []
}

// A bare "send again" refers to the previous exchange, not whichever file
// happens to be most recent. Resolve a completion via the verified origin.
export function previousWechat(messages:GenerateOptions['messages'],id:string) {
  let current=false,origin:string|undefined,reply:string|undefined
  for (let i=messages.length-1;i>=0 && i>=messages.length-96;i--) {
    const m=messages[i]!
    if (!current) {
      if (m.role==='user' && m.id===id && m.source?.kind==='user' && channelLabel(m.source)==='wechat' &&
          !('principal' in m.source && m.source.principal?.kind!=='owner')) current=true
      continue
    }
    if (m.role==='assistant' && !origin && reply===undefined) {
      if (m.source?.kind!=='model' || m.content.some(p=>p.type!=='text' && p.type!=='reasoning')) return
      reply=m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n').trim()
      if (!reply) return
      continue
    }
    if (m.role!=='user') continue
    const source=m.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return
    if (activityNotice(m)) continue
    if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (origin || !source.taskOrigin || !reply || 'principal' in source || 'rpcId' in source ||
          source.qqPrivate || m.content.length!==1 || m.content[0]?.type!=='text' ||
          m.content[0].text!==source.summary) return
      origin=source.taskOrigin
      continue
    }
    if (isHostReminder(source) || source.kind==='ptc-mode') continue
    if (source.kind!=='user' || channelLabel(source)!=='wechat' || !('rpcId' in source) || !reply) return
    if (origin && m.id!==origin) continue
    const digest=String(source.rpcId).slice(-64)
    return {digest,reply:reply.length<=8000 && canStoreExchange(reply)?reply:''}
  }
}

// Scope work to the original turn. The parent signal ends at turn/end, so a
// child owns a separate lifetime, revoked by shutdown, cancellation or unlink.
export function registerWork(ctx:Context,workspaceId:Workspace['id'],store:Roster,channels?:Pick<Channels,'snowluma'>) {
  const turns=new Map<SessionId,Work>()
  const queuedQQ=new WeakMap<Agent,Work>()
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
    if (!completed || !work.handed) work.cancel.abort()
    work.end?.()
    if (!work.handed) void work.images.dispose().catch(()=>{})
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
    const recent:string[]=[]
    // Only a signed native group route has a generated first line. Keep
    // every subsequent line, including skills and literal @ text, intact.
    const text=route?.group?prompt.slice(prompt.indexOf('\n')+1):prompt
    const images=createImagePolicy(workspace.path,store,partner,text,!route?.group,signal,()=>recent)
    const outputs=route?.outputs??new TurnFiles(workspace.path,partner)
    turnOutputs.set(agent,outputs)
    const qq=(!route || (!route.group && route.requestId.startsWith('companions-qq-'))) ?
      channels?.snowluma(partner):undefined
    turns.set(sid,{agent,turn,outputs,qq:route && !qq?.config.nativeDirect?undefined:qq,claims:new Set([message.id]),admitted:false,signed:false,partner,route,prompt:text,
      recent,firstId:message.id,
      force:profile.identity.forceBackground!==false,valid,images,cancel,signal,
      running:new Map(),programs:new Map(),completed:[],pending:[]})
  })
  const event=ctx.on('session/event',(session,event)=>{
    const work=turns.get(session.id)
    if (!work) return
    if (event.type==='user/message') {
      const {source,id}=event.data
      if (source.kind==='user' && work.claims.delete(id) && event.surfaceOp==='append' &&
          !('principal' in source && source.principal?.kind!=='owner')) {
        work.admitted=work.claims.size===0
        work.requestedAt??=event.time
      }
      else if (source.kind==='user' || 'principal' in source) work.cancel.abort()
    } else if (event.type==='turn/end' && event.data.turn===work.turn) {
      finish(session.id,event.data.reason.kind==='completed')
    }
  })
  const disposed=ctx.on('session/disposed',session=>finish(session.id))

  function front(llm:LlmRuntime,work:Work,options:GenerateOptions):TaskVoice {
    const {provider,model,reasoningEffort,signal}=options
    const {route,partner,agent}=work
    const sid=agent.session.id
    const profile=store.channelProfile(partner)
    const group=route?.group
    const source=turnPersonas.get(ctx)
    const localVoice=()=>store.binding(sid)?.chat
    const persona=group?route.publicPersona||'你是群聊中的'+profile.entry.name+'。只说公开信息。':
      source?source(sid,signal):localVoice()
    if (!persona) throw Error(changed)
    return {
      llm,selection:{provider,model,...(reasoningEffort!==undefined && {reasoningEffort})},
      prompt:work.prompt,image:work.pending.some(call=>call.name==='generate_image'),
      zone:profile.zone,...(work.requestedAt && {requestedAt:work.requestedAt}),
      target:group?'group':!route?'local':route.requestId.startsWith('companions-wechat-')?'wechat':'text',
      allowed:group?groupCheck(profile.identity):()=>true,
      // Do not re-open the most recent turn when another question arrives.
      // Revoke the old context if its memory has since been edited or cleared.
      persona:()=>group || store.channelProfile(partner).mind===profile.mind
        ?persona:[localVoice(),store.context(partner,work.prompt)].filter(Boolean).join('\n'),
    }
  }

  async function deliver(work:Work,voice:TaskVoice,result:BackgroundResult):Promise<ChannelAnswer> {
    const {agent,firstId,outputs,signal}=work
    const guard=()=>{
      if (!work.valid() || !liveParent(ctx,agent)) throw Error(changed)
    }
    guard()
    const updates=(messages:GenerateOptions['messages'])=>{
      if (work.route?.group) return []
      return taskUpdates(messages,firstId,work.route?.requestId,digests=>{
        try {
          const connection=store.channels.list(work.partner).find(c=>work.route?.requestId.startsWith('companions-'+c.channel+'-'))
          return !!connection && store.channels.claimedBatch(connection,digests).size===digests.length
        } catch { return false }
      })
    }
    return foregroundDelivery(ctx,agent,firstId,voice,result,outputs,signal,guard,updates)
  }

  async function handoff(work:Work,voice:TaskVoice,parent?:AbortSignal) {
    const signal=parent?AbortSignal.any([work.signal,parent]):work.signal
    const respond=async(reason?:string)=>{
      if (!work.valid()) throw Error(changed)
      const text=await taskReply(voice,signal,reason?{ok:false,text:reason,files:[]}:undefined)
      if (!work.valid()) throw Error(changed)
      return text
    }
    if (!work.valid()) throw Error(changed)
    const prompt=work.task?work.prompt+'\n本轮任务说明：'+work.task:work.prompt
    if (!prompt || sensitive.test(JSON.stringify([prompt,work.completed,work.pending])))
      return respond('本次未启动，任务缺少独立说明或含有敏感凭据。')
    const pending:Call[]=[]
    for (const call of work.pending) {
      if (call.name!=='generate_image') pending.push(call)
      else {
        try {pending.push({...call,args:await work.images.prepare(call.args)})}
        catch (error) {return respond(error instanceof Error?error.message:'未能准备参考图。')}
      }
    }
    const handle=await startNativeBackground(ctx,work.agent,{
      partner:work.partner,prompt,outputs:work.outputs,completed:work.completed,pending,signal:work.signal,valid:work.valid,
      onChild(child){
        // Only a queued QQ call from a signed owner turn may continue on
        // its own host-created child, with the same version and receipt scope.
        if (work.qq && pending.some(call=>call.name==='companions_qq')) {
          queuedQQ.set(child,work)
          child.ctx.effect(()=>()=>{queuedQQ.delete(child)})
        }
        child.ctx.on('tools/pre-execute',async(exec,next)=>{
          if (exec.agent!==child || exec.name!=='generate_image') return next()
          const reason=await work.images.check(exec.arguments)
          if (reason) return {kind:'deny',reason}
          return next()
        })
      },
    }).catch(error=>{
      const reason=backgroundFailure(error)
      ctx.logger.warn('同伴后台任务交接失败。'+reason)
      return reason
    })
    if (typeof handle==='string') return respond(handle)
    work.handed=true
    // A fast child may finish before the model even acknowledges the job.
    // Dispose its files immediately, but do not answer until turn/end.
    const ended=new Promise<void>(resolve=>{work.end=resolve})
    const stopObserving=observeBackground(work.agent,work.valid)
    const completion=handle.result.finally(async()=>{
      stopObserving()
      await handle.dispose().catch(()=>{})
      await work.images.dispose().catch(()=>{})
    }).then(async result=>{
      if (!work.signal.aborted) await ended
      return deliver(work,voice,result)
    })
    void completion.catch(()=>{
      if (!work.signal.aborted && work.valid()) ctx.logger.warn('同伴未能完成原会话的后台交付。')
    })
    if (work.route) work.route.completion=completion
    return respond()
  }

  // Explicit retries can use only the last verified batch for this exact
  // WeChat binding and session. No model-supplied link can select a file.
  async function resend(work:Work,voice:TaskVoice,messages:GenerateOptions['messages'],parent?:AbortSignal) {
    const route=work.route!
    const signal=parent?AbortSignal.any([work.signal,parent]):work.signal
    if (!work.valid()) throw Error(changed)
    const connection=store.channels.list(work.partner).find(c=>c.channel==='wechat')
    const type=requestedType(work.prompt)
    const explicit=!!type || /附件|文件|attachment|file/iu.test(work.prompt)
    const previous=explicit?undefined:previousWechat(messages,work.firstId)
    const digest=route.requestId.slice('companions-wechat-'.length)
    const receipts=connection && store.channels.claimedBatch(connection,[digest,...(previous?[previous.digest]:[])])
    const current=!!receipts?.has(digest)
    const same=current && previous && receipts?.has(previous.digest)
    const batch=connection && current && (explicit || same)
      ?store.channels.lastFiles(connection,work.agent.session.id,previous?.digest):undefined
    const records=type?batch?.filter(item=>fileType(item.path)===type):batch
    const files=records?.map(file=>file.path)
    const reply=files?.length?await attachmentReply(voice,signal,files):
      same && previous.reply?await taskReply({...voice,previous:previous.reply},signal,{ok:true,text:'',files:[]}):
      await taskReply(voice,signal,{ok:false,text:'找不到这次微信会话里可以核实的原附件，没有重新生成。请对方说明想要哪份文件。',files:[]})
    if (!work.valid()) throw Error(changed)
    if (files?.length && records) route.resend={files,hashes:records.map(file=>file.hash)}
    return reply
  }

  // The same host marker protects the identity stream. A nested model call
  // cannot dispatch pending work, even if it copies the parent's session ID.
  const stream=ctx.on('llm/stream',function(options,next){
    const session=options.sessionId
    const work=session && turns.get(session as SessionId)
    if (!work || !work.admitted || options.purpose!==undefined || !hostLlm()?.isAgentLoopRequest(options)) return next()
    if (!work.signed && !work.route?.group && imageFollowup(work.prompt))
      work.recent.push(...previousPrompts(options.messages,work.firstId))
    work.signed=true
    const resendOnly=!work.acted && work.route?.requestId.startsWith('companions-wechat-') && resendRequest(work.prompt)
    if (!work.pending.length && !work.task && !resendOnly) return next()
    let usage:TokenUsage|undefined
    if (!work.started) {
      const voice=front(this,work,options)
      voice.onUsage=value=>{usage=value}
      work.started=resendOnly?resend(work,voice,options.messages,options.signal):handoff(work,voice,options.signal)
    }
    return confirmation(work.started,()=>usage)
  },{prepend:true})

  const concerns=ctx.inject(['tools'],scope=>registerConcernTool(scope.tools,store,(agent,execute)=>{
    const work=execute?current(agent):turns.get(agent.session.id)
    if (!work || work.agent!==agent || work.route || work.signal.aborted || work.handed) return
    return work
  }))
  const qqTool=channels && ctx.inject(['tools'],scope=>registerQQTool(scope.tools,(agent,execute)=>{
    const work=queuedQQ.get(agent) ?? (execute ? current(agent):turns.get(agent.session.id))
    if (!work?.qq || work.signal.aborted || (work.agent!==agent && !queuedQQ.has(agent))) return
    return work
  }))
  const tool=ctx.inject(['tools'],scope=>registerScopedTool(scope.tools,{
    name:'companions_background',
    description:'预计长时间的工作（整理大量资料、编译、调查等）直接交后台，task 写本轮自包含任务。不传凭据，不复制聊天历史，不轮询。普通短查询无需委派。生图请直接调用 generate_image，由同伴自动交接。',
    parameters:{type:'object',required:['task'],additionalProperties:false,properties:{task:{type:'string',minLength:1,maxLength:8000}}},
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:String(value)}]},
    presentCall:()=>({card:'generic',title:'转到后台处理'}),
    async execute(args,exec){
      const work=current(exec.agent)
      const task=(args as {task?:unknown})?.task
      if (!work?.force || !work.valid() || work.task || typeof task!=='string' || !task.trim() || task.length>8000)
        throw Error('无法交接当前任务。')
      work.task=task.trim()
      return '已登记，等待后台接收。'
    },
  },agent=>{
    const work=agent && turns.get(agent.session.id)
    return !!work?.force && work.agent===agent && !work.signal.aborted
  }))

  // Reserve a slot synchronously, before awaiting another gate. A parallel
  // batch therefore cannot pass more than three actions. PTC run_code is the
  // envelope for tool calls; only count it itself when it had no inner call.
  const before=ctx.on('tools/pre-execute',async(exec,next)=>{
    const work=current(exec.agent)
    if (!work) return next()
    // In-memory binding and signal checks for ordinary calls. Recheck the
    // durable transport before private media, handoff and each delivery.
    if (!work.valid(exec.name==='generate_image')) return {kind:'deny',reason:changed}
    const {name,arguments:args,token}=exec
    const parent:unknown=exec.parent
    if (parent) work.programs.delete(typeof parent==='object' && 'token' in parent?parent.token:parent)
    if (name==='companions_reflect' || name==='companions_background') return next()
    if (work.force) {
      const call={name,args}
      if (work.task || work.pending.length || work.completed.length+work.programs.size>=3 || slow(call)) {
        work.pending.push(call)
        return {kind:'deny',reason:queued}
      }
      if (name==='run_code') work.programs.set(token,call)
      else {
        const attempt={...call,result:'未收到工具回执。'}
        work.completed.push(attempt)
        work.running.set(token,attempt)
      }
    }
    if (name==='generate_image') {
      const reason=await work.images.check(args)
      if (reason || !work.valid()) return {kind:'deny',reason:reason||changed}
    }
    return next()
  },{prepend:true})
  const after=ctx.on('tools/result',(exec,result)=>{
    const work=current(exec.agent)
    if (!work) return
    work.acted=true
    if (!work.route && !result.isError) work.outputs.record(exec.name,result.value)
    if (!work.force) return
    const attempt=work.running.get(exec.token)
    const program=work.programs.get(exec.token)
    if (!attempt && !program) return
    const text=receipt(result.content)
    if (attempt) {
      attempt.result=text
      attempt.isError=!!result.isError
      work.running.delete(exec.token)
    } else if (program) {
      work.completed.push({...program,result:text,isError:!!result.isError})
      work.programs.delete(exec.token)
    }
  })
  return ()=>{
    lifetime.abort()
    claim();event();disposed();stream();before();after();tool?.dispose();qqTool?.dispose();concerns?.dispose()
    for (const sid of turns.keys()) finish(sid)
  }
}
