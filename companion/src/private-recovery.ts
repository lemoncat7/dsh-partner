import { createHash } from 'node:crypto'
import { OneBotConnection } from '../../src/channels/qq/connection.js'
import type { Connection } from './channel-store.js'
import type { PrivateFeed } from './channel-types.js'
import { httpError } from './http.js'
import type { Roster } from './roster.js'
import { canStoreExchange } from './memory.js'

export function receiptHash(account:string,sender:string,group:string|undefined,event:string) {
  return createHash('sha256').update(JSON.stringify([account,sender,group,event])).digest('hex')
}

// One explicit migration request, never a startup scan. The caller supplies
// the pre-migration receipt fingerprint and timestamps, not the dialogue.
// The only accepted pair comes from the pinned friend's own OneBot history.
export async function restorePrivatePair(store:Roster,c:Connection,feed:PrivateFeed,
  token:string,request:Record<string,unknown>,signal:AbortSignal) {
  const {partner,accountId,senderId}=c
  const {receipt,at,repliedAt}=request
  const session=store.linkedSession(partner)
  const profile=store.channelProfile(partner)
  const denied=()=>httpError(409,'未能核实这轮 QQ 私聊，未补录。')
  if(!session || !c.enabled || c.channel!=='qq' || !c.allowDirect || !c.mirrorDirect ||
      typeof receipt!=='string' || !/^[a-f0-9]{64}$/.test(receipt) ||
      typeof at!=='number' || typeof repliedAt!=='number' || !Number.isSafeInteger(at) ||
      !Number.isSafeInteger(repliedAt) || at<=0 || repliedAt<at || repliedAt>=c.version ||
      repliedAt-at>120_000 || !store.channels.claimed(c,receipt) ||
      store.channels.claimed(c,'restored:'+receipt))throw denied()
  const valid=()=>{
    if(signal.aborted || !store.channels.active(c) || store.linkedSession(partner)!==session)return false
    const current=store.channelProfile(partner)
    return current.version===profile.version && current.memory && current.identity.enabled!==false
  }
  if(!valid())throw denied()
  const link=new OneBotConnection(c.baseUrl,token)
  try {
    const who=await link.call('get_login_info',{},signal)
    if(String(who?.user_id)!==accountId)throw denied()
    const history=await link.call('get_friend_msg_history',{user_id:Number(senderId),count:2},signal)
    if(!Array.isArray(history?.messages) || history.messages.length!==2)throw denied()
    const [a,b]=history.messages
    const body=(message:typeof a,from:string,to:string,time:number)=>{
      if(message?.message_type!=='private' || message.sub_type!=='friend' || message.time*1000!==time ||
          String(message.user_id)!==from || String(message.sender?.user_id)!==from ||
          (message.target_id!=null && String(message.target_id)!==to) ||
          message.group_id || !Array.isArray(message.message) || message.message.length!==1 ||
          message.message[0]?.type!=='text')throw denied()
      const text=message.message[0].data?.text
      if(typeof text!=='string' || !canStoreExchange(text))throw denied()
      return text
    }
    if(String(b?.target_id)!==senderId)throw denied()
    const prompt=body(a,senderId,accountId,at),reply=body(b,accountId,senderId,repliedAt)
    const eventId='qq:private:'+a.message_id
    if(receiptHash(accountId,senderId,undefined,eventId)!==receipt || !valid())throw denied()
    if(!await feed({session,partner,accountId,senderId,eventId,prompt,reply,name:profile.entry.name,at,repliedAt,valid}))
      throw denied()
    store.channels.claim(c,'restored:'+receipt)
  } finally {link.close()}
}
