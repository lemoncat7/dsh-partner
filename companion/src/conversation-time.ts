import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

// Project the clock only into the current model request. Neither the actor's
// persistent identity nor its Brain validity checks should change every minute.
const fallback = 'Asia/Shanghai'
const clocks = new Map<string,Intl.DateTimeFormat>()
function clock(zone:string):Intl.DateTimeFormat {
  const cached=clocks.get(zone)
  if (cached) return cached
  let value:Intl.DateTimeFormat
  try {
    value=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
      weekday:'long',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
  } catch (error) {
    if (zone===fallback) throw error
    return clock(fallback)
  }
  if (clocks.size>=32) clocks.clear()
  clocks.set(zone,value)
  return value
}
function local(format:Intl.DateTimeFormat,at:number) {
  const parts=Object.fromEntries(format.formatToParts(at).map(({type,value})=>[type,value]))
  return {date:parts.year+'-'+parts.month+'-'+parts.day,weekday:parts.weekday,time:parts.hour+':'+parts.minute}
}
function elapsed(ms:number) {
  const minutes=Math.floor(ms/60_000)
  if (!minutes) return '不足 1 分钟'
  if (minutes<60) return minutes+' 分钟'
  const hours=Math.floor(minutes/60)
  if (hours<24) return hours+' 小时'+(minutes%60?' '+minutes%60+' 分钟':'')
  return Math.floor(hours/24)+' 天'+(hours%24?' '+hours%24+' 小时':'')
}
const valid=(at:unknown,now:number):at is number=>typeof at==='number' && Number.isSafeInteger(at) && at>0 && at<=now

// Brain can also return owner posts from unrelated groups. Use only visible
// native exchanges, before deduplication against this request's spoken turns.
export function lastMainExchange(context:unknown,now:number) {
  if (!context || typeof context!=='object' || !('recent' in context) || !Array.isArray(context.recent)) return
  let last:number|undefined
  for (const item of context.recent) {
    if (item?.source==='main' && valid(item.at,now) && item.at>(last??0) &&
        typeof item.prompt==='string' && item.prompt.trim() && typeof item.reply==='string' && item.reply.trim()) last=item.at
  }
  return last
}

// DSH 0.3 carries timestamps on Session events, not model messages. Read
// the in-memory tail once per turn, retain no text, and only use the IDs of
// messages that independently passed the request's speaker/channel checks.
type LiveSession=Session & { readEvents?(start:number,end:number):Promise<readonly SessionEvent[]> }
export async function messageTimes(session:LiveSession) {
  const times=new Map<string,number>()
  const end=session.seq
  if (!session.readEvents || !Number.isSafeInteger(end) || end<=0) return times
  const start=Math.max(session.inheritedEventCount??0,end-96)
  if (start>=end) return times
  const events=await session.readEvents(start,end)
  for (const e of events) {
    if (e.seq<start || e.seq>=end || e.surfaceOp!=='append') continue
    const id=e.type==='assistant/message' && !e.data.interrupted && e.data.message.source?.kind==='model'
      ? e.data.message.id : e.type==='user/message' && e.data.source?.kind==='user' &&
        (!('principal' in e.data.source) || e.data.source.principal?.kind==='owner') ? e.data.id : undefined
    if (id) times.set(id,times.has(id)?NaN:e.time)
  }
  return times
}

export function localStamp(zone:string|undefined,at:number) {
  const {date,time}=local(clock(zone||fallback),at)
  return date+' '+time
}

// Only old, complete exchanges receive this metadata. Keep the current
// input verbatim. A journal time is a reply time, never an arrival time.
export function datedPrompt(text:string,reply:string|undefined,sent?:string) {
  if (!reply && !sent) return text
  const stamp=sent ? sent+(reply && sent!==reply?' → 回复 '+reply:'') : '回复于 '+reply
  return '〔'+stamp+'〕\n'+text
}

const origins={main:'主会话最近可见的一轮结束于',direct:'这段私聊最近可见的一轮结束于',
  room:'本群最近可见的一轮结束于',task:'本轮请求进入会话的时间是'}
export const journalDays='每日摘要按 UTC+8 归档，归档日不能用来推算上次交流的时间。'
export function conversationTime(zone:string|undefined,scope:keyof typeof origins|'group',at?:number,now=Date.now()) {
  const format=clock(zone || fallback)
  const current=local(format,now)
  const label=scope==='main' || scope==='direct'?'（'+format.resolvedOptions().timeZone+'）':''
  let text='角色当地时间'+label+' '+current.date+' '+current.weekday+' '+current.time+'。'
  if (scope!=='group' && valid(at,now)) {
    const previous=local(format,at)
    text+=origins[scope]+' '+previous.date+' '+previous.time+'，距今'+elapsed(now-at)+
      (previous.date!==current.date?'，已跨日。':'。')
  } else if (scope!=='task' && scope!=='group') text+='没有可核实的上一轮时间，不猜间隔。'
  text+='历史时间按角色当地时区标记，只用于理解先后和间隔。不要例行报时、催促或猜测对方的行踪和心情。'
  return {date:current.date,text}
}

// QQ's clock is a Unix second. The companion reply time is the local
// delivery acknowledgement. Never substitute a DM or browser timestamp.
export function groupClock(zone:string|undefined,at:number|undefined,now:number,
    context:string[],times?:readonly {at:number;kind:'member'|'self';skipped?:number}[]) {
  const format=clock(zone||fallback)
  const stamp=(ms:number)=>{
    const {date,time}=local(format,ms)
    return date+' '+time+':'+String(new Date(ms).getUTCSeconds()).padStart(2,'0')
  }
  const lines=context.slice()
  const current=valid(at,now)?at:undefined
  let last:number|undefined
  if(times && times.length===lines.length-1) {
    times.forEach((line,i)=>{
      if(line.skipped)lines[i+1]='〔中间省略 '+line.skipped+' 条〕'+lines[i+1]
      if(!valid(line.at,now))return
      lines[i+1]=stamp(line.at)+' '+lines[i+1]
      if(line.kind==='self' && current && line.at<=current)last=line.at
    })
  }
  let text=''
  if(current && last) {
    const seconds=Math.floor((current-last)/1000)
    const duration=seconds<60?seconds+' 秒':elapsed(current-last)
    text+='发言时距你上次在本群回复约 '+duration+'。'
  }
  return {lines,text,current:current?stamp(current):''}
}
