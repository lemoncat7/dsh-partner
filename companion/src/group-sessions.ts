import { addAbortListener } from 'node:events'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { NativeGroup, PrivateExchange, QQOrigin } from './channel-types.js'
import { nativeGroupTurn } from './native-group.js'
import { hostLlm } from './host-llm.js'
import { httpError } from './http.js'
import { privateNotice } from './recent-conversation.js'
import { publicRoomId } from './shared-state.js'
import type { Rooms } from './rooms.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:@lemoncat7/dsh-companions': {
      kind:'plugin:@lemoncat7/dsh-companions'
      form:'notice'
      summary:string
      taskOrigin?:string
      qqPrivate?:{name:string;promptLength:number;at?:number;repliedAt?:number}
    }
  }
}

// Never infer a group binding from a user-editable DSH title. Registration
// survives a lost browser response and concurrent opens share one host call.
export class GroupSessions {
  private readonly opening=new Map<string,Promise<{session:SessionId}>>()
  private readonly queues=new Map<string,Promise<unknown>>()
  private readonly unfinished=new Map<string,string>()
  private queued=0
  private readonly receipts=new Map<string,Set<string>>()
  constructor(private ctx:Context,private workspace:Workspace,private rooms:Rooms,private signal:AbortSignal){}
  private attached(session:SessionId){
    const registry=this.ctx.workspaceRegistry
    return !registry.archivedSessionIds.includes(session) && !!registry.get(this.workspace.id)?.sessionIds.includes(session)
  }
  mentions(session:string){
    const room=this.rooms.reserved(session)&&this.attached(session as SessionId)?this.rooms.resolve(session):undefined
    return {workspaceId:this.workspace.id,kind:room?(room.kind??'custom'):null,
      members:room?.members.map(({id,name})=>({id,name}))??[]}
  }
  // Only a previously visible, still attached QQ conversation can wake
  // from ambient text. Never query the session log or create on first sight.
  archivedGroup(group:string){
    const route='qq:'+group,link=this.rooms.groups.link(route)
    if(!link || this.signal.aborted || this.opening.has(route))return
    if(!link.ready)return this.unfinished.get(group)===link.session?link.session:undefined
    const session=link.session as SessionId
    const registry=this.ctx.workspaceRegistry
    if(registry.archivedSessionIds.includes(session) && registry.get(this.workspace.id)?.sessionIds.includes(session))
      return session
  }
  reopenGroup(origin:QQOrigin,archived:string,guard:()=>void){
    return this.enqueue('group:'+origin.groupId,async()=>{
      if(!archived || this.archivedGroup(origin.groupId)!==archived)return false
      const verify=()=>{
        guard()
        if(!this.rooms.groups.authorized(origin))throw httpError(409,'QQ 群授权已变更。')
      }
      verify()
      await this.open(origin,verify)
      return true
    })
  }
  open(event?:QQOrigin,wake?:()=>void){
    const route=event?'qq:'+event.groupId:publicRoomId
    let request=this.opening.get(route)
    if(!request){
      request=this.ensure(event,wake).finally(()=>this.opening.delete(route))
      this.opening.set(route,request)
    }
    return request
  }
  private async ensure(event?:QQOrigin,wake?:()=>void){
    this.signal.throwIfAborted()
    const registry=this.ctx.workspaceRegistry
    const current=registry.get(this.workspace.id)
    if(!current)throw httpError(409,'同伴工作区已移除。')
    const links=this.rooms.groups
    let link=links.reserve(event)
    const original=link.session as SessionId
    const archived=registry.archivedSessionIds.includes(original)
    if(archived || (link.ready&&!current.sessionIds.includes(original))){
      // An archived group gets a new session. A manually moved QQ session
      // must not silently redirect incoming messages to another workspace.
      if(event&&(!archived || (wake && !current.sessionIds.includes(original))))throw httpError(409,'QQ 群会话已移出工作区。')
      link=links.reserve(event,original)
      if(event)this.unfinished.set(event.groupId,link.session)
    }
    const session=link.session as SessionId
    if(!link.ready){
      if(!current.sessionIds.includes(session)){
        const created=await this.ctx.sessionController.create({sessionId:session,workspaceId:this.workspace.id})
        if(created.sessionId!==session)throw httpError(409,'未能创建独立群会话，请重试。')
      }
      this.signal.throwIfAborted()
      if(!this.attached(session))throw httpError(409,'未能关联群聊会话，请重试。')
      wake?.()
      await this.ctx.sessionController.rename({sessionId:session,title:link.title})
      this.signal.throwIfAborted()
      if(!event || wake)await this.initialize(session,wake)
      this.signal.throwIfAborted()
      links.finish(link)
      if(event)this.unfinished.delete(event.groupId)
    }
    if(!this.attached(session))throw httpError(409,'会话状态已变更，请重试。')
    return {session}
  }
  private async idle(agent:Agent){
    this.signal.throwIfAborted()
    const idle=agent.whenIdle()
    await new Promise<void>((resolve,reject)=>{
      const listener=addAbortListener(this.signal,()=>reject(this.signal.reason))
      void idle.then(resolve,reject).finally(()=>listener[Symbol.dispose]())
    })
  }

