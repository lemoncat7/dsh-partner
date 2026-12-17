import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { BILI_ACTIONS, BILI_CATEGORIES, biliSettings, parseBiliSettings } from '../../../src/channels/bilibili/catalog.js'
import { BiliClient } from '../../../src/channels/bilibili/client.js'
import { BiliUploads } from '../../../src/channels/bilibili/uploads.js'
import { httpError } from '../http.js'
import { isPartnerId } from '../shared-state.js'
import { Credentials } from './credentials.js'
import { legacy, checkAutomation } from './legacy.js'
import { callBilibili } from './actions.js'
import { stale, type BilibiliStore } from './store.js'

type Fields=Record<string,unknown>
export interface BilibiliGrant {
  partner:string
  actions:readonly string[]
  current:()=>boolean
  call:(operation:string,params:Fields,signal:AbortSignal,guard:()=>void)=>Promise<unknown>
}
const actions=BILI_ACTIONS.map(({id,title,category,login,write})=>({id,title,category,login,write}))
function settings(body:Fields) {
  if (typeof body.enabled!=='boolean' || typeof body.privateActions!=='boolean') throw httpError(400,'请检查 B 站开关。')
  try { return {...parseBiliSettings(body),enabled:body.enabled} }
  catch { throw httpError(400,'请核对授权的 B 站操作。') }
}

