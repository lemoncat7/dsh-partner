import { isPlatform, supportsNotifications } from './channel-adapters/definition.js'
import { QQManagement } from './channel-adapters/qq-management.js'
import { WechatLogin } from './channel-adapters/wechat-login.js'
import { ChannelAccounts } from './channel-accounts.js'
import { configure, directSettings } from './channel-adapters/settings.js'
import { identifier } from './channel-adapters/protocol.js'
import { restorePrivatePair } from './private-recovery.js'
import type { Context } from '@deepseek-ai/cordis'
import { httpError } from './http.js'
import { channelServices, ChannelRuntime, QQGroupHistory, type ChannelRuntimeOptions } from './channel-runtime.js'
import { QQFollowups } from './channel-follow.js'
import { qqCatalog, updateQQRules, lastRoute } from './qq-policy.js'
import { legacyOccupancy } from './legacy-import.js'
import type { ChannelConfig, QQFeed } from './channel-types.js'
import type { Connection } from './channel-store.js'
import { notificationOptions, type NotificationOption, type NotificationTarget, type NotifyResult } from './channel-notify.js'
import { partnerId, type Roster } from './roster.js'

type Fields=Record<string, unknown>
type Options=Omit<ChannelRuntimeOptions,'live'|'followups'|'groups'> & {feed?:QQFeed}
const keyFor=(id:string,channel:string)=>id+'/'+channel
function legacyConflict(c:Connection,occupied:Awaited<ReturnType<typeof legacyOccupancy>>,reported?:unknown) {
  const taken=(accountId:string)=>occupied({channel:c.channel,accountId}) ||
    (Array.isArray(reported) && reported.includes(accountId))
  if (taken(c.accountId)) return '这个机器人已在旧「伙伴」启用，请先停用原连接，避免重复回复。'
  if (c.channel==='qq' && taken(c.senderId)) return '本人 QQ 号是旧「伙伴」已启用的机器人，请改为你的发言账号。'
}

export class Channels {
  private readonly live=new Map<string,ChannelRuntime>()
  private readonly groups:QQGroupHistory
  private readonly followups=new QQFollowups()
  private readonly busy=new Set<string>()
  private readonly removing=new Set<string>()
  private readonly accounts:ChannelAccounts
  private readonly qq:QQManagement
  private readonly lifetime=new AbortController()
  private readonly wechat=new WechatLogin()
  private started=false