  // The workspace hides a blank session even after a rename. Let the host
  // own the first turn number, claiming exactly one plugin notice and no
  // human draft. Empty admission closes the turn without a model step.
  private async initialize(session:SessionId,wake?:()=>void){
    if(!this.ctx.sessionController.resolveAgent||!this.ctx.get?.('agents')?.turnBoundaryOf){
      if(wake)throw httpError(409,'当前 DSH 无法初始化群会话。')
      return
    }
    const live=await this.ctx.sessionController.resolveAgent(session)
    this.signal.throwIfAborted()
    if('error' in live || live.agent.session.id!==session)throw httpError(409,'未能打开群聊，请重试。')
    wake?.()
    if(!this.attached(session))throw httpError(409,'会话状态已变更，请重试。')
    // Presence only. No passive QQ text, speaker, or fabricated owner prompt.
    const summary=wake?'QQ 群有新消息。这里只显示同伴参与的对话，在这里输入的内容不会发回 QQ。':
      '输入 @ 点名伙伴，或直接说话。@全体 每批最多 8 位，每位调用一次模型。'
    await this.initializeBlank(live.agent,summary)
  }
  private async initializeBlank(agent:Agent,summary?:string){
    const agents=this.ctx.get?.('agents')
    if(!agents?.turnBoundaryOf||agents.turnBoundaryOf(agent.session).lastTurn>0)return
    if(agent.status!=='idle'||agent.inbox.nextTurn.length||agent.inbox.nextStep.length)
      throw httpError(409,'会话还在准备中，请稍后重试。')
    const sdk=hostLlm()
    if(!sdk?.createUserMessage)throw httpError(409,'当前 DSH 无法初始化会话。')
    // A new private chat gets only a neutral bootstrap. Never send either
    // side of the QQ exchange through the host's input or model pipeline.
    const text=summary??'来自 QQ 的私聊记录。'
    const notice=sdk.createUserMessage({content:[{type:'text',text}],
      source:{kind:'plugin:@lemoncat7/dsh-companions',form:'notice',summary:text}})
    const off=agent.ctx.on('agent/pre-step',async({agent:active,messages},next)=>
      active===agent&&messages.length===1&&messages[0]?.id===notice.id
        ? {kind:'enter',messages:[]} : next(),{prepend:true})
    try{
      agent.followup(notice)
      await agent.whenIdle()
    }finally{off()}
    this.signal.throwIfAborted()
    if(!this.attached(agent.session.id)||agents.turnBoundaryOf(agent.session).lastTurn===0)
      throw httpError(409,'会话还在准备中，请稍后重试。')
    if(summary&&agent.status==='idle')agent.session.append('user/message',notice,{surfaceOp:'append'})
  }

  // Serialize all bots sharing the same group, not unrelated groups.
  // A matching owner/browser turn must finish before the next submission.
  nativeGroup(job:Parameters<NativeGroup>[0]){
    const {origin}=job
    return this.enqueue('group:'+origin.groupId,async()=>{
      this.signal.throwIfAborted()
      job.guard()
      const {session}=await this.open(origin)
      const digest=createHash('sha256').update(JSON.stringify([session,origin.eventId,origin.senderId])).digest('hex')
      const result=await nativeGroupTurn(this.ctx,this.rooms.groups,session,job,this.signal,
        this.receipts.has(digest),()=>this.attached(session))
      this.remember(digest,origin.partner)
      return result
    })
  }
  recordPrivate(event:PrivateExchange){
    return this.enqueue('direct:'+event.session,()=>this.append(event))
  }
  private enqueue<T>(key:string,run:()=>Promise<T>):Promise<T>{
    if(this.queued>=128)return Promise.reject(Error('QQ 处理中消息过多。'))
    this.queued++
    const previous=this.queues.get(key)??Promise.resolve()
    const job=previous.catch(()=>{}).then(run).finally(()=>{
      this.queued--
      if(this.queues.get(key)===job)this.queues.delete(key)
    })
    this.queues.set(key,job)
    return job
  }
  private remember(digest:string,partner:string){
    const spoken=this.receipts.get(digest)??new Set<string>()
    spoken.add(partner)
    this.receipts.set(digest,spoken)
    if(this.receipts.size>256)this.receipts.delete(this.receipts.keys().next().value!)
  }
  // Only the legacy private receipt option writes a folded notification.
  private async append(event:PrivateExchange):Promise<boolean>{
    this.signal.throwIfAborted()
    if(!event.eventId||!event.accountId||!event.senderId||event.senderId===event.accountId)return false
    const session=event.session as SessionId
    const authorized=()=>this.attached(session) && !this.rooms.reserved(session) && event.valid()
    if(!authorized())return false
    const {eventId,senderId,partner}=event
    const privateMessage=privateNotice(event)
    if(!privateMessage)return false
    const digest=createHash('sha256').update(JSON.stringify([session,eventId,senderId])).digest('hex')
    if(this.receipts.get(digest)?.has(partner))return false
    const live=await this.ctx.sessionController.resolveAgent(session)
    if('error' in live || live.agent.session.id!==session)throw Error('无法关联 QQ 会话。')
    const {agent}=live
    if(agent.session.header?.origin==='subagent')return false
    if(agent.status!=='idle')await this.idle(agent)
    this.signal.throwIfAborted()
    if(!authorized()||agent.status!=='idle')return false
    await this.initializeBlank(agent)
    this.signal.throwIfAborted()
    if(!authorized()||agent.status!=='idle')return false
    const sdk=hostLlm()
    if(!sdk?.createUserMessage)throw Error('当前 DSH 不支持 QQ 会话记录。')
    agent.session.append('user/message',sdk.createUserMessage(privateMessage),{surfaceOp:'append'})
    this.remember(digest,partner)
    return true
  }
  pending(){return [...this.opening.values(),...this.queues.values()]}
}
