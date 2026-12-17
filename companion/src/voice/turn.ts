import { hasLocalAttachment } from '../channel-files.js'
import type { AudioPayload, AudioReceipt } from '../channel-types.js'
import type { Speech, TtsService } from '../tts/index.js'
import { canStoreExchange } from '../memory.js'

type Route=Pick<Speech,'partner'|'channel'|'inputId'> & {
  routeId:()=>string
  nativeQqVoice:boolean
  group:boolean
  safe:(text:string)=>boolean
  send:(audio:AudioPayload,signal:AbortSignal,guard:()=>void)=>Promise<AudioReceipt>
}
type Service=Pick<TtsService,'status'|'deliver'|'deliverFile'>
type Action={action:'status'|'speak'|'send_file';path?:string;text?:string;voice?:string;continueTurn?:boolean}

function parse(raw:unknown) {
  const a=raw as Action
  if (!a || typeof a!=='object' || Array.isArray(a) || !['status','speak','send_file'].includes(a.action) ||
      Object.keys(a).some(k=>!['action','path','text','voice','continueTurn'].includes(k)) ||
      (a.continueTurn!==undefined && typeof a.continueTurn!=='boolean') ||
      (a.action==='status' && Object.keys(a).length!==1) ||
      (a.action!=='send_file' && a.path!==undefined) || (a.action!=='speak' && (a.text!==undefined || a.voice!==undefined)))
    throw Error('请检查语音操作和参数。')
  return a
}

// This object is created only for one authenticated inbound event. The model
// can choose words or a local audio file, never a service URL or destination.
export class VoiceTurn {
  private busy=false
  private spoken=new Set<string>()
  transcript:string|undefined
  unknown=false
  constructor(private service:Service,private route:Route) {}
  get closed() {return this.unknown || this.transcript!==undefined}
  delivered(reply:string) {return !!this.transcript || this.spoken.has(reply)}

  async invoke(raw:unknown,signal:AbortSignal,guard:()=>void) {
    const a=parse(raw)
    const {partner,channel,inputId,group,nativeQqVoice,safe,send}=this.route
    signal.throwIfAborted()
    guard()
    if (this.closed || this.busy) throw Error('本轮语音正在发送或已结束，勿重复发送。')
    if (a.action==='status') {
      const info=this.service.status(partner,channel)
      return {...(group?{enabled:info.enabled}:info),nativeQqVoice,sendFile:!group,
        delivery:channel==='qq'?'voice':'audio-attachment'}
    }
    const continuing=a.continueTurn===true
    const text=typeof a.text==='string'?a.text.trim():''
    if (a.action==='send_file') {
      if (group || typeof a.path!=='string' || !a.path.trim() || a.path.length>4096)
        throw Error('仅本人私聊可发送同伴目录中的 WAV 或 MP3。')
    } else if (!text || text.length>2000 || (a.voice!==undefined && (typeof a.voice!=='string' || a.voice.length>200)) ||
        /\[CQ:|\.companion-references-|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/iu.test(text) ||
        !canStoreExchange(text) || hasLocalAttachment(text) || (group && !safe(text))) {
      throw Error('请提供适合当前会话的语音正文，不含隐私、附件或指令。')
    }
    this.busy=true
    try {
      const input:Speech={partner,channel,inputId,text,voice:a.voice,routeId:this.route.routeId(),signal,guard,
        send:(data,active,check,file)=>send({data,file,continuing},active,check)}
      const result=a.action==='send_file'?await this.service.deliverFile({...input,path:a.path!}):
        await this.service.deliver(input)
      const line=result.spokenText || '【语音附件】'
      this.spoken.add(line)
      if (!continuing) this.transcript=line
      return {status:'confirmed',spokenText:result.spokenText,continueTurn:continuing}
    } catch(error) {
      if (error instanceof Error && 'unknown' in error && error.unknown===true) this.unknown=true
      throw error
    } finally {this.busy=false}
  }
}
