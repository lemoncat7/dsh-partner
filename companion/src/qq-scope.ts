import type { QqAction } from '../../src/channels/qq/action-catalog.js'
import { validQqId } from '../../src/channels/qq/settings.js'
import type { ChannelConfig } from './channel-types.js'

type Fields=Record<string,unknown>
export const qqObject=(v:unknown):v is Fields=>!!v && typeof v==='object' && !Array.isArray(v)
export const qqIdText=(v:unknown)=>typeof v==='string'||Number.isSafeInteger(v)?String(v):''
export const inGroup=(c:ChannelConfig,v:unknown)=>c.groupReplies!==false && validQqId(qqIdText(v)) && c.groups.includes(qqIdText(v))
export const owner=(c:ChannelConfig,v:unknown)=>c.allowDirect && qqIdText(v)===c.senderId
// Sender and destination both matter for sent private messages. A group
// message cannot satisfy a DM request, even if it was written by the owner.
export function belongs(c:ChannelConfig,row:unknown,p:Fields,groupOnly:boolean) {
  if (!qqObject(row) || (row.self_id!==undefined && qqIdText(row.self_id)!==c.accountId)) return false
  if (row.message_type==='group') return p.user_id===undefined && inGroup(c,row.group_id) &&
    (p.group_id===undefined || qqIdText(row.group_id)===qqIdText(p.group_id))
  if (row.message_type!=='private' || groupOnly || p.group_id!==undefined || !c.allowDirect ||
      (row.group_id!=null && row.group_id!==0) || (row.sub_type!=null && row.sub_type!=='friend')) return false
  const sender=qqIdText(qqObject(row.sender)?row.sender.user_id:row.user_id)
  if (row.user_id!==undefined && qqIdText(row.user_id)!==sender) return false
  return sender===c.accountId ? owner(c,row.target_id) :
    owner(c,sender) && (row.target_id===undefined || qqIdText(row.target_id)===c.accountId)
}

export function qqTargets(c:ChannelConfig,action:QqAction,p:Fields) {
  if (action.id==='send_voice' && (p.group_id===undefined)===(p.user_id===undefined))
    throw Error('语音请只选择一个已授权群或本人私聊。')
  if (p.group_id!==undefined) {
    if (!inGroup(c,p.group_id)) throw Error('该群未授权或群聊回复已暂停。')
    if (p.user_id!==undefined && !validQqId(qqIdText(p.user_id))) throw Error('请指定有效的群成员。')
  } else if (p.user_id!==undefined && !owner(c,p.user_id) &&
      !(action.id==='get_profile_like' && p.user_id===0) &&
      !(['get_profile_like','get_stranger_info'].includes(action.id) && qqIdText(p.user_id)===c.accountId))
    throw Error('仅可操作已授权的本人好友。')
  if (action.category==='space') {
    const targets=Array.isArray(p.target_uins)?p.target_uins:[]
    if ((p.ugc_right===16 || p.ugc_right===128) && !targets.length) throw Error('部分可见范围需要指定好友。')
    if ([p.target_uin,p.comment_uin,p.reply_uin,...targets].some(v=>v!==undefined && !validQqId(qqIdText(v))))
      throw Error('请选择有效的空间目标账号。')
  }
}