export class Bilibili {
  private lifetime=new AbortController()
  private locked=new Map<string,'account'|'call'>()
  private credentials:Credentials
  private client:BiliClient
  private uploads:BiliUploads
  private directory:string
  constructor(private ctx:Context,private store:BilibiliStore,private workspace:string,private verify:(id:string)=>void) {
    this.credentials=new Credentials(ctx)
    // Do not supply the old optional cookie import directory. Login is
    // explicit in this plugin, even when settings came from an older card.
    this.client=new BiliClient(this.credentials)
    this.directory=join(workspace,'.companions','bilibili-media')
    this.uploads=new BiliUploads(this.directory,this.client)
    for (const key of store.retired()) void this.cleanup(key)
  }
  close() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    void this.uploads.close().catch(()=>this.ctx.logger?.warn('B 站媒体任务未正常关闭。'))
  }
  private async lock<T>(id:string,run:()=>Promise<T>,kind:'account'|'call'='account') {
    this.lifetime.signal.throwIfAborted()
    if (this.locked.has(id)) throw httpError(409,'此同伴有 B 站操作进行中，请稍后再试。')
    this.locked.set(id,kind)
    try { return await run() } finally { this.locked.delete(id) }
  }
  private async cleanup(key:string) {
    try {
      await this.uploads.cancel(key)
      await this.credentials.deleteBilibili(key)
      await rm(join(this.directory,key),{recursive:true,force:true})
      if (!this.lifetime.signal.aborted) this.store.cleared(key)
    } catch { this.ctx.logger?.warn('下次加载时将重新清理已删除同伴的 B 站登录。') }
  }
  async deleting<T>(id:string,remove:()=>Promise<T>) {
    return this.lock(id,async()=>{
      const link=this.store.get(id)
      const result=await remove()
      if (link && !this.store.get(id)) await this.cleanup(link.key)
      return result
    })
  }
  private view(id:string) {
    const c=this.store.get(id)
    return {revision:c?.revision??0,enabled:!!c?.enabled,...biliSettings(c),accountId:c?.accountId??'',
      actions,categories:BILI_CATEGORIES,history:this.store.recent(id)}
  }
  async manage(body:Fields,abort:AbortSignal) {
    const {id,op}=body
    if (!isPartnerId(id)) throw httpError(400,'请选择同伴。')
    const signal=AbortSignal.any([abort,this.lifetime.signal,AbortSignal.timeout(45_000)])
    const guard=()=>{signal.throwIfAborted();this.verify(id)}
    guard()
    if (op==='view') return this.view(id)
    if (op==='legacy') {
      const rows=await legacy(this.workspace,signal)
      guard()
      return {...this.view(id),legacy:rows}
    }
    if (op==='save' || op==='import') {
      let next
      if (op==='import') {
        if (typeof body.legacyId!=='string') throw httpError(400,'请选择原伙伴。')
        const [row]=await legacy(this.workspace,signal,body.legacyId)
        if (!row) throw httpError(404,'未找到原伙伴的 B 站配置。')
        next={...parseBiliSettings(row),enabled:false}
      } else next=settings(body)
      guard()
      const c=this.store.edit(id,body.revision)
      // Saving an unchanged form must not cancel a running media transfer.
      if (op==='save' && c.revision && c.enabled===next.enabled && c.privateActions===next.privateActions &&
          c.autonomousActions===next.autonomousActions && c.enabledActions.length===next.enabledActions.length &&
          next.enabledActions.every(op=>c.enabledActions.includes(op))) return this.view(id)
      const changes={...c,...next}
      await checkAutomation(this.workspace,changes,signal)
      guard()
      if (this.locked.get(id)==='account') throw httpError(409,'B 站账号正在更新，请稍后重试。')
      this.store.save(changes)
      // Reconfiguration invalidates live grants synchronously, including
      // queued media tasks whose initiating turn may already have ended.
      await this.uploads.cancel(c.key)
      guard()
      return this.view(id)
    }
    if (op!=='login' && op!=='login_check' && op!=='status' && op!=='logout') throw httpError(400,'未知的 B 站操作。')
    return this.lock(id,async()=>{
      let c=this.store.edit(id,body.revision)
      if (op==='login' && c.accountId) throw httpError(409,'请先退出当前 B 站账号。')
      if (op==='status' && !c.revision) return {...this.view(id),account:{status:'logged_out',logged_in:false}}
      if (op!=='login' && !c.revision) throw httpError(409,'请先发起扫码登录。')
      if (!this.credentials.available) throw httpError(503,'B 站凭据库暂不可用。')
      if (op==='logout') await this.uploads.cancel(c.key)
      guard()
      let result
      try { result=await this.client.account(c.key,op,signal) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof Error && 'status' in error) throw error
        throw httpError(502,'B 站账号验证失败，请检查连接或重新扫码。')
      }
      const uid='uid' in result && result.logged_in?String(result.uid):''
      try {
        guard()
        if (this.store.get(id)?.revision!==(c.revision||undefined)) throw stale()
        if (uid && uid!==c.accountId) {
          await checkAutomation(this.workspace,{...c,accountId:uid},signal)
          guard()
        }
        if (op==='login') c=this.store.save(c)
        else if ('logged_in' in result && (uid!==c.accountId || op==='logout')) {
          c=this.store.save({...c,accountId:uid,...(!uid && {privateActions:false})})
        }
      } catch (e) {
        if (op==='login_check' && uid && !c.accountId) await this.credentials.deleteBilibili(c.key)
        throw e
      }
      const account={status:result.status,...('url' in result && {url:result.url,expiresIn:result.expiresIn}),
        ...('logged_in' in result && {logged_in:result.logged_in}),
        ...(uid && {uid}),...('name' in result && typeof result.name==='string' && {name:result.name.slice(0,100)}),
        ...('avatar' in result && typeof result.avatar==='string' && /^https:\/\/[\w.-]+\.hdslb\.com\//.test(result.avatar) &&
          {avatar:result.avatar})}
      return {...this.view(id),account}
    })
  }

  grant(partner:string,autonomous=false):BilibiliGrant|undefined {
    const c=this.store.get(partner)
    if (!c?.enabled || (autonomous && !c.autonomousActions) || this.lifetime.signal.aborted) return
    if (autonomous && !c.enabledActions.includes('hot')) return
    const enabled=actions.filter(a=>(!autonomous || ['hot','comment','like'].includes(a.id)) &&
      c.enabledActions.includes(a.id) && (!a.login || c.privateActions && c.accountId)).map(a=>a.id)
    if (!enabled.length) return
    const current=()=>!this.lifetime.signal.aborted && this.store.get(partner)===c
    return {partner,actions:enabled,current,call:(operation,params,caller,valid)=>this.lock(partner,async()=>{
      const signal=AbortSignal.any([caller,this.lifetime.signal,AbortSignal.timeout(300_000)])
      const checkChannel=()=>{
        if (!current() || !enabled.includes(operation)) throw stale()
        this.verify(partner)
      }
      const guard=()=>{signal.throwIfAborted();valid();checkChannel()}
      guard()
      return callBilibili({autonomous,store:this.store,client:this.client,uploads:this.uploads,workspace:this.workspace,
        signal,guard,checkChannel,lifetime:this.lifetime.signal},c,operation,params)
    },'call')}
  }
}
