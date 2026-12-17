import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { audioType, MAX_AUDIO_BYTES } from '../../../src/voice/synthesize.js'
import { withDeliveryFiles } from '../channel-files.js'
import type { ChannelAttachment, Platform } from '../channel-types.js'
import { audioChannel } from '../channel-adapters/definition.js'
import type { Profile, TtsStore } from './store.js'

export interface Speech {
  partner:string
  channel:Platform
  routeId:string
  inputId:string
  text:string
  voice?:string|undefined
  signal:AbortSignal
  guard:()=>void
  send:(data:Buffer,signal:AbortSignal,guard:()=>void,file:ChannelAttachment)=>
    Promise<string|{confirmed:true;messageId?:string|undefined}>
}
type Confirmation={status:'confirmed';spokenText:string;messageId?:string}
type Audio={data:Buffer;mediaType:string}
export type Generate=(partner:string,p:Profile,text:string,voice:string,signal:AbortSignal,guard:()=>void)=>Promise<Audio>
const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
const unknown=()=>Object.assign(Error('语音发送结果未确认，请勿重发。'),{unknown:true})
const changed=()=>Error('语音配置或渠道已变化，取消旧投递。')

// Staging is private and lasts exactly one adapter call. The durable receipt
// contains neither the original text nor a reusable path into a workspace.
async function stage(audio:Audio,channel:Platform,signal:AbortSignal,send:(file:ChannelAttachment)=>Promise<Confirmation>) {
  const name=audio.mediaType==='audio/wav'?'语音.wav':'语音.mp3'
  const file:ChannelAttachment={name,path:'',kind:'file',mediaType:audio.mediaType,contentHash:hash(audio.data)}
  if(channel==='qq')return send(file)
  const directory=await mkdtemp(join(tmpdir(),'.companions-voice-'))
  try {
    const path=join(directory,name)
    await writeFile(path,audio.data,{mode:0o600,flag:'wx',signal})
    return await send({...file,path})
  } finally {
    await rm(directory,{recursive:true,force:true}).catch(()=>{})
  }
}

export class SpeechDelivery {
  private jobs=new Map<string,Promise<Confirmation>>()
  constructor(private store:TtsStore,private workspace:string,private lifetime:AbortSignal,
    private check:(id:string)=>void,private generate:Generate) {}

  async speak(input:Speech) {
    const {partner,channel,voice}=input
    if(typeof input.text!=='string' || !input.text.trim() || input.text.length>2000)
      throw Error('语音正文须为 1–2000 字。')
    if(voice!==undefined && (typeof voice!=='string' || voice.length>200))throw Error('音色无效。')
    if(!audioChannel(channel))throw Error('当前渠道暂不支持语音。')
    const active=this.store.active(partner,channel)
    if(!active)throw Error('请先为当前渠道启用通用语音服务。')
    const chosen=voice?.trim() || active.voice
    const guard=()=>{
      if(!active.current())throw changed()
    }
    const text=input.text.trim()
    return this.run({...input,text},['speech',text,chosen],guard,async(signal,check,send)=>{
      const audio=await this.generate(partner,active.profile,text,chosen,signal,check)
      check()
      return stage(audio,channel,signal,file=>send(audio.data,file))
    })
  }
  async file(input:Speech & {path:string}) {
    const {partner,channel,path}=input
    if(!audioChannel(channel))throw Error('当前渠道暂不支持语音。')
    const current=this.store.connection(partner,channel)
    if(!current?.enabled)throw changed()
    const guard=()=>{
      const c=this.store.connection(partner,channel)
      if(!c?.enabled || c.key!==current.key || c.version!==current.version)throw changed()
    }
    const signal=AbortSignal.any([this.lifetime,input.signal])
    signal.throwIfAborted()
    this.check(partner)
    input.guard()
    if(typeof path!=='string' || !path.trim() || path.length>4096)throw Error('请指定当前同伴目录中的音频文件。')
    const local=path.startsWith(partner+sep)?path.slice(partner.length+1):path
    return withDeliveryFiles(join(this.workspace,partner),[local],signal,async files=>{
      const file=files[0]
      if(!file || !['audio/wav','audio/mpeg'].includes(file.mediaType) || (await stat(file.path)).size>MAX_AUDIO_BYTES)
        throw Error('请提供不超过 10 MB 的 WAV 或 MP3 音频。')
      const data=await readFile(file.path,{signal})
      if(audioType(data)!==file.mediaType)throw Error('文件后缀与音频格式不符。')
      return this.run({...input,text:''},['file',file.contentHash],guard,(_signal,_check,send)=>send(data,file))
    })
  }
  private async run(input:Speech,content:unknown[],validate:()=>void,
      perform:(signal:AbortSignal,guard:()=>void,send:(data:Buffer,file:ChannelAttachment)=>Promise<Confirmation>)=>Promise<Confirmation>) {
    const {partner,channel,routeId,inputId,text}=input
    const signal=AbortSignal.any([this.lifetime,input.signal])
    const guard=()=>{
      signal.throwIfAborted()
      input.guard()
      this.check(partner)
      validate()
    }
    guard()
    if(!routeId || !inputId)throw Error('语音消息缺少有效的来源。')
    const id=hash(JSON.stringify([partner,channel,routeId,inputId,...content]))
    const prior=this.jobs.get(id)
    if(prior)return prior
    const saved=this.store.claim(partner,id,text?'generating':'sending')
    const confirmed=(messageId?:string):Confirmation=>({status:'confirmed',spokenText:text,...(messageId && {messageId})})
    if(saved) {
      if(saved.status==='confirmed')return confirmed(saved.messageId)
      if(saved.status==='unknown' || saved.status==='sending')throw unknown()
      throw Error('此语音已尝试过，未自动重试合成或发送。')
    }
    let sending=false
    const send=async(data:Buffer,file:ChannelAttachment)=>{
      guard()
      if(text)this.store.record(partner,id,'sending')
      const outbound=AbortSignal.any([signal,AbortSignal.timeout(60_000)])
      sending=true
      const response=await input.send(data,outbound,()=>{outbound.throwIfAborted();guard()},file)
      const receipt=typeof response==='string'?response:response?.messageId
      if(typeof response!=='string' && response?.confirmed!==true ||
          receipt!==undefined && (typeof receipt!=='string' || !receipt.trim() || receipt==='0' ||
            receipt.length>256 || /[\p{Cc}]/u.test(receipt)))throw unknown()
      this.store.record(partner,id,'confirmed',receipt)
      return confirmed(receipt)
    }
    // Register before any provider/adapter code can re-enter. A crash during
    // synthesis or dispatch leaves a non-retryable claim for the next process.
    const job=Promise.resolve().then(()=>perform(signal,guard,send)).catch(error=>{
      const uncertain=sending && error?.sendRejected!==true
      try {this.store.record(partner,id,uncertain?'unknown':'failed')} catch { /* conservative claim remains */ }
      if(uncertain)throw unknown()
      if(sending)throw Error('渠道拒绝了语音，未自动重发。')
      throw error
    })
    this.jobs.set(id,job)
    try {return await job} finally {this.jobs.delete(id)}
  }
}
