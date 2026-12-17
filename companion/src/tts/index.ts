import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { channelTts, ttsProfile } from '../../../src/voice/domain.js'
import { synthesize } from '../../../src/voice/synthesize.js'
import type { Platform } from '../channel-types.js'
import type { Connection } from '../channel-store.js'
import { httpError } from '../http.js'
import { isPartnerId } from '../shared-state.js'
import { apiKey, TtsCredentials } from './credentials.js'
import { SpeechDelivery, type Generate, type Speech } from './delivery.js'
import { importVoice } from './legacy.js'
import { audioChannel, audioChannels } from '../channel-adapters/definition.js'
import type { Profile, TtsStore } from './store.js'

export type { Speech }
type Fields=Record<string,unknown>
const changed=()=>httpError(409,'语音服务已变化，请刷新后重试。')

function parse<T>(read:()=>T):T {
  try { return read() }
  catch(error) {
    if(error instanceof TypeError)throw httpError(400,'请核对接口地址和参数格式。')
    throw httpError(400,error instanceof Error?error.message:'语音配置无效。')
  }
}

export class TtsService {
  private edits=new Set<string>()
  private vault:TtsCredentials
  private delivery:SpeechDelivery
  constructor(ctx:Context,private store:TtsStore,private workspace:string,private lifetime:AbortSignal,
    private removing:(partner:string)=>boolean,private fetcher:typeof fetch=fetch) {
    this.vault=new TtsCredentials(ctx)
    this.delivery=new SpeechDelivery(store,workspace,lifetime,id=>this.check(id),this.generate)
    void this.cleanup()
  }
  // Credential deletion is recorded by the same SQLite commit as a profile
  // replacement or cascade. A disconnected vault can be retried next start.
  private async cleanup() {
    if(this.lifetime.aborted)return
    await Promise.allSettled(this.store.retired().map(async id=>{
      await this.vault.erase(id)
      if(!this.lifetime.aborted)this.store.cleared(id)
    }))
  }
  private check(partner:string) {
    this.lifetime.throwIfAborted()
    if(this.removing(partner) || !this.store.exists(partner))throw httpError(409,'同伴已变化，请刷新后重试。')
  }
  private generate:Generate=async(partner,profile,text,voice,signal,guard)=>{
    if(voice==='.' || voice==='..' || /[\p{Cc}]/u.test(voice))throw httpError(400,'音色标识无效。')
    guard()
    const key=await this.vault.key(partner,profile)
    guard()
    const active=AbortSignal.any([signal,AbortSignal.timeout(180_000)])
    try {
      return await synthesize(profile,key,text,voice,active,this.fetcher)
    } catch(error) {
      signal.throwIfAborted()
      const message=error instanceof Error && error.message.startsWith('TTS ')?error.message:'语音合成失败，未自动重试。'
      throw httpError(502,message)
    }
  }
  offered(c:Connection) {
    return !this.lifetime.aborted && !this.removing(c.partner) && this.store.offered(c)
  }
  status(partner:string,channel:Platform):{enabled:boolean;name?:string;provider?:string;voice?:string} {
    if(!audioChannel(channel) || this.lifetime.aborted || this.removing(partner))return {enabled:false}
    const active=this.store.active(partner,channel)
    return active?{enabled:true,name:active.profile.name,provider:active.profile.provider,voice:active.voice}:{enabled:false}
  }
  deliver(input:Speech) { return this.delivery.speak(input) }
  deliverFile(input:Speech & {path:string}) { return this.delivery.file(input) }

  private view(partner:string) {
    return {
      profiles:this.store.profiles(partner).map(({credentialId,...profile})=>({
        ...profile,credentialConfigured:!!credentialId,
      })),
      channels:audioChannels.map(channel=>this.store.assignment(partner,channel)),
    }
  }
  private profile(partner:string,id:unknown) {
    const profile=typeof id==='string' && this.store.profile(partner,id)
    if(!profile)throw httpError(404,'找不到这个语音服务。')
    return profile
  }
  private async save(partner:string,value:unknown,guard:()=>void) {
    if(!value || typeof value!=='object' || Array.isArray(value))throw httpError(400,'请填写语音服务。')
    const raw=value as Fields
    const old=raw.id?this.profile(partner,raw.id):undefined
    if(old && old.updatedAt!==raw.expectedUpdatedAt)throw changed()
    const key=apiKey(raw.apiKey)
    const profile:Profile=parse(()=>ttsProfile(raw,old?.id??randomUUID(),
      Math.max(Date.now(),(old?.updatedAt??0)+1),old?.credentialId))
    if(!key && old?.credentialId && (old.endpoint!==profile.endpoint || old.provider!==profile.provider ||
        old.authHeader!==profile.authHeader || old.authPrefix!==profile.authPrefix))
      throw httpError(400,'更换语音接口或鉴权方式时请重新填写密钥。')
    if(!key && (old?.missingKey || (!profile.credentialId && profile.provider!=='http')))
      throw httpError(400,'请填写语音服务的 API 密钥。')
    await this.vault.commit(partner,[{profile,key}],guard,()=>this.store.save(partner,[profile],[],old?.updatedAt))
    if(key && old?.credentialId)await this.cleanup()
    return {savedId:profile.id}
  }
  private async edit<T>(partner:string,work:()=>Promise<T>) {
    if(this.edits.has(partner))throw httpError(409,'正在更新语音配置，请稍后再试。')
    this.edits.add(partner)
    try {return await work()} finally {this.edits.delete(partner)}
  }
  async deleting<T>(partner:string,remove:()=>Promise<T>) {
    return this.edit(partner,async()=>{
      const result=await remove()
      this.store.forget(partner)
      await this.cleanup()
      return result
    })
  }
  async manage(body:Fields,peer:AbortSignal) {
    const {id,op}=body
    if(!isPartnerId(id))throw httpError(400,'同伴编号无效。')
    const signal=AbortSignal.any([this.lifetime,peer])
    const guard=()=>{signal.throwIfAborted();this.check(id)}
    guard()
    if(op==='list')return this.view(id)
    if(op==='preview') {
      const {text}=body
      if(typeof text!=='string' || !text.trim() || text.length>200)throw httpError(400,'试听文本须为 1–200 字。')
      const profile=this.profile(id,body.profileId)
      const current=()=>{
        guard()
        if(this.profile(id,profile.id).updatedAt!==profile.updatedAt)throw changed()
      }
      const audio=await this.generate(id,profile,text.trim(),profile.voice,signal,current)
      current()
      return {mediaType:audio.mediaType,base64:audio.data.toString('base64')}
    }
    return this.edit(id,async()=>{
      let result:Fields={}
      if(op==='save')result=await this.save(id,body.profile,guard)
      else if(op==='remove') {
        const profile=this.profile(id,body.profileId)
        if(profile.updatedAt!==body.expectedUpdatedAt)throw changed()
        this.store.remove(id,profile.id,profile.updatedAt)
        if(profile.credentialId)await this.cleanup()
      } else if(op==='configure') {
        if(!audioChannel(body.channel))throw httpError(400,'此渠道暂不支持语音。')
        this.store.configure(id,{...parse(()=>channelTts(body)),channel:body.channel},body.version)
      } else if(op==='import') {
        result=await importVoice(this.store,this.vault,this.workspace,id,body.legacyId,signal,guard)
      } else throw httpError(400,'未知的语音配置操作。')
      guard()
      return {...this.view(id),...result}
    })
  }
}
