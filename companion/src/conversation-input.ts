import { isReflection } from './tools/names.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { backgroundContext } from './work-route.js'
import { taskPosition, taskState } from './task-state.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { datedPrompt, localStamp } from './conversation-time.js'
import { alignHistory } from './anima-reflection.js'
import { canStoreExchange } from './memory.js'
import { ownerChannel } from './channel-request.js'
import { isHostReminder } from './turn-observer.js'

// DSH projects a plugin notice as user content. Some adapters concatenate it
// with the very next owner message. Never put a delivery instruction, link
// or a previous private-channel transcript in the user's mouth.
export function withoutNotices(messages:GenerateOptions['messages']) {
  return messages.filter(m=>m.role!=='user' || m.source?.kind!=='plugin:@lemoncat7/dsh-companions' ||
    m.source.form!=='notice')
}

export function activityNotice(m:GenerateOptions['messages'][number]) {
  const source=m.role==='user' && m.source
  return !!source && source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice' &&
    !('principal' in source) && !('rpcId' in source) && !('taskOrigin' in source) &&
    !source.qqPrivate && !!m.id?.startsWith('companions-activity-')
}

// Bounded scan of the existing model projection. No additional history reads.
// Stop at a different speaker, a new operation or a different channel.
export function recentTask(messages:GenerateOptions['messages'],continuationId?:string) {
  let current=false,channel:ReturnType<typeof ownerChannel>,turns=0
  let state:string|undefined,origin:string|undefined
  let answered=false
  for (let i=messages.length-1;i>=0 && i>=messages.length-96;i--) {
    const message=messages[i]!
    // On a later signed step, including PTC reflection, look back from
    // the same owner's input. Never reinterpret the current tool steps
    // as part of an earlier request, or cross a new speaker.
    if (!current && continuationId && (message.role==='assistant' || message.role==='tool')) continue
    if (message.role==='assistant' && !state) {
      if (message.content.some(b=>b.type==='tool-call' && !isReflection(b))) return
      if (message.content.some(b=>b.type==='text' && b.text.trim())) answered=true
    }
    if (message.role!=='user') continue
    const source=message.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return
    if (activityNotice(message) || isHostReminder(source) || source.kind==='ptc-mode') continue
    if (source.kind==='user') {
      const platform=ownerChannel(source)
      if (!platform) return
      if (!current) {
        if (continuationId && message.id!==continuationId) return
        current=true
        channel=platform
        continue
      }
      if (platform!==channel || ++turns>6) return
      if (state && (!origin || message.id===origin)) {
        return origin?{来源:taskPosition(turns),接手:'后台已接手',结果:state}:{旧记录:state}
      }
      if (!state && turns>=3) return
      answered=false
    } else if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (!current || state || 'principal' in source || source.qqPrivate || 'rpcId' in source ||
          message.content.length!==1 || message.content[0]?.type!=='text') return
      origin=source.taskOrigin
      if ('taskOrigin' in source && (!origin || typeof origin!=='string' || !answered)) return
      state=taskState(source.summary,message.content[0].text,!!origin)
      if (!state) return
    }
  }
}

// Both kinds of evidence belong to the same signed host step. Keep them
// separate when an earlier request finishes while another is still pending.
export function taskContext(agent:Agent|undefined,messages:Messages,continuationId?:string) {
  const pending=agent && backgroundContext(agent,messages)
  const returned=recentTask(messages,continuationId)
  const facts={
    ...(pending && {待回报:{状态:'后台已接手，原会话尚未收到结果',任务:pending}}),
    ...(returned && {已回报:returned}),
  }
  return {pending:!!pending,text:(pending || returned) &&
    '同伴任务近况 · '+JSON.stringify(facts)+
    '\n仅能确认本次委托的记录。前台让出执行与后台执行分开记录。不能据此推断其他尝试、能力变化或渠道送达。'}
}

