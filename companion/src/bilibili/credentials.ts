import type { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider, CredentialKey } from '@deepseek-ai/dsh-credentials'
import type { BiliCredential } from '../../../src/channels/bilibili/client.js'
import { httpError } from '../http.js'

const unavailable=()=>httpError(503,'B 站凭据库暂不可用，请稍后再试。')
function record(key:string) {
  if (!/^bilibili-[a-f0-9-]{36}$/.test(key)) throw httpError(409,'B 站绑定无效。')
  return ('dsh-companions/'+key) as CredentialKey
}

export class Credentials {
  constructor(private ctx:Context) {}
  get available() { return !!this.ctx.get('credentials') }
  private get vault() {
    const provider=this.ctx.get('credentials') as CredentialProvider|undefined
    if (!provider) throw unavailable()
    return provider
  }
  async readBilibili(key:string) {
    const result=await this.vault.readRecord(record(key)).catch(()=>{throw unavailable()})
    if (!result) return
    const data=result.kind==='grant'?result.payload as unknown as BiliCredential:undefined
    if (!data || typeof data.session!=='string' || !data.session || /[;\s]/.test(data.session) ||
        typeof data.uid!=='string' || !/^\d+$/.test(data.uid) ||
        typeof data.csrf!=='string' || !/^[a-f0-9]{32}$/i.test(data.csrf) ||
        (data.device!==undefined && !/^[a-zA-Z0-9_-]{1,150}$/.test(data.device)))
      throw httpError(409,'B 站凭据无效，请退出后重新扫码。')
    return data
  }
  async writeBilibili(key:string,value:BiliCredential) {
    await this.vault.modifyRecord(record(key),async()=>({kind:'grant',payload:{...value}}))
      .catch(()=>{throw unavailable()})
  }
  async deleteBilibili(key:string) {
    await this.vault.deleteRecord(record(key)).catch(()=>{throw unavailable()})
  }
}
