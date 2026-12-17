import type { ChannelConfig, Platform } from '../channel-types.js'
import type { Connection } from '../channel-store.js'
import { httpError } from '../http.js'
import { qqRules } from '../qq-policy.js'
import { validEndpoint } from './definition.js'
import { identifier } from './protocol.js'

type Fields=Record<string,unknown>
export function endpoint(value:unknown,platform:Platform) {
  if (typeof value==='string' && value.length<=2048) {
    const url=URL.parse(value)
    if (url && validEndpoint(url,platform)) {
      if (platform==='wechat' && (url.protocol!=='https:' || url.port ||
          !/(^|\.)(weixin\.qq\.com|wechat\.com)$/.test(url.hostname))) throw httpError(400,'微信返回的服务地址不可信。')
      return url.href.replace(/\/$/,'')
    }
  }
  throw httpError(400,'请检查渠道服务地址，凭据需单独填写。')
}
export function configure(channel:Platform,body:Fields,prior?:Connection):ChannelConfig {
  const accountId=prior?.accountId??''
  if (channel==='wechat') throw httpError(400,'微信需要扫码登录。')
  const baseUrl=endpoint(body.baseUrl,channel)
  const {senderId,targetId}=body
  if (!identifier(senderId)) throw httpError(400,'请填写本人发言账号。')
  if (channel==='qq') return qqRules(body,baseUrl,accountId,prior)
  if (!identifier(targetId)) throw httpError(400,'请填写双人会话 ID。')
  return {channel,baseUrl,senderId,targetId,groups:[],allowDirect:true,accountId}
}

type RouteAccess={native:boolean;running:boolean;memory:boolean}
export function directSettings(prior:Connection,body:Fields,access:RouteAccess):Connection {
  const native=body.op==='native'
  const flag=native?'nativeDirect':'shareDirect'
  const enabled=body[flag]
  if (native && Object.keys(body).some(k=>!['id','op','channel','version',flag].includes(k)))
    throw httpError(400,'主会话直连需单独设置。')
  if (typeof enabled!=='boolean' || !prior.enabled || !prior.allowDirect ||
      !identifier(prior.senderId) || !identifier(prior.accountId) || prior.accountId===prior.senderId)
    throw httpError(409,'请先启用并绑定本人私聊账号。')
  if (!native && prior.nativeDirect)
    throw httpError(409,'请先关闭主会话直连，再设置私聊续接。')
  if (native && enabled && !access.native)
    throw httpError(503,'当前 DSH 不支持主会话直连。')
  if (enabled && !access.running)
    throw httpError(409,'请先确认私聊账号已连接，再开启'+(native?'主会话直连。':'私聊续接。'))
  if (!native && enabled && !access.memory)
    throw httpError(409,'记忆已暂停，请先在「共同记忆」中恢复。')
  if (!!prior[flag]===enabled) return prior
  // Switching to plain text never revives a previous grant.
  const {shareDirect,nativeDirect,lastDirectMode,...rest}=prior
  return {...rest,...(enabled && {[flag]:true}),version:prior.version+1}
}