  constructor(private readonly ctx:Context,private readonly store:Roster,private readonly options:Options={}) {
    this.groups=new QQGroupHistory(this.live,options.feed)
    this.accounts=new ChannelAccounts(ctx,store.channels,this.lifetime.signal)
    this.qq=new QQManagement({store,model:options.model,lifetime:this.lifetime.signal,
      removing:id=>this.removing.has(id),live:id=>this.live.get(keyFor(id,'qq'))})
  }
  recentGroup(senderId:string,groupId:string) {
    return this.groups.read(senderId,groupId)?.turns??[]
  }
  notificationOptions(id:string):NotificationOption[] {
    if(this.removing.has(id) || this.lifetime.signal.aborted)return []
    const rows=this.store.channels.notificationRows(id)
    if(!rows.length)return []
    const paused=this.store.channelProfile(id).identity.enabled===false
    return notificationOptions(rows,c=>{
      if(paused)return '角色已暂停。'
      const runtime=this.live.get(keyFor(id,c.channel))
      return runtime?runtime.notificationIssue(c):'请先连接当前账号。'
    })
  }
  async notify(id:string,target:NotificationTarget,text:string,signal:AbortSignal,valid:()=>boolean):Promise<NotifyResult> {
    if(!target || !supportsNotifications(target.channel) || !target.binding || !text.trim())return 'missed'
    const key=keyFor(id,target.channel),runtime=this.live.get(key)
    if(!runtime)return 'missed'
    return runtime.notify(target,text,signal,()=>!this.lifetime.signal.aborted && !this.removing.has(id) &&
      this.live.get(key)===runtime && valid())
  }
  private get available() {
    return !!(this.accounts.available && this.ctx.get('agentDefaultModel') && this.ctx.get('llm'))
  }
  start() {
    if (this.started || this.lifetime.signal.aborted) return
    this.resume(this.store.channels.list(),true)
    this.started=true
  }
  private resume(connections:Connection[],startup=false) {
    let check:ReturnType<typeof legacyOccupancy>|undefined
    for (const c of connections) {
      if (startup && this.store.channels.retired(c.partner)) void this.cleanup(c)
      else if (c.enabled && !this.live.has(keyFor(c.partner,c.channel))) this.launch(c,check??=legacyOccupancy(this.options.workspace,this.lifetime.signal))
    }
  }
  close() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    for (const live of this.live.values()) live.stop()
    this.live.clear()
    this.options.model?.close()
    this.wechat.close()
  }
  private launch(c:Connection,check:ReturnType<typeof legacyOccupancy>) {
    const key=keyFor(c.partner,c.channel)
    this.live.get(key)?.stop()
    const runtime=new ChannelRuntime(this.ctx,this.store,c,{
      ...this.options,live:this.live,followups:this.followups,groups:this.groups,
    })
    this.live.set(key,runtime)
    void check.then(async occupied=>{
      if (this.lifetime.signal.aborted || this.live.get(key)!==runtime) return
      const conflict=legacyConflict(c,occupied)
      if (conflict) {
        Object.assign(runtime.state,{status:'error',message:conflict})
        return
      }
      try {
        const token=await this.accounts.token(c)
        if (this.live.get(key)!==runtime || this.lifetime.signal.aborted) return
        if (!this.available) throw Error()
        await runtime.run(token)
      } catch {
        Object.assign(runtime.state,{status:'error',message:'请检查渠道凭据及默认模型服务。'})
      }
    },()=>Object.assign(runtime.state,{status:'error',message:'无法核对旧「伙伴」连接，已暂停接收，请检查后重新启用。'}))
  }
  // Pin a turn to one existing live socket and one saved revision. No
  // credential read, login attempt or additional connection on tool discovery.
  snowluma(partner:string) {
    const key=keyFor(partner,'qq'), runtime=this.live.get(key)
    if (!runtime || runtime.state.status!=='running' || !this.options.workspace) return
    const config=this.store.channels.get(partner,'qq')
    if (!config?.enabled || !config.autonomousActions || !config.enabledActions?.length) return
    const leased=runtime.qqLease()
    if (!leased()) return
    return {config,workspace:this.options.workspace,store:this.store.channels,
      current:()=>!this.lifetime.signal.aborted && this.live.get(key)===runtime && leased() && !this.removing.has(partner),
      call:runtime.qqCall.bind(runtime,config.version)}
  }
  private view(id:string) {
    const channels=this.store.channels.list(id).map(({partner,key,excludedStickerIds,...row})=>{
      const runtime=this.live.get(keyFor(id,row.channel))
      return {...row,...(runtime?.state??{status:'stopped',message:''})}
    })
    const attention=this.qq.status(id)
    return {channels,qqCatalog,available:this.available,linked:!!this.store.linkedSession(id),
      ...(attention && {attention})}
  }
  private async remove(c:Connection) {
    const key=keyFor(c.partner,c.channel)
    if (!this.accounts.available) throw httpError(503,'凭据库暂不可用，恢复后再移除。')
    if (c.enabled) this.disable(c)
    await this.accounts.erase(c)
    this.lifetime.signal.throwIfAborted()
    this.store.channels.remove(c.partner,c.channel)
    this.live.delete(key)
  }
  private disable(c:Connection) {
    const key=keyFor(c.partner,c.channel)
    const {shareDirect,nativeDirect,...rest}=c
    this.store.channels.save({...rest,...lastRoute(c),enabled:false,version:c.version+1})
    this.live.get(key)?.stop()
    this.live.delete(key)
  }
  private async cleanup(c:Connection) {
    // A failed cleanup leaves a retired partner's row for startup to retry.
    // It cannot be started again or rebound to another card.
    try {
      await this.accounts.erase(c)
      if (!this.lifetime.signal.aborted) this.store.channels.remove(c.partner,c.channel)
    } catch { this.ctx.logger?.warn('「同伴」将在下次加载时重新清理已删除伙伴的渠道凭据。') }
  }
  isRemoving(id:string) { return this.removing.has(id) }
  async deleting<T>(id:string,operation:()=>Promise<T>) {
    return this.lock(id,async()=>{
      const saved=this.store.channels.list(id)
      this.removing.add(id)
      for (const c of saved) {
        const key=keyFor(id,c.channel)
        this.live.get(key)?.stop()
        this.live.delete(key)
      }
      try {
        const result=await operation()
        this.options.model?.forget?.(id)
        this.wechat.forget(id)
        await Promise.all(saved.map(c=>this.cleanup(c)))
        return result
      } catch(error) {
        if (!this.lifetime.signal.aborted) this.resume(saved)
        throw error
      } finally { this.removing.delete(id) }
    })
  }
  private async lock<T>(id:string,fn:()=>Promise<T>) {
    if (this.busy.has(id)) throw httpError(409,'这位伙伴正在修改渠道，请稍后再试。')
    this.busy.add(id)
    try { return await fn() } finally { this.busy.delete(id) }
  }

  async manage(body:Fields,peer:AbortSignal) {
    this.lifetime.signal.throwIfAborted()
    peer.throwIfAborted()
    const id=partnerId(body.id)
    const profile=this.store.channelProfile(id)
    if (body.op==='list') return this.view(id)
    const channel=body.channel
    if (!isPlatform(channel)) throw httpError(400,'未知的消息渠道。')
    const signal=AbortSignal.any([peer,this.lifetime.signal,AbortSignal.timeout(24000)])
    const extra=this.qq.manage(id,body,signal)
    if (extra) return extra==='refresh'?this.view(id):extra
    return this.lock(id,async()=>{
      const prior=this.store.channels.get(id,channel)
      if (body.version!==(prior?.version??0)) throw httpError(409,'连接已在别处更改，请刷新后重试。')
      const op=body.op
      if(op==='restore-private' && channel==='qq' && prior?.enabled && !prior.nativeDirect && this.options.directFeed) {
        await restorePrivatePair(this.store,prior,this.options.directFeed,await this.accounts.token(prior),body,signal)
      } else if (op==='disable' && prior) {
        if (prior.enabled) this.disable(prior)
      } else if ((op==='share' || op==='native') && prior) {
        signal.throwIfAborted()
        const runtime=this.live.get(keyFor(id,channel))
        const next=directSettings(prior,body,{
          native:!!this.options.native,running:this.available && runtime?.state.status==='running',memory:profile.memory,
        })
        if (next!==prior) {
          this.store.channels.save(next)
          runtime?.updateSharing(next)
        }
      } else if (op==='remove' && prior) await this.remove(prior)
      else if (op==='policy' && prior && channel==='qq') {
        await this.updatePolicy(prior,body,signal)
      } else {
        this.requireServices()
        if (op==='bind' && prior?.enabled && channel==='wechat' && !prior.senderId) {
          const checked=await this.verify(prior,body,signal)
          const candidate=this.live.get(keyFor(id,channel))?.state.candidate
          if (!candidate || candidate!==body.senderId) throw httpError(409,'请刷新后核对最新的微信发言账号。')
          this.activate({...prior,senderId:candidate},checked)
        } else if (prior?.enabled) throw httpError(409,'请先停用这个连接再操作。')
        else if (op==='enable' && prior) {
          const checked=await this.verify(prior,body,signal)
          await this.probe(prior,await this.accounts.token(prior),signal)
          signal.throwIfAborted()
          this.activate(prior,checked)
        } else if (channel==='wechat' && !prior && (op==='scan' || op==='qr')) {
          const result=await this.wechat.scan(id,body,signal,(config,token)=>this.accounts.save(id,config,token))
          return 'phase' in result && result.phase==='confirmed'?{...result,...this.view(id)}:result
        } else if (op==='save' || op==='test') {
          const config=configure(channel,body,prior)
          if (config.mirrorDirect) this.requireMainSession(id)
          const token=await this.accounts.inputToken(config,body.token,prior)
          config.accountId=await this.probe(config,token,signal)
          signal.throwIfAborted()
          if (op==='test') return {accountId:config.accountId}
          await this.accounts.save(id,config,token,prior)
        } else throw httpError(400,'当前渠道操作无效。')
      }
      return this.view(id)
    })
  }

  private requireMainSession(id:string) {
    if (!this.options.directFeed || !this.store.linkedSession(id))
      throw httpError(409,'请先在同伴里打开这位伙伴的主会话。')
  }
  private requireServices() {
    if (!this.available) throw httpError(503,'宿主缺少凭据库或默认模型服务。')
  }
  private async verify(c:Connection,body:Fields,signal:AbortSignal) {
    const occupied=await legacyOccupancy(this.options.workspace,signal)
    signal.throwIfAborted()
    const conflict=legacyConflict(c,occupied,body.occupied)
    if (conflict) throw httpError(409,conflict)
    return occupied
  }
  private activate(connection:Connection,checked:Awaited<ReturnType<typeof legacyOccupancy>>) {
    const next={...connection,enabled:true,version:connection.version+1}
    this.store.channels.save(next)
    this.launch(next,Promise.resolve(checked))
  }
  private async updatePolicy(prior:Connection,body:Fields,signal:AbortSignal) {
    if (prior.enabled) this.requireServices()
    const next=updateQQRules(prior,body)
    if (next.mirrorDirect && !prior.mirrorDirect) this.requireMainSession(prior.partner)
    // Editing a stopped connection must not touch the vault or start a socket.
    if (!prior.enabled) {
      signal.throwIfAborted()
      this.store.channels.save(next)
      return
    }
    const checked=await this.verify(prior,body,signal)
    const added=next.groupReplies===false?[]:next.groups.filter(group=>prior.groupReplies===false || !prior.groups.includes(group))
    const newFriend=next.allowDirect && !prior.allowDirect
    const {channel,accountId,senderId,baseUrl}=prior
    if (added.length || newFriend) {
      await this.probe({channel,accountId,senderId,baseUrl,targetId:'',groups:added,allowDirect:newFriend},
        await this.accounts.token(prior),signal)
    }
    signal.throwIfAborted()
    const runtime=this.live.get(keyFor(prior.partner,channel))
    if (!this.store.channels.active(prior)) throw httpError(409,'连接已在别处更改，请刷新后重试。')
    this.store.channels.save(next)
    if (runtime && runtime.state.status!=='error') runtime.updatePolicy(next)
    else this.launch(next,Promise.resolve(checked))
  }

  private async probe(config:ChannelConfig,token:string,signal:AbortSignal) {
    signal.throwIfAborted()
    let link
    try {
      link=(this.options.services??channelServices).createTransport(config,token)
      const actual=await link.validate(signal)
      if (!identifier(actual) || (config.accountId && actual!==config.accountId)) throw Error()
      return actual
    } catch {
      throw httpError(400,config.channel==='qq'?'QQ 连接失败，请核对 WS 地址、令牌、好友和群成员身份。':
        '验证失败，请核对服务地址、访问令牌、原机器人账号和双人会话。')
    } finally { link?.close() }
  }
}
