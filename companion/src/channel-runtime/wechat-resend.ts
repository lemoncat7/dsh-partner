import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Roster } from '../roster.js'
import type { WorkRoute } from '../work-route.js'
import { canStoreExchange } from '../memory.js'
import { activityNotice } from '../conversation-input.js'
import { isHostReminder } from '../turn-observer.js'
import { channelRequest, ownerChannel } from '../channel-request.js'
import { scopedTool, type ToolAccess } from '../scoped-tool.js'
import { toolNames } from '../tools/names.js'
import { attachmentReply, fileType, taskReply, type TaskVoice } from '../task-reply.js'

type ResendTurn={
  agent:{session:{id:string}}
  route:WorkRoute|undefined
  partner:string
  prompt:string
  firstId:string
  signal:AbortSignal
  valid():boolean
}

// The foreground chooses whether to request a resend. It cannot supply
// paths, recipients or a historical id. Without an exact noun from this
// message the request is scoped to the immediately preceding exchange.
const kinds=new Map([
  ['图片','图片'],['图','图片'],['照片','图片'],['原图','图片'],['漫画','图片'],['image','图片'],['photo','图片'],
  ['音频','音频'],['音乐','音频'],['视频','视频'],['文档','文档'],['报告','文档'],['表格','文档'],
  ['压缩包','压缩包'],['文件','全部'],['附件','全部'],['file','全部'],['attachment','全部'],
])
export type ResendSelection={kind:'previous'}|{kind:'files';type:string}
type Scope={prompt:string;select:(choice:ResendSelection)=>void}

export function resendTool(access:ToolAccess<Scope>) {
  return scopedTool(access,{
    name:toolNames.resend,title:'微信补发',denied:'当前会话不能补发。',
    guidance:'微信本人要求补发旧内容时用 tool=resend，quote 填本轮完整原话。只说再发一次时省略 item，指定附件时 item 摘录原话中的附件类型。不要重新生成。',
    description:'仅按本人本轮明确要求补发给本人。上一轮可重述文字或补发对应文件。明确点名附件类型时可取最近一批同类原件。讨论、引用、否定或要求新作时不用。',
    parameters:{type:'object',required:['quote'],additionalProperties:false,properties:{
      quote:{type:'string',minLength:1},item:{type:'string',enum:[...kinds.keys()]},
    }},
    execute({prompt,select},args){
      const {quote,item}=args as {quote:string;item?:string}
      if (!prompt || quote!==prompt) throw Error('补发需要本人本轮原话。')
      if (item===undefined) select({kind:'previous'})
      else {
        const type=kinds.get(item)
        if (!type || !quote.toLowerCase().includes(item)) throw Error('请确认本人指定的附件类型。')
        select({kind:'files',type})
      }
      return '已登记补发请求，等待核对原回执。'
    },
  })
}

// A bare "send again" refers to the previous exchange, not whichever file
// happens to be most recent. Resolve a completion via the verified origin.
export function previousWechat(messages:GenerateOptions['messages'],id:string) {
  let current=false,origin:string|undefined,reply:string|undefined
  for (let i=messages.length-1;i>=0 && i>=messages.length-96;i--) {
    const m=messages[i]!
    if (!current) {
      if (m.role==='user' && m.id===id && ownerChannel(m.source)==='wechat') current=true
      continue
    }
    if (m.role==='assistant' && !origin && reply===undefined) {
      if (m.source?.kind!=='model' || m.content.some(p=>p.type!=='text' && p.type!=='reasoning')) return
      reply=m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n').trim()
      if (!reply) return
      continue
    }
    if (m.role!=='user') continue
    const source=m.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return
    if (activityNotice(m)) continue
    if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (origin || !source.taskOrigin || !reply || 'principal' in source || 'rpcId' in source ||
          source.qqPrivate || m.content.length!==1 || m.content[0]?.type!=='text' ||
          m.content[0].text!==source.summary) return
      origin=source.taskOrigin
      continue
    }
    if (isHostReminder(source) || source.kind==='ptc-mode') continue
    const request='rpcId' in source && channelRequest(source.rpcId)
    if (source.kind!=='user' || !request || request.platform!=='wechat' || !reply) return
    if (origin && m.id!==origin) continue
    return {digest:request.digest,reply:reply.length<=8000 && canStoreExchange(reply)?reply:''}
  }
}

// Only retry an authorized delivery for the original owner and session.
// ChannelOutbox verifies the hashes of the entire batch before any send.
export async function resendWechat(store:Roster,work:ResendTurn,voice:TaskVoice,
    selection:ResendSelection,messages:GenerateOptions['messages'],parent?:AbortSignal) {
  const {route}=work
  const signal=parent?AbortSignal.any([work.signal,parent]):work.signal
  signal.throwIfAborted()
  const request=channelRequest(route?.requestId)
  if (!route || route.group || request?.platform!=='wechat' || route.partner!==work.partner || voice.target!=='wechat' || !work.valid())
    throw Error('原会话或微信绑定已变更。')
  const connection=store.channels.get(work.partner,'wechat')
  const explicit=selection.kind==='files'
  const type=explicit && selection.type!=='全部'?selection.type:undefined
  const previous=explicit?undefined:previousWechat(messages,work.firstId)
  const {digest}=request
  const receipts=connection && store.channels.claimedBatch(connection,[digest,...(previous?[previous.digest]:[])])
  const current=!!receipts?.has(digest)
  const same=current && previous && receipts?.has(previous.digest)
  const batch=connection && current && (explicit || same)
    ?store.channels.lastFiles(connection,work.agent.session.id,previous?.digest):undefined
  const records=type?batch?.filter(item=>fileType(item.path)===type):batch
  const files=records?.map(file=>file.path)
  const reply=files?.length?await attachmentReply(voice,signal,files):
    same && previous.reply?await taskReply({...voice,previous:previous.reply},signal,{ok:true,text:'',files:[]}):
    await taskReply(voice,signal,{ok:false,text:'找不到这次微信会话里可以核实的原附件，没有重新生成。请对方说明想要哪份文件。',files:[]})
  if (!work.valid()) throw Error('原会话或微信绑定已变更。')
  if (files?.length && records) route.resend={files,hashes:records.map(file=>file.hash)}
  return reply
}
