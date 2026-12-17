import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider, CredentialKey } from '@deepseek-ai/dsh-credentials'
import { httpError } from '../http.js'
import type { Profile } from './store.js'

function recordKey(id:string,legacy=false) {
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw httpError(409,'语音凭据标识无效。')
  return ((legacy?'dsh-partner-tts/':'dsh-companions-tts/')+id) as CredentialKey
}
function scope(partner:string,p:Profile) {
  return JSON.stringify([partner,p.id,p.provider,p.endpoint,p.authHeader,p.authPrefix])
}
const unavailable=()=>httpError(503,'语音凭据库暂不可用，请稍后再试。')
const missing=()=>httpError(409,'语音服务密钥不可用，请重新填写。')

export function apiKey(value:unknown) {
  if(value===undefined)return ''
  if(typeof value!=='string' || value.length>4096 || /[\r\n\0]/.test(value))
    throw httpError(400,'语音服务密钥格式无效。')
  return value.trim()
}

// The original plugin remains the sole owner of its own records. A copy
// receives a fresh key scoped to this companion, profile and HTTP target.
export class TtsCredentials {
  constructor(private ctx:Context) {}
  private get vault() {
    const provider=this.ctx.get('credentials') as CredentialProvider | undefined
    if(!provider)throw unavailable()
    return provider
  }
  private async read(id:string,legacy=false) {
    const name=recordKey(id,legacy)
    try {
      const record=await this.vault.readRecord(name)
      if(record?.kind==='grant')return record.payload as Record<string,unknown>
    } catch {throw unavailable()}
  }
  async key(partner:string,profile:Profile) {
    if(profile.missingKey)throw missing()
    if(!profile.credentialId) {
      if(profile.provider==='http')return ''
      throw missing()
    }
    const payload=await this.read(profile.credentialId)
    const key=apiKey(payload?.key)
    if(payload?.scope!==scope(partner,profile) || !key)throw missing()
    return key
  }
  async legacy(id:string) {
    return apiKey((await this.read(id,true))?.key)
  }
  async erase(id:string) {
    await this.vault.deleteRecord(recordKey(id))
  }
  // All records are prepared before the single synchronous SQLite commit.
  // No prior key can be lost if a save, migration or a hot reload interrupts it.
  async commit(partner:string,changes:{profile:Profile;key:string}[],guard:()=>void,save:()=>void) {
    const staged:string[]=[]
    try {
      for(const {profile,key} of changes) {
        if(!key)continue
        guard()
        const id=randomUUID()
        const payload={scope:scope(partner,profile),key}
        staged.push(id)
        try {await this.vault.modifyRecord(recordKey(id),async()=>({kind:'grant',payload}))}
        catch {throw unavailable()}
        profile.credentialId=id
      }
      guard()
      save()
    } catch(error) {
      await Promise.allSettled(staged.map(id=>this.erase(id)))
      throw error
    }
  }
}
