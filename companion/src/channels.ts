import type { AttentionRuntime } from './attention-runtime.js'
import { signature } from './attention-profile.js'
import { groupCharacter } from './group-character.js'
import { restorePrivatePair } from './private-recovery.js'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialKey, CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { WeixinApi, WEIXIN_DEFAULT_BASE_URL } from '../../src/channels/weixin/api.js'
import { httpError } from './http.js'
import { adapters, ChannelRuntime, QQGroupHistory } from './channel-runtime.js'
import { QQFollowups } from './channel-follow.js'
import { qqRules, qqCatalog, updateQQRules, lastRoute } from './qq-policy.js'
import { legacyOccupancy } from './legacy-import.js'
import type { ChannelConfig, Platform, QQFeed, PrivateFeed, NativeDirect, NativeGroup, QQGroupRecovery } from './channel-types.js'
import type { Connection } from './channel-store.js'
import type { AccountJournal } from './journal.js'
import { partnerId, type Roster } from './roster.js'

type Fields=Record<string, unknown>
const platforms=['qq','matrix','mattermost','wechat']
function identifier(value:unknown):value is string {
  return typeof value==='string' && value.length>0 && value.length<=512 && !/[\s\x00-\x1f\x7f]/u.test(value)
}
function endpoint(value:unknown,platform:Platform) {
  if (typeof value==='string' && value.length<=2048) {
    const url=URL.parse(value)
    if (url && !url.username && !url.password && !url.search && !url.hash &&
        (platform==='qq'?['ws:','wss:']:['http:','https:']).includes(url.protocol)) {
      if (platform==='wechat' && (url.protocol!=='https:' || url.port ||
          !/(^|\.)(weixin\.qq\.com|wechat\.com)$/.test(url.hostname))) throw httpError(400,'微信返回的服务地址不可信。')
      return url.href.replace(/\/$/,'')
    }
  }
  throw httpError(400,'请检查渠道服务地址，凭据需单独填写。')
}
function configure(channel:Platform,body:Fields,prior?:Connection):ChannelConfig {
  const accountId=prior?.accountId??''
  if (channel==='wechat') throw httpError(400,'微信需要扫码登录。')
  const baseUrl=endpoint(body.baseUrl,channel)
  const {senderId,targetId}=body
  if (!identifier(senderId)) throw httpError(400,'请填写本人发言账号。')
  if (channel==='qq') return qqRules(body,baseUrl,accountId,prior)
  if (!identifier(targetId)) throw httpError(400,'请填写双人会话 ID。')
  return {channel,baseUrl,senderId,targetId,groups:[],allowDirect:true,accountId}
}
const secretKey=(c:Connection)=>{
  if (!/^link-[a-f0-9-]{36}$/.test(c.key)) throw httpError(409,'连接标识无效，请重新配置。')
  return ('dsh-companions/'+c.key) as CredentialKey
}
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
  private readonly login=new Map<string,{id:string;code:string;expires:number}>()
  private readonly lifetime=new AbortController()
  private readonly wechat=new WeixinApi()

  constructor(private readonly ctx:Context,private readonly store:Roster,private readonly services=adapters,
    private readonly workspace?:string,feed?:QQFeed,private readonly directFeed?:PrivateFeed,
    private readonly journal?:AccountJournal,private readonly native?:NativeDirect,private readonly nativeGroup?:NativeGroup,
    private readonly recovery?:QQGroupRecovery,private readonly attention?:AttentionRuntime) {
    this.groups=new QQGroupHistory(this.live,feed)
  }
  recentGroup(senderId:string,groupId:string) {
    return this.groups.read(senderId,groupId)?.turns??[]
  }
  private get vault() { return this.ctx.get('credentials') as CredentialProvider | undefined }
  private get available() {
    return !!(this.vault && this.ctx.get('agentDefaultModel') && this.ctx.get('llm'))
  }
  private async token(c:Connection) {
    const record=await this.vault?.readRecord(secretKey(c))
    const payload=record?.kind==='grant'?record.payload as Fields:undefined
    if (!payload || typeof payload.token!=='string' || payload.baseUrl!==c.baseUrl ||
        payload.accountId!==c.accountId || payload.partner!==c.partner || payload.channel!==c.channel)
      throw httpError(409,'渠道凭据不可用，请重新配置。')
    return payload.token
  }

  start() {
    let check:ReturnType<typeof legacyOccupancy>|undefined
    for (const c of this.store.channels.list()) {
      if (this.store.channels.retired(c.partner)) void this.cleanup(c)
      else if (c.enabled) this.launch(c,check??=legacyOccupancy(this.workspace,this.lifetime.signal))
    }
  }
  close() {
    this.lifetime.abort()
    for (const live of this.live.values()) live.stop()
    this.live.clear()
    this.attention?.close()
    this.login.clear()
  }
  private launch(c:Connection,check:ReturnType<typeof legacyOccupancy>) {
    const key=keyFor(c.partner,c.channel)
    this.live.get(key)?.stop()
    const runtime=new ChannelRuntime(this.ctx,this.store,c,this.services,this.live,this.followups,this.groups,this.directFeed,this.journal,this.native,this.nativeGroup,this.workspace,this.recovery,this.attention)
    this.live.set(key,runtime)
    void check.then(async occupied=>{
      if (this.lifetime.signal.aborted || this.live.get(key)!==runtime) return
      const conflict=legacyConflict(c,occupied)
      if (conflict) {
        Object.assign(runtime.state,{status:'error',message:conflict})
        return
      }
      try {
        const token=await this.token(c)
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
    if (!runtime || runtime.state.status!=='running' || !this.workspace) return
    const config=this.store.channels.list(partner).find(c=>c.channel==='qq')
    if (!config?.enabled || !config.autonomousActions || !config.enabledActions?.length) return
    const leased=runtime.qqLease()
    if (!leased()) return
    return {config,workspace:this.workspace,store:this.store.channels,
      current:()=>!this.lifetime.signal.aborted && this.live.get(key)===runtime && leased() && !this.removing.has(partner),
      call:runtime.qqCall.bind(runtime,config.version)}
  }
  private topics(id:string) {return groupCharacter(this.store.channelProfile(id).identity).interests}
  private view(id:string) {
    const channels=this.store.channels.list(id).map(({partner,key,...row})=>{
      const runtime=this.live.get(keyFor(id,row.channel))
      return {...row,...(runtime?.state??{status:'stopped',message:''})}
    })
    return {channels,qqCatalog,available:this.available,linked:!!this.store.linkedSession(id),
      ...(this.attention && {attention:{...this.attention.status(id),trained:this.store.attention.status(id,this.topics(id))}})}
  }
  private async remove(c:Connection) {
    const key=keyFor(c.partner,c.channel)
    const vault=this.vault
    if (!vault) throw httpError(503,'凭据库暂不可用，恢复后再移除。')
    if (c.enabled) this.disable(c)
    await vault.deleteRecord(secretKey(c))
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
      if (!this.vault) throw Error()
      await this.vault.deleteRecord(secretKey(c))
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
        this.attention?.forget?.(id)
        this.login.delete(id)
        await Promise.all(saved.map(c=>this.cleanup(c)))
        return result
      } catch(error) {
        let check:ReturnType<typeof legacyOccupancy>|undefined
        if (!this.lifetime.signal.aborted) for (const c of saved) if (c.enabled)
          this.launch(c,check??=legacyOccupancy(this.workspace,this.lifetime.signal))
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
    const id=partnerId(body.id)
    this.store.channelProfile(id)
    if (body.op==='list') return this.view(id)
    const channel=body.channel as Platform
    if (!platforms.includes(channel)) throw httpError(400,'未知的消息渠道。')
    const signal=AbortSignal.any([peer,this.lifetime.signal,AbortSignal.timeout(24000)])
    if(body.op==='download-attention' || body.op==='train-attention' || body.op==='reset-attention') {
      if(!this.attention || channel!=='qq' || Object.keys(body).some(k=>!['id','op','version','channel'].includes(k)))
        throw httpError(400,'请选择 QQ 群聊的本地模型。')
      const current=()=>this.store.channels.list(id).find(c=>c.channel==='qq')?.version??0
      if(this.removing.has(id) || current()!==body.version)throw httpError(409,'请先核对已保存的 QQ 连接。')
      const topics=this.topics(id)
      if(body.op==='reset-attention') {
        if(this.attention.status(id).busy)throw httpError(409,'请等待本地模型任务完成。')
        this.store.attention.reset(id)
        this.attention.forget(id)
      } else this.attention.maintain(id,body.op==='train-attention'?'train':'download',topics,fit=>{
        this.lifetime.signal.throwIfAborted()
        if(this.removing.has(id) || current()!==body.version || signature(this.topics(id))!==signature(topics))
          throw Error('Role changed while training')
        this.store.attention.save(id,topics,fit)
      })
      return this.view(id)
    }
    if (body.op==='qq-history' || body.op==='retry-attention') {
      if (channel!=='qq' || Object.keys(body).some(k=>!['id','op','version','channel'].includes(k)))
        throw httpError(400,'请选择当前 QQ 连接。')
      const prior=this.store.channels.list(id).find(c=>c.channel==='qq')
      if (!prior || prior.version!==body.version) throw httpError(409,'请先核对已保存的 QQ 连接。')
      if(body.op==='retry-attention') {
        if(!this.attention || !prior.enabled || prior.groupReplies===false || !prior.attentionGroups?.length ||
            this.live.get(keyFor(id,'qq'))?.state.status!=='running')
          throw httpError(409,'请先连接 QQ 并启用群聊上下文。')
        this.attention.retry()
        return this.view(id)
      }
      return {items:this.store.channels.qqHistory(prior)}
    }
    if (body.op==='groups' || body.op==='voices' || body.op==='sticker-count') {
      const voices=body.op==='voices'
      const group=voices && typeof body.groupId==='string'?body.groupId:undefined
      // Do not hold the settings lock while looking up display names. The
      // user can still stop the connection or revoke access during a read.
      if (channel!=='qq' || typeof body.version!=='number' ||
          (voices && !group) || Object.keys(body).some(key=>!['id','op','version','channel'].includes(key) && !(voices && key==='groupId')))
        throw httpError(400,'请从已启用的 QQ 连接选择群聊。')
      const key=keyFor(id,channel)
      const runtime=this.live.get(key)
      const directory=await runtime?.directory(body.version,signal,body.op,group).catch(()=>{
        if(body.op==='sticker-count')throw httpError(503,'无法读取收藏表情，请核对 QQ 连接和收藏表情权限。')
        throw httpError(503,voices?'无法读取音色，请确认来源群及 QQ 语音支持。':'无法读取群列表，请核对 QQ 登录状态，或手动填写群号。')
      })
      if (!directory || this.live.get(key)!==runtime)
        throw httpError(409,'QQ 尚未连接或设置已更改，请刷新状态后再试。')
      return directory
    }
    return this.lock(id,async()=>{
      const prior=this.store.channels.list(id).find(c=>c.channel===channel)
      if (body.version!==(prior?.version??0)) throw httpError(409,'连接已在别处更改，请刷新后重试。')
      const op=body.op
      if(op==='restore-private' && channel==='qq' && prior?.enabled && !prior.nativeDirect && this.directFeed) {
        await restorePrivatePair(this.store,prior,this.directFeed,await this.token(prior),body,signal)
      } else if (op==='disable' && prior) {
        if (prior.enabled) this.disable(prior)
      } else if ((op==='share' || op==='native') && prior) {
        signal.throwIfAborted()
        const runtime=this.live.get(keyFor(id,channel))
        const native=op==='native'
        const flag=native?'nativeDirect':'shareDirect'
        const enabled=body[flag]
        if (native && Object.keys(body).some(k=>!['id','op','channel','version',flag].includes(k)))
          throw httpError(400,'主会话直连需单独设置。')
        if (typeof enabled!=='boolean' || !prior.enabled || !prior.allowDirect ||
            !identifier(prior.senderId) || !identifier(prior.accountId) || prior.accountId===prior.senderId)
          throw httpError(409,'请先启用并绑定本人私聊账号。')
        if (!native && prior.nativeDirect)
          throw httpError(409,'请先关闭主会话直连，再设置私聊续接。')
        if (native && enabled && !this.native)
          throw httpError(503,'当前 DSH 不支持主会话直连。')
        if (enabled && (!this.available || runtime?.state.status!=='running'))
          throw httpError(409,'请先确认私聊账号已连接，再开启'+(native?'主会话直连。':'私聊续接。'))
        if (!native && enabled && !this.store.channelProfile(id).memory)
          throw httpError(409,'记忆已暂停，请先在「共同记忆」中恢复。')
        if (!!prior[flag]!==enabled) {
          // A channel has one private route. Returning to text-only mode
          // never restores an earlier grant to share recent excerpts.
          const {shareDirect,nativeDirect,lastDirectMode,...rest}=prior
          const next:Connection={...rest,...(enabled && {[flag]:true}),version:prior.version+1}
          this.store.channels.save(next)
          runtime?.updateSharing(next)
        }
      } else if (op==='remove' && prior) await this.remove(prior)
      else {
        if (!this.available && !(op==='policy' && prior && !prior.enabled && channel==='qq')) throw httpError(503,'宿主缺少凭据库或默认模型服务。')
        const verified=async (c:Connection)=>{
          const occupied=await legacyOccupancy(this.workspace,signal)
          signal.throwIfAborted()
          const conflict=legacyConflict(c,occupied,body.occupied)
          if (conflict) throw httpError(409,conflict)
          return occupied
        }
        if (op==='policy' && prior && channel==='qq') {
          const next=updateQQRules(prior,body)
          if (next.mirrorDirect && !prior.mirrorDirect && (!this.directFeed || !this.store.linkedSession(id)))
            throw httpError(409,'请先在同伴里打开这位伙伴的主会话。')
          // Saving a stopped connection never opens its socket, reads a grant
          // or starts the listener. Membership is rechecked on activation.
          if (!prior.enabled) {
            signal.throwIfAborted()
            this.store.channels.save(next)
            return this.view(id)
          }
          const checked=await verified(prior)
          const added=next.groupReplies===false?[]:next.groups.filter(group=>prior.groupReplies===false || !prior.groups.includes(group))
          const newFriend=next.allowDirect && !prior.allowDirect
          if (added.length || newFriend) {
            await this.probe({channel,accountId:prior.accountId,senderId:prior.senderId,baseUrl:prior.baseUrl,
              targetId:'',groups:added,allowDirect:newFriend},await this.token(prior),signal)
          }
          signal.throwIfAborted()
          const runtime=this.live.get(keyFor(id,channel))
          if (!this.store.channels.active(prior)) throw httpError(409,'连接已在别处更改，请刷新后重试。')
          this.store.channels.save(next)
          if (runtime && runtime.state.status!=='error') runtime.updatePolicy(next)
          else this.launch(next,Promise.resolve(checked))
        } else if (op==='bind' && prior?.enabled && channel==='wechat' && !prior.senderId) {
          const checked=await verified(prior)
          const candidate=this.live.get(keyFor(id,channel))?.state.candidate
          if (!candidate || candidate!==body.senderId) throw httpError(409,'请刷新后核对最新的微信发言账号。')
          const next={...prior,senderId:candidate,version:prior.version+1}
          this.store.channels.save(next)
          this.launch(next,Promise.resolve(checked))
        } else if (prior?.enabled) throw httpError(409,'请先停用这个连接再操作。')
        else if (op==='enable' && prior) {
          const checked=await verified(prior)
          const token=await this.token(prior)
          await this.probe(prior,token,signal)
          signal.throwIfAborted()
          const next={...prior,enabled:true,version:prior.version+1}
          this.store.channels.save(next)
          this.launch(next,Promise.resolve(checked))
        } else if (channel==='wechat' && !prior && (op==='scan' || op==='qr')) {
          return this.scan(id,body,signal)
        } else if (op==='save' || op==='test') {
          const config=configure(channel,body,prior)
          if (config.mirrorDirect && (!this.directFeed || !this.store.linkedSession(id)))
            throw httpError(409,'请先在同伴里打开这位伙伴的主会话。')
          if (typeof body.token!=='string' || body.token.length>8192 || /[\r\n\0]/.test(body.token))
            throw httpError(400,'请核对访问令牌。')
          let token=body.token.trim()
          if (!token && prior && config.baseUrl===prior.baseUrl) token=await this.token(prior)
          if (!token && channel!=='qq') throw httpError(400,'请重新填写此地址的访问令牌。')
          config.accountId=await this.probe(config,token,signal)
          signal.throwIfAborted()
          if (op==='test') return {accountId:config.accountId}
          await this.save(id,config,token,prior)
        } else throw httpError(400,'当前渠道操作无效。')
      }
      return this.view(id)
    })
  }

  private async probe(config:ChannelConfig,token:string,signal:AbortSignal) {
    let link
    try {
      link=this.services.createTransport(config,token)
      const actual=await link.validate(signal)
      if (!identifier(actual) || (config.accountId && actual!==config.accountId)) throw Error()
      return actual
    } catch {
      throw httpError(400,config.channel==='qq'?'QQ 连接失败，请核对 WS 地址、令牌、好友和群成员身份。':
        '验证失败，请核对服务地址、访问令牌、原机器人账号和双人会话。')
    } finally { link?.close() }
  }
  private async save(id:string,config:ChannelConfig,token:string,prior?:Connection) {
    const vault=this.vault!
    const next:Connection={...config,partner:id,enabled:false,
      ...(prior && prior.senderId===config.senderId && prior.baseUrl===config.baseUrl && lastRoute(prior)),
      key:prior?.key??'link-'+randomUUID(),
      version:Math.max(Date.now(),(prior?.version??0)+1)}
    const key=secretKey(next)
    const previous=await vault.readRecord(key)
    const payload={partner:id,channel:config.channel,accountId:config.accountId,baseUrl:config.baseUrl,token}
    this.lifetime.signal.throwIfAborted()
    await vault.modifyRecord(key,async()=>({kind:'grant',payload}))
    try {
      this.lifetime.signal.throwIfAborted()
      this.store.channels.save(next)
    } catch(error) {
      if (previous) await vault.modifyRecord(key,async()=>previous)
      else await vault.deleteRecord(key)
      throw error
    }
  }
  private async scan(id:string,body:Fields,signal:AbortSignal) {
    for (const [partner,ticket] of this.login) if (ticket.expires<=Date.now()) this.login.delete(partner)
    if (body.op==='qr') {
      const result=await this.wechat.getQrCode(signal)
      signal.throwIfAborted()
      if (!result.qrcode || typeof result.qrcode_img_content!=='string' || !result.qrcode_img_content ||
          result.qrcode_img_content.length>512) throw httpError(502,'未收到有效的微信登录二维码。')
      const loginId=randomUUID()
      this.login.set(id,{id:loginId,code:result.qrcode,expires:Date.now()+300000})
      return {loginId,qrContent:result.qrcode_img_content}
    }
    const ticket=this.login.get(id)
    if (!ticket || body.loginId!==ticket.id) return {phase:'expired'}
    const result=await this.wechat.getQrCodeStatus(ticket.code,signal)
    signal.throwIfAborted()
    if (result.status==='expired' || Date.now()>=ticket.expires) {
      this.login.delete(id)
      return {phase:'expired'}
    }
    if (result.status!=='confirmed') return {phase:['scaned','scanned'].includes(result.status??'')?'scanned':'waiting'}
    if (!identifier(result.ilink_bot_id) || typeof result.bot_token!=='string' || !result.bot_token)
      throw httpError(502,'微信未返回有效登录结果，请重新扫码。')
    await this.save(id,{channel:'wechat',accountId:result.ilink_bot_id,allowDirect:true,senderId:'',
      baseUrl:endpoint(result.baseurl||WEIXIN_DEFAULT_BASE_URL,'wechat'),groups:[],targetId:''},result.bot_token)
    this.login.delete(id)
    return {phase:'confirmed',...this.view(id)}
  }
}
