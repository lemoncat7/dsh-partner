import { randomUUID } from 'node:crypto'
import { WeixinApi, WEIXIN_DEFAULT_BASE_URL } from '../../../src/channels/weixin/api.js'
import type { ChannelConfig } from '../channel-types.js'
import { httpError } from '../http.js'
import { identifier } from './protocol.js'
import { endpoint } from './settings.js'

// A ticket belongs to one companion and one plugin lifetime. Only a
// confirmed login reaches the same save path used by manual connections.
export class WechatLogin {
  private readonly login=new Map<string,{id:string;code:string;expires:number}>()
  private readonly wechat=new WeixinApi()

  forget(id:string) { this.login.delete(id) }
  close() { this.login.clear() }
  async scan(id:string,body:Record<string,unknown>,signal:AbortSignal,save:(config:ChannelConfig,token:string)=>Promise<void>) {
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
    await save({channel:'wechat',accountId:result.ilink_bot_id,allowDirect:true,senderId:'',
      baseUrl:endpoint(result.baseurl||WEIXIN_DEFAULT_BASE_URL,'wechat'),groups:[],targetId:''},result.bot_token)
    this.login.delete(id)
    return {phase:'confirmed' as const}
  }
}
