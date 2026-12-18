import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { isReflection } from './tools/names.js'
import { isHostReminder } from './turn-observer.js'
import { ownerChannel, channelRequest } from './channel-request.js'
import { activityNotice, spokenText } from './conversation-input.js'
import { sensitive } from './task-privacy.js'

// Read only the current, signed request projection. Ignore tools and host
// reminders. A different speaker, platform or non-text input ends the chain.
export function previousPrompts(messages:GenerateOptions['messages'],id:string) {
  const recent:string[]=[]
  let index=messages.length-1
  while (index>=0 && index>=messages.length-96 && messages[index]?.id!==id) index--
  const input=messages[index]
  if (input?.role!=='user' || input.id!==id || input.source?.kind!=='user') return recent
  const channel=ownerChannel(input.source)
  if (!channel) return recent
  for (let i=index-1;i>=0 && i>=index-96 && recent.length<6;i--) {
    const m=messages[i]!
    if (m.role!=='user') continue
    const source=m.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) break
    if (source.kind!=='user') continue
    if (ownerChannel(source)!==channel || m.content.length!==1 || m.content[0]?.type!=='text') break
    const text=m.content[0].text.trim()
    if (!text || text.length>600 || sensitive.test(text)) break
    recent.unshift(text)
  }
  return recent
}

export interface TaskExchange {本人:string;同伴?:string}

// Read only the bounded, signed projection already available for this
// completion. Stop at a different speaker, a new job, or another delivery.
// A transport must also confirm all the inputs in its current receipt ring.
export function taskUpdates(messages:GenerateOptions['messages'],origin:string,requestId?:string,
    admitted?:(digests:string[])=>boolean) {
  const items:TaskExchange[]=[],digests:string[]=[]
  let start=messages.length-1
  while (start>=0 && start>=messages.length-96 && messages[start]?.id!==origin) start--
  const first=messages[start]
  if (first?.role!=='user' || first.id!==origin || first.source?.kind!=='user' ||
      ('principal' in first.source && first.source.principal?.kind!=='owner')) return []
  const channel=ownerChannel(first.source)
  if (!channel || (requestId ? channel==='local' || !('rpcId' in first.source) || first.source.rpcId!==requestId : channel!=='local')) return []
  let replied=false,waiting:TaskExchange|undefined
  for (let i=start+1;i<messages.length;i++) {
    const message=messages[i]!
    if (message.role==='assistant') {
      if (replied && message.content.some(p=>p.type==='tool-call' && !isReflection(p))) return []
      if (message.source?.kind!=='model' || !message.content.every(p=>p.type==='text' || p.type==='reasoning')) continue
      const reply=message.content.filter(p=>p.type==='text').map(p=>p.text).join('\n').trim()
      if (!reply) continue
      // The first answer acknowledges the job. Only later, visible answers
      // belong to the intervening conversation. Ignore drafts and reasoning.
      if (waiting && spokenText(reply)) waiting.同伴=reply
      waiting=undefined
      replied=true
      continue
    }
    if (message.role!=='user') continue
    const source=message.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return []
    if (activityNotice(message)) { waiting=undefined;continue }
    if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (source.taskOrigin!==origin || 'principal' in source || 'rpcId' in source || source.qqPrivate) return []
      if (items.length && channel!=='local' && (digests.length!==items.length || !admitted?.(digests))) return []
      return items.slice(-4)
    }
    if (isHostReminder(source) || source.kind==='ptc-mode') continue
    if (source.kind!=='user' || !replied || ownerChannel(source)!==channel || message.content.length!==1 ||
        message.content[0]?.type!=='text') return []
    const text=message.content[0].text.trim()
    if (!text || !spokenText(text)) return []
    waiting={本人:text}
    items.push(waiting)
    if (channel!=='local' && 'rpcId' in source) {
      const request=channelRequest(source.rpcId)
      if (!request) return []
      digests.push(request.digest)
    }
  }
  return []
}
