import { relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { channelDefinitions } from '../channel-adapters/definition.js'
import { ChannelDeliveryError, deliveryText, withDeliveryFiles } from '../channel-files.js'
import type { NotifyResult } from '../channel-notify.js'
import type { Connection } from '../channel-store.js'
import type { ChannelAnswer, ChannelAttachment, Incoming, QQSticker, Transport } from '../channel-types.js'
import { receiptHash } from '../private-recovery.js'
import { fileType } from '../task-reply.js'
import type { Roster } from '../roster.js'
import type { TtsService } from '../tts/index.js'
import { VoiceTurn } from '../voice/turn.js'
import type { Accepted } from './inbox.js'

type Route={
  link:Transport
  event:Incoming
  signal:AbortSignal
  guard:()=>void
  segmented:boolean|undefined
}
type Presentation={next:Transport|undefined;sticker:QQSticker|undefined}

function sendQueue() {
  let tail=Promise.resolve()
  return <T>(send:()=>Promise<T>)=>{
    const batch=tail.then(send)
    tail=batch.then(()=>{},()=>{})
    return batch
  }
}

// The same socket owns foreground replies, completed work and notices. Only
// ready batches join this queue. Waiting for a model never blocks a send.
export class ChannelOutbox {
  private readonly enqueue=sendQueue()
  private readonly qqResults=sendQueue()
  constructor(private readonly ctx:Context,private readonly roster:Roster,
    private readonly config:()=>Connection,private readonly root='') {}

  // The current incoming envelope is the only return address. Synthesis
  // happens outside the queue so waiting on a provider never blocks chat.
  voice({config:c,event,link,member,safe,digest}:Accepted,tts?:TtsService) {
    const transmit=link.sendAudio
    if (!tts || !transmit || member || event.mentions || event.wakeOnly ||
        event.senderId!==c.senderId || !channelDefinitions[c.channel].audio ||
        (event.ordinary && (!event.groupId || !c.allGroups?.includes(event.groupId)))) return
    // Groups cannot send local files. Without a synthesis grant there is
    // no usable group audio action to expose to the model.
    if(event.groupId && !tts.offered(c))return
    return new VoiceTurn(tts,{
      partner:c.partner,channel:c.channel,inputId:digest,group:!!event.groupId,safe,
      routeId:()=>receiptHash(c.accountId,event.senderId,event.groupId,c.key),
      nativeQqVoice:c.channel==='qq' && !!c.replyVoiceEnabled,
      send:(audio,signal,guard)=>this.enqueue(()=>transmit.call(link,event,audio,signal,guard)),
    })
  }

  notify(link:Transport,text:string,signal:AbortSignal,guard:()=>void) {
    return this.enqueue(async():Promise<NotifyResult>=>{
      let attempted=false
      try {
        guard()
        if(!link.notify)return 'missed'
        await link.notify(text,signal,()=>{guard();attempted=true})
        return 'sent'
      } catch {
        return attempted?'unknown':'missed'
      }
    })
  }

  // OneBot correlates each reply independently. A slow private completion
  // must not hold up new conversation. Keep iLink uploads serialized.
  send(route:Route,answer:ChannelAnswer,presentation?:Presentation,completion=false) {
    const attachments=!route.event.groupId && channelDefinitions[this.config().channel].attachments
    const run=()=>this.batch(route,answer,attachments,presentation)
    if (completion && !route.event.groupId && this.config().channel==='qq') return this.qqResults(run)
    return attachments?this.enqueue(run):run()
  }

  private async batch(route:Route,answer:ChannelAnswer,attachments:boolean|'images',presentation?:Presentation) {
    const {link,event,signal,guard,segmented}=route
    signal.throwIfAborted()
    // A plain, immediate chat frame enters the transport's guarded send
    // directly. Check standalone turns and queued batches before staging.
    if (!presentation || attachments) guard()
    const originals=answer.files??[]
    const names=attachments==='images'?originals.filter(path=>fileType(path)==='图片'):originals
    const upload=!!attachments && !!names.length
    // Remove links to every local result, including files kept in DSH.
    let text=deliveryText(this.root,answer.reply,originals,upload)
    if (upload && names.length<originals.length)
      text=[text,'其余附件请在 DSH 主会话中查看。'].filter(Boolean).join('\n')
    const send=(files?:readonly ChannelAttachment[])=>link.send(event,text,signal,guard,
      presentation?.next,segmented,files,presentation?.sticker)
    if (upload) {
      await withDeliveryFiles(this.root,names,signal,files=>{
        guard()
        if (answer.resendHashes) {
          // Verify every staged byte before sending even the first bubble.
          if (files.length!==answer.resendHashes.length || files.some((file,i)=>file.contentHash!==answer.resendHashes![i]))
            throw new ChannelDeliveryError('原附件已经变化，未发送。')
        } else if (this.config().channel==='wechat') this.remember(event,names,files)
        return send(files)
      })
      return
    }
    try { await send() }
    catch(error) {
      // A confirmed text with an unconfirmed optional sticker still counts
      // as one delivery. Never signal success for an ambiguous text receipt.
      if(!presentation?.sticker || !(error instanceof ChannelDeliveryError) || !error.sentText)throw error
      return error.message
    }
  }

  private remember(event:Incoming,names:readonly string[],files:readonly ChannelAttachment[]) {
    const c=this.config(),session=this.roster.linkedSession(c.partner)
    if(!session)return
    const digest=receiptHash(c.accountId,event.senderId,event.groupId,event.id)
    const records=files.map((file,i)=>({path:relative(this.root,resolve(this.root,names[i]!)),hash:file.contentHash??''}))
    // The owner can request a verified batch again even if its receipt is lost.
    try {this.roster.channels.rememberFiles(c,session,digest,records)}
    catch {this.ctx.logger?.warn('同伴未能记录本次附件，后续可能无法补发。')}
  }

  // Keep the exact, pre-reserved destination. Do not re-resolve a more
  // recent sender, group or private context after a background task runs.
  finishLater(route:Route,completion:Promise<ChannelAnswer>,status:(message:string)=>void,
    group?:{safe:(text:string)=>boolean;delivered:(text:string)=>void}) {
    const {signal,guard,event}=route
    void completion.then(async answer=>{
      const text=event.groupId?deliveryText(this.root,answer.reply,answer.files??[],false):undefined
      if (text!==undefined && !group?.safe(text)) throw Error('群回复不可公开')
      await this.send(route,text===undefined?answer:{reply:text},undefined,true)
      status('后台任务结果已送达')
      if (group && text!==undefined && !signal.aborted && !answer.reply.startsWith('【DSH 状态】')) {
        // Losing an in-memory context hint cannot undo a confirmed delivery.
        try {guard();group.delivered(text)} catch { /* Grant may have changed. */ }
      }
    }).catch(error=>{
      if (signal.aborted) return
      status(error instanceof ChannelDeliveryError?error.message:'后台结果未确认送达，未自动重发，请在 DSH 会话中查看。')
    })
  }
}
