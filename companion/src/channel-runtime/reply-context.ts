import { setTimeout as delay } from 'node:timers/promises'
import type { Connection } from '../channel-store.js'
import type { Incoming, ReplyInput } from '../channel-types.js'
import type { AccountJournal } from '../journal.js'
import { canStoreExchange } from '../memory.js'
import { groupStickers } from '../qq-expression.js'
import { requestsVoice } from '../qq-voice.js'
import type { Roster } from '../roster.js'
import type { Accepted } from './inbox.js'

// A channel-scoped presentation hint only. The OneBot adapter independently
// verifies the request, the current settings and the actual send permit.
function wantsVoice(c:Connection,event:Incoming) {
  return c.channel==='qq' && c.replyVoiceEnabled && c.voiceCharacter && (event.groupId || c.replyVoiceGroupId) &&
      event.senderId===c.senderId && !event.mentions && !event.follow && !event.ordinary &&
      (!event.attention || event.attention.addressed) && requestsVoice(event.text)
}

function expression(c:Connection,voice:boolean) {
  if (c.channel!=='qq') return
  if (voice)
    return '本人明确要听语音。优先用已启用的通用语音服务回复。没有可用的通用语音工具时，QQ 渠道会尝试朗读本轮短回复，此时只写自然的口语正文，控制在 200 字以内，不分段，不加表情或动作旁白，不宣称已发送。'
  if (c.facesEnabled) return '在 QQ 聊天中，气氛合适时可偶尔用 [QQ 表情 微笑]，也可选偷笑、呲牙、害羞、拥抱、发呆、流泪、调皮、鼓掌。短句至多两个，渠道自动转换，不需要调用工具。'
}

export function presentation(c:Connection,event:Incoming,relay:boolean) {
  const voice=!!wantsVoice(c,event)
  return {voice,qqStyle:relay?undefined:expression(c,voice)}
}

function privateRecall(roster:Roster,config:Connection,memory:Awaited<ReturnType<AccountJournal['recall']>>) {
  // DSH excerpts require the separate, revocable continuity window. Never
  // rebuild a cleared window or replay another channel from the diary.
  if (config.shareDirect) return {summaries:memory.summaries}
  const turns=memory.recent.slice(-6).filter(row=>row.source==='direct' && row.key &&
    /^[a-f0-9]{64}$/.test(row.key) && canStoreExchange(row.prompt) && canStoreExchange(row.reply))
  const receipts=roster.channels.claimedBatch(config,turns.map(row=>row.key!))
  const recent=turns.filter(row=>receipts.has(row.key!)).map(({prompt,reply,at})=>({prompt,reply,at}))
  return {summaries:memory.summaries,recent}
}

type ContextOptions=ReturnType<typeof presentation> & {
  previous:ReplyInput['previous']
  names:string[]
  recent:ReplyInput['recentGroup']
  history:ReplyInput['history']
  journal:AccountJournal|undefined
  signal:AbortSignal
  guard:()=>void
}

// Only project material for the current audience. In particular a relay
// must not import the sender's private notes or earlier group exchanges.
export async function replyContext(roster:Roster,accepted:Accepted,options:ContextOptions) {
  const {config:c,event,link,profile,audience,member,owner,delivery,attention,follow,safe}=accepted
  const {qqStyle,voice,previous,names,recent,history,journal,signal,guard}=options
  const input:ReplyInput={entry:profile.entry,identity:profile.identity,zone:profile.zone,audience,
    ...(qqStyle && {qqStyle}),
    ...(previous ? {notes:[],previous} : member ? {notes:[]} : roster.accountContext(c.partner,owner,delivery,event.text)),
    ...(attention && !previous && {attention:{context:attention.context,reason:attention.reason,addressed:attention.addressed,
      ...(attention.peer&&{peer:attention.peer}),...(attention.relation&&{relation:attention.relation}),
      ...(attention.trigger&&{trigger:attention.trigger}),...(attention.timeline&&{timeline:attention.timeline})}}),
    ...(names.length && {peers:names}),
    ...(recent?.length && {recentGroup:recent}),
    ...(follow && {follow:{prompt:follow.prompt,reply:follow.reply}}),
    prompt:event.text,history}
  if(event.groupId) {
    const trigger=previous?'relay':attention?.trigger??(attention?.addressed===false?'ambient':event.ordinary?'ordinary':event.named?'name':follow?'follow':'mention')
    // Only a verified inbound identity can influence familiarity. No
    // private names, relationship text or owner ids travel into the group.
    input.group={trigger,...(event.sentAt && {at:event.sentAt}),
      ...(!previous && {fromOwner:!member && event.senderId===c.senderId})}
    // Only accepted public turns reach here. No per-message SDK reads in the listener.
    const expression=input.attention && profile.memory && roster.groupExpression(c.partner)
    const sample=trigger==='ambient' && expression && !expression.manual && roster.publicState?.(c.partner)
    const [guidance,state]=await Promise.all([
      roster.publicGuidance?.(),
      sample ? Promise.race([sample.catch(()=>undefined),delay(750,undefined,{ref:false})]) : undefined,
    ])
    guard()
    if(guidance)input.brainGuidance=guidance
    if(input.attention && expression) {
      input.attention.mood=expression.mood
      if(state)input.attention.brainState=state
    }
  }
  if (event.groupId && !previous && !voice && groupStickers(c) && link.stickerOptions) {
    const list=await link.stickerOptions(event,signal).catch(()=>[])
    guard()
    const choices=list.filter(item=>item.tags.length && item.tags.every(tag=>safe(tag,'fact')))
    if(choices.length)input.stickers={choices}
  }
  if (journal && audience==='direct' && canStoreExchange(event.text)) {
    const memory=await journal.recall(c.partner).catch(()=>undefined)
    guard()
    if (memory) input.journal=privateRecall(roster,c,memory)
  }
  return input
}