// Match completed pairs only to align clocks and deduplicate Brain recall.
// Other messages, including native tool steps, stay in the DSH request.
export function spokenHistory(messages:Messages,input:string,times?:ReadonlyMap<string,number>,
    recent?:unknown,zone='Asia/Shanghai',now=Date.now(),continuationId?:string) {
  const indices:number[]=[]
  const pairs:{prompt:string;reply:string;at?:number}[]=[]
  let current=false,channel:ReturnType<typeof ownerChannel>
  let answer:Extract<GenerateOptions['messages'][number],{role:'assistant'}>|undefined
  for (let i=messages.length-1;i>=Math.max(0,messages.length-24) && pairs.length<6;i--) {
    const m=messages[i]!
    if(m.role==='system' || registryUpdate(m)) continue
    if(m.role==='user' && (isHostReminder(m.source) ||
        (m.source?.kind==='ptc-mode' && !('principal' in m.source))))continue
    // A follow-up step keeps its tools in the host stream. Seek only the
    // confirmed current input. Never cross a different user or a notice.
    if (!current && continuationId && (m.role==='assistant' || m.role==='tool')) continue
    if (current && !answer && activityNotice(m)) continue
    if (answer && m.role==='tool') {
      const prior=messages[i-1]
      if (prior?.role!=='assistant' || prior.source?.kind!=='model')break
      const parts=prior.content.filter(b=>b.type!=='reasoning')
      if (parts.length!==1 || parts[0]?.type!=='tool-call' || !isReflection(parts[0]) ||
          !m.toolCallId || parts[0].id!==m.toolCallId)break
      i--
      continue
    }
    if(m.role==='assistant' && current && !answer && m.source?.kind==='model' &&
       m.content.every(b=>b.type==='text' || b.type==='reasoning')) {
      answer=m
      continue
    }
    if(m.role!=='user'||m.source?.kind!=='user'||('principal' in m.source && m.source.principal?.kind!=='owner')||
        m.content.length!==1||m.content[0]?.type!=='text')break
    const prompt=m.content[0].text.trim()
    if(!current) {
      if(prompt!==input || (continuationId && m.id!==continuationId)) break
      current=true
      channel=ownerChannel(m.source)
      if (!channel) break
      continue
    }
    if(!answer || ownerChannel(m.source)!==channel)break
    const reply=answer.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim()
    if(![prompt,reply].every(spokenText))break
    const at=times?.get(answer.id)
    indices.unshift(i)
    pairs.unshift({prompt,reply,...(at!==undefined && {at})})
    answer=undefined
  }
  const aligned=alignHistory(recent,pairs,zone,now)
  // Never annotate the durable session, assistant output, tool arguments,
  // or the new user message.
  const dated=new Map<number,string>()
  indices.forEach((i,n)=>{
    const original=messages[i]!
    if (original.role!=='user') return
    const sent=original.id && times?.get(original.id)
    const pair=pairs[n]!
    const start=sent && Number.isSafeInteger(sent) && sent>0 && sent<=now && !(pair.at && sent>pair.at)
      ? localStamp(zone,sent) : undefined
    const text=datedPrompt(pair.prompt,aligned.times[n],start)
    if (text===pair.prompt) return
    dated.set(i,text)
  })
  function full() {
    if (!dated.size) return withoutNotices(messages)
    return withoutNotices(messages.map((m,i)=>{
      const text=dated.get(i)
      return text && m.role==='user' ? {...m,content:[{type:'text' as const,text}]} : m
    }))
  }
  return {pairs,aligned,full}
}
const hidden=/\[CQ:|ATTACHMENT:|!\[|\]\((?:<|file:|sandbox:)|\/(?:data|generated|volume\d+|tmp)\/|\.companion-references-|【DSH 状态】|companions_(?:reply|reflect|use_dsh)|(?:^|[\s,{])["']?(?:reply|assistant_reply|source_quote|intent|intensity|mood|appraisal|attunement)["']?\s*[:：=]/imu

export function spokenText(text:string) {
  return text.length<=600 && canStoreExchange(text) && !hidden.test(text)
}

type Messages=GenerateOptions['messages']
function registryUpdate(message:Messages[number]) {
  return message.role==='developer' && message.source.kind==='tool-registry' &&
    message.content.every(b=>b.type==='tool-addition' || b.type==='tool-removal')
}
