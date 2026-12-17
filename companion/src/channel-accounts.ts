import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialKey, CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { ChannelConfig } from './channel-types.js'
import type { ChannelStore, Connection } from './channel-store.js'
import { httpError } from './http.js'
import { channelDefinitions } from './channel-adapters/definition.js'
import { lastRoute } from './qq-policy.js'

const secretKey=(c:Connection)=>{
  if (!/^link-[a-f0-9-]{36}$/.test(c.key)) throw httpError(409,'连接标识无效，请重新配置。')
  return ('dsh-companions/'+c.key) as CredentialKey
}

export class ChannelAccounts {
  constructor(private ctx:Context,private store:ChannelStore,private lifetime:AbortSignal) {}
  private get vault() { return this.ctx.get('credentials') as CredentialProvider | undefined }
  get available() { return !!this.vault }
  async erase(c:Connection) {
    const vault=this.vault
    if (!vault) throw httpError(503,'凭据库暂不可用，恢复后再移除。')
    await vault.deleteRecord(secretKey(c))
  }
  async inputToken(config:ChannelConfig,value:unknown,prior?:Connection) {
    if (typeof value!=='string' || value.length>8192 || /[\r\n\0]/.test(value))
      throw httpError(400,'请核对访问令牌。')
    let token=value.trim()
    if (!token && prior && config.channel===prior.channel && config.baseUrl===prior.baseUrl)
      token=await this.token(prior)
    if (!token && channelDefinitions[config.channel].tokenRequired) throw httpError(400,'请重新填写此地址的访问令牌。')
    return token
  }
  async token(c:Connection) {
    const record=await this.vault?.readRecord(secretKey(c))
    const payload=record?.kind==='grant'?record.payload as Record<string,unknown>:undefined
    if (!payload || typeof payload.token!=='string' || payload.baseUrl!==c.baseUrl ||
        payload.accountId!==c.accountId || payload.partner!==c.partner || payload.channel!==c.channel)
      throw httpError(409,'渠道凭据不可用，请重新配置。')
    return payload.token
  }

  async save(id:string,config:ChannelConfig,token:string,prior?:Connection) {
    const vault=this.vault
    if (!vault) throw httpError(503,'凭据库暂不可用。')
    const next:Connection={...config,partner:id,enabled:false,
      ...(prior && prior.senderId===config.senderId && prior.baseUrl===config.baseUrl && lastRoute(prior)),
      key:prior?.key??'link-'+randomUUID(),
      version:Math.max(Date.now(),(prior?.version??0)+1)}
    const key=secretKey(next)
    const previous=await vault.readRecord(key)
    const payload={partner:id,channel:config.channel,accountId:config.accountId,baseUrl:config.baseUrl,token}
    this.lifetime.throwIfAborted()
    await vault.modifyRecord(key,async()=>({kind:'grant',payload}))
    try {
      this.lifetime.throwIfAborted()
      this.store.save(next)
    } catch(error) {
      if (previous) await vault.modifyRecord(key,async()=>previous)
      else await vault.deleteRecord(key)
      throw error
    }
  }
}
