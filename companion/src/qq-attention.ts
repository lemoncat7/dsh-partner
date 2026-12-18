import { groupCharacter } from './group-character.js'
import type { Decide, Decision } from './attention-runtime.js'
import type { Attention, AttentionDecision, IncomingMedia, QQAddress, Recipient } from './channel-types.js'
import type { identityFields } from './identity.js'
import { GROUP_CONVERSATION_WINDOW_MS } from '../../src/channels/qq/reply-rules.js'
import heads from '../attention/heads/bge.json' with {type:'json'}
import { tinyScore } from '../attention/features.mjs'
import type { CallEvidence } from './channel-follow.js'
import { groupCheck } from './memory.js'

export function localInterests(identity:ReturnType<typeof identityFields>) {
  return groupCharacter(identity).interests
}
type Local={decide:Decide;profile:string[]}
type TimelineEntry=NonNullable<Attention['timeline']>[number]
type Candidate=Pick<Attention,'context'|'timeline'|'reason'|'peer'|'relation'> & {decision?:Promise<AttentionDecision>;reference?:IncomingMedia}
type TurnDecision=AttentionDecision|{anchor:Line;ambient:AttentionDecision}
type Profile = {name:string; persona:string; mood?:string;call?:CallEvidence}
// Arrival controls expiry. QQ send time also rules out replies to a later turn.
type Speaker = {sender:string; address?:QQAddress; speakerNo?:number; targetNo?:number}
type Line = Speaker & {at:number; sentAt?:number; text:string; to?:Recipient; input?:string; parentAt?:number;
  key?:symbol; source?:symbol; parts?:readonly string[]}
type Room = {lines:Line[]; expiry?:NodeJS.Timeout}
const ttl=10*60_000
const roomLimit=128, contextLimit=48, contextChars=5200
const nearbyLimit=6, exchangeLimit=3
const allowed=groupCheck()
const excerpt=(text:string)=>text.normalize('NFKC').replace(/\d{5,}/gu,'〔数字已隐去〕')
  .replace(/\s+/gu,' ').trim().slice(0,360).replace(/[\uD800-\uDBFF]$/u,'')
const visible=(text:string,self=false)=>!!text.trim() && allowed(text,self?undefined:'fact') && !/[\p{Bidi_Control}]|\[CQ:/iu.test(text)

// The first line identifies the current speaker. Trust only the aligned
// in-memory timeline for authorship, never labels copied from message text.
// A delivered public reply is conversation, not an identity or memory fact.
export function safeGroupContext({context,timeline}:Pick<Attention,'context'|'timeline'>,safe:ReturnType<typeof groupCheck>) {
  const aligned=timeline?.length===context.length-1
  return context.every((line,i)=>safe(line,aligned && i>0 && timeline?.[i-1]?.kind==='self'?undefined:'fact'))
}

function dialogueFor(turns:Line[],sender:string) {
  const ids=new Map([[sender,1]])
  return turns.map(line=>{
    if(!ids.has(line.sender))ids.set(line.sender,ids.size+1)
    return {speaker:line.input===undefined?ids.get(line.sender)!:0,text:line.text.slice(0,160)}
  })
}

// Select only intact question/receipt pairs. A receipt can follow a burst
// of other people's comments, or be a second delivery for the same input.
type Exchange={question:Line;reply:Line}
function lastLine(lines:Line[],match:(line:Line)=>boolean) {
  for(let i=lines.length-1;i>=0;i--)if(match(lines[i]!))return lines[i]
}

const turnedAway=(line:Line)=>line.input===undefined &&
  (line.to==='other' || line.to==='unknown')

// Treat a caption and an attachment as a possible split post only while
// they are adjacent. A reply, third speaker or change of recipient ends it.
function adjacent(lines:Line[],sender:string,now:number) {
  const prior=lines.at(-1)
  if (prior && prior.sender===sender && prior.input===undefined && !turnedAway(prior) &&
      !prior.address?.quoted && now>=prior.at && now-prior.at<30_000) return prior
}

function exchanges(lines:Line[],sender:string) {
  const pairs:Exchange[]=[]
  const questions=new Map<symbol,Line>()
  for(const line of lines)if(line.sender===sender && line.key)questions.set(line.key,line)
  for(let i=lines.length-1;i>=0 && pairs.length<exchangeLimit;i--) {
    const reply=lines[i]!
    if(!reply.source || reply.sender!==sender)continue
    const question=questions.get(reply.source)
    if(question){
      pairs.push({question,reply})
      questions.delete(reply.source)
    }
  }
  return pairs
}

async function classifyCall(call:CallEvidence,lines:Line[],sender:string,local?:Local):Promise<AttentionDecision>{
  const result=await local?.decide({name:'',text:excerpt(call.text),callScore:call.score,
    dialogue:dialogueFor(lines,sender),profile:[],excluded:[]})
  const route=result?.route??(call.score>=.8?'reply':call.score<=.25?'skip':'gray')
  return route==='reply'?'name':route==='skip'?'skip':'check-name'
}

// In a back-and-forth exchange the possible parent lines compete with one
// another, even when all of them are our answers to the same person. Pool
// only those mutually exclusive alternatives, never a peer or another pair.
function threadDistance(turns:Line[],sender:string,eligible:(line?:Line)=>boolean,result:Decision,now:number) {
  const {parents}=result
  if(result.linked || !Array.isArray(parents) || parents.length!==turns.length ||
    parents.some(p=>!Number.isFinite(p) || p<0 || p>1))return
  // A short reaction can score low on topic interest. Keep a live exchange
  // only when the best BGE link is to a reply in this same exchange.
  const question=turns.at(-2),reply=turns.at(-1)
  const strongest=Math.max(...parents)
  if(question?.parentAt!==undefined && question.sender===sender && reply && eligible(reply) &&
    question.key && question.key===reply.source && question.at>=question.parentAt && reply.at>=question.at &&
    now-question.parentAt<GROUP_CONVERSATION_WINDOW_MS && strongest>0 &&
    parents.every((score,i)=>score<strongest || eligible(turns[i])))return 1
  const strong=.65
  let mass=0,receipts=0,distance=0,uninterrupted=true
  let prompt:symbol|undefined
  for(let i=turns.length-1;i>=0;i--) {
    const line=turns[i]!
    if(line.input===undefined) {
      if(line.sender!==sender)uninterrupted=false
      else if(turnedAway(line))break
      else if(line.key===prompt)prompt=undefined
      continue
    }
    // A second delivery (e.g. task completion) is not a second exchange.
    if(prompt!==undefined || !eligible(line) || !line.source)break
    prompt=line.source
    if(!distance)distance=turns.length-i
    mass+=parents[i]!
    receipts++
    if(receipts>=2 && (mass>=strong || (distance===1 && uninterrupted && result.score>=.5 && 1-mass<strong)))
      return distance
  }
}

// The small character head shares the model's features and is bundled once.
// It ranks optional candidates only when the local worker has no result.
function opportunity(sender:string,text:string,profile:Profile,lines:Line[],now:number,local?:Local,sentAt?:number,pairs:Exchange[]=[],awaiting?:Line):
  string|undefined|Promise<TurnDecision> {
  const nearbyTurns=lines.slice(-nearbyLimit)
  if(profile.call)return classifyCall(profile.call,nearbyTurns,sender,local)
  // An explicit recipient change by this speaker ends the old exchange.
  // Keep all lines for context, but only subsequent receipts can anchor a
  // follow-up. Array order also handles several QQ events in one second.
  const boundary=lastLine(lines,line=>line.sender===sender && turnedAway(line))
  // The room is appended to before BGE returns. All tests of who spoke
  // last (including the no-boundary case) must use this arrival snapshot.
  const live=boundary?lines.slice(lines.indexOf(boundary)+1):lines.slice()
  const latest=lastLine(live,line=>line.input!==undefined)
  const recent=lastLine(live,line=>line.sender===sender && line.input!==undefined)
  const participating=nearbyTurns.some(line=>line.input!==undefined && (!boundary || live.includes(line)))
  // Only a delivered answer to this speaker can anchor a continuation.
  // OneBot timestamps have one-second precision. Do not promote old arrivals.
  const eligible=(line?:Line)=>line?.input!==undefined && line.sender===sender &&
    (!boundary || live.includes(line)) &&
    now-line.at<GROUP_CONVERSATION_WINDOW_MS &&
    (sentAt===undefined || Math.floor(sentAt/1000)>=Math.floor(line.at/1000))
  const last=nearbyTurns.at(-1)
  // Only the author of a directed question can add to it while it is being
  // answered. Their own switch of addressee closes that opportunity.
  const open=awaiting && awaiting.sender===sender && now-awaiting.at<GROUP_CONVERSATION_WINDOW_MS &&
    lastLine(lines,line=>line.sender===sender)===awaiting &&
    (sentAt===undefined || sentAt>=(awaiting.sentAt??Math.floor(awaiting.at/1000)*1000))
  const other=!recent && boundary?.to==='other' ? boundary.address?.target : undefined
  const mutual=other && last?.sender===other && last.to==='other' && last.address?.target===sender &&
    now-last.at<GROUP_CONVERSATION_WINDOW_MS && now-boundary!.at<GROUP_CONVERSATION_WINDOW_MS ? last : undefined
  if(local) {
    const dialogue=dialogueFor(nearbyTurns,sender)
    const earlier:Line[]=[]
    if(recent && !nearbyTurns.includes(recent) &&
      lastLine(lines,line=>line.sender===sender)===recent && pairs[0]?.reply===recent) {
      for(const {question,reply} of pairs) {
        if(!eligible(reply) || question.to==='other' || question.to==='unknown')break
        earlier.unshift(reply)
        if(question.parentAt===undefined)break
      }
    }
    // One public reply can be relevant after a burst, but an answer to
    // another person must never enter the sender's continuation candidates.
    const outside=!recent && !mutual && latest?.source &&
      !nearbyTurns.includes(latest) && lines.some(line=>line.key===latest.source) ? latest : undefined
    const pending=local.decide({name:profile.name,text:excerpt(text),dialogue,profile:local.profile,excluded:[],
      ...(eligible(last) && {activeExchange:true}),
      ...(outside && {publicAnswer:outside.text.slice(0,160)}),
      ...(earlier.length && {earlier:earlier.map(line=>line.text.slice(0,160))})})
    if(pending) {
      const snapshot=boundary?lines.slice():live
      return pending.then<TurnDecision>(result=>{
        if(!result) {
          if(open)return 'supplement'
          const fallback=opportunity(sender,text,profile,snapshot,now,undefined,sentAt)
          return typeof fallback==='string'?'fallback':fallback??'skip'
        }
        if(result.redirected)return 'skip'
        if(outside && result.publicLink && !result.linked)return 'gray'
        const index=result.linkedIndex
        const parent=index!==undefined && Number.isInteger(index) ? nearbyTurns[index] : undefined
        // Lack of topic interest alone says little about a second line of
        // the same question. A link to another speaker still wins.
        if(open && (!result.linked || parent===awaiting))return 'supplement'
        if(result.linked==='self') {
          // A strong parent link and a low interest score can coexist. Only
          // the link answers "whose turn?". Older workers lack an index, so
          // accept their evidence only for an immediately adjacent receipt.
          const receipt=index===undefined?last:parent
          if(receipt && eligible(receipt))return {anchor:receipt,ambient:result.route}
          if(receipt?.input!==undefined && receipt.sender===sender &&
              boundary && !live.includes(receipt))return 'skip'
        }
        // Parent selection answers who spoke, not who should respond. A
        // verified @ or quote between peers outweighs topic interest.
        const peer=result.linked==='other' && parent?.input===undefined && parent?.sender!==sender ? parent : undefined
        if(peer && (peer.address?.target===sender || peer.sender===other))return 'skip'
        // Competing exchanges are ambiguous. Keep the chronological record
        // without selecting one person's answer based on their wording.
        if(peer && eligible(recent) && (peer.to==='mention' || peer.to==='self' || peer.to==='name'))
          return 'gray'
        if(!result.linked && result.earlierIndex!==undefined && Number.isInteger(result.earlierIndex)) {
          const anchor=earlier[result.earlierIndex]
          if(anchor)return {anchor,ambient:result.route}
        }
        if(participating) {
          const distance=threadDistance(nearbyTurns,sender,eligible,result,now)
          if(distance)return {anchor:nearbyTurns.at(-distance)!,ambient:result.route}
        }
        if(result.route!=='skip' && (peer || mutual ||
           (result.linked==='self' && parent?.input!==undefined && parent.sender!==sender)))return 'gray'
        return result.route
      })
    }
  }
  if(open)return Promise.resolve<TurnDecision>('supplement')
  if(last && eligible(last))return Promise.resolve<TurnDecision>({anchor:last,ambient:'skip'})
  if(mutual)return
  const score=tinyScore(heads.tiny,excerpt(text))
  if(score>=(lines.length?heads.gate.lo:heads.gate.hi))return '本地轻量模型接话候选'
}

// Assign aliases inside this context only. Both the bound speaker and other
// members get the same treatment. No account, group, reply or message IDs.
function history(lines:Line[],current:Speaker & {at?:number},pairs:Exchange[]=[]) {
  const {sender,address}=current
  const ids=new Map<string,number>()
  let highest=0
  const number=(id:string,prior?:number)=>{
    const n=prior??ids.get(id)??highest+1
    highest=Math.max(highest,n)
    ids.set(id,n)
    return n
  }
  // Number the retained prefix before new arrivals, including people who
  // were only addressed. The numbers expire with the lines themselves.
  for(const line of [...lines,current]){
    line.speakerNo=number(line.sender,line.speakerNo)
    const target=line.address?.target
    if(target)line.targetNo=number(target,line.targetNo)
  }
  const label=(id:string)=>'群友'+ids.get(id)
  const selected=new Map<Line,string>()
  const quote=address?.quotedId
  const quoted=quote ? lastLine(lines,line=>address.quotedSelf ? !!line.parts?.includes(quote) :
    line.sender===address.target && line.address?.messageId===quote) : undefined
  const prior=current.at!==undefined && !address?.quoted ? adjacent(lines,sender,current.at) : undefined
  const ref=address?.media ? undefined : quoted ?? (prior?.address?.media?.only ? prior : undefined)
  const reference=ref?.address?.media?.reference
  let remaining=contextChars
  const take=(line:Line)=>{
    if(selected.has(line))return
    const speaker=label(line.sender)
    const target=line.address?.target && label(line.address.target)
    const from=line.input!==undefined?'伙伴回复'+speaker:
      line.to==='other'?speaker+(line.address?.quoted?'引用':'对')+(target||'其他人'):
      line.to==='unknown'?speaker+'引用未确认消息':
      line.to==='mention' && line.address?.quoted && target?speaker+'引用'+target+'并对伙伴':
      line.to==='self' && line.address?.quoted?speaker+'引用伙伴':
      line.to?speaker+'对伙伴':speaker
    const media=line.address?.media
    const item=(line===quoted?'〔本次引用〕':'')+from+'：'+line.text+(media && !media.only?' '+media.hint:'')
    if(item.length>remaining || selected.size===contextLimit)return
    remaining-=item.length
    selected.set(line,item)
  }
  // Keep the six near turns, the last group receipt (for the clock), and
  // three complete exchanges even if long, unrelated messages fill the tail.
  for(const line of lines.slice(-nearbyLimit))take(line)
  if(quoted)take(quoted)
  const latest=lastLine(lines,line=>line.input!==undefined)
  if(latest)take(latest)
  for(const {question,reply} of pairs) {take(question);take(reply)}
  // Preserve the actual inputs of recent public replies even when the
  // author is different and dozens of comments arrived during generation.
  const sources=new Set(Array.from(selected.keys(),line=>line.source).filter(Boolean))
  for(let i=lines.length-1;i>=0 && sources.size;i--) {
    const line=lines[i]!
    if(line.key && sources.delete(line.key))take(line)
  }
  let own=0
  for(let i=lines.length-1;i>=0 && own<4;i--) {
    const line=lines[i]!
    if(line.sender===sender && line.input===undefined) {take(line);own++}
  }
  for(let i=lines.length-1;i>=0 && selected.size<contextLimit && remaining>0;i--)take(lines[i]!)
  const context:string[]=[],timeline:TimelineEntry[]=[]
  const anchors=new Map<Line,TimelineEntry>()
  const positions=new Map<symbol,number>()
  let last=-1
  for(const [index,line] of lines.entries()) {
    const item=selected.get(line)
    if(!item)continue
    const skipped=index-last-1
    const entry:TimelineEntry={at:line.sentAt??line.at,kind:line.input===undefined?'member':'self',actor:label(line.sender),
      ...(line.to && {target:line.to}),...(skipped && last>=0 && {skipped})}
    if(line===quoted)entry.quoted=true
    if(reference && line===ref)entry.attachmentSource=true
    if(line.key)positions.set(line.key,context.length+1)
    const source=line.source && positions.get(line.source)
    if(source)entry.replyTo=source
    anchors.set(line,entry)
    context.push(item)
    timeline.push(entry)
    last=index
  }
  const peer=label(sender)
  const relation=address?.quotedSelf ? peer+'引用了你已发出的消息。' :
    address?.quoted && address.target ? peer+'引用了'+label(address.target)+'的消息。' : undefined
  return {frame:{context:['当前发言者：'+peer,...context],timeline,peer,...(relation&&{relation}),...(ref && reference && selected.has(ref) && {reference})},anchors}
}

// One instance per verified connection. Each group has an ordered public
// window. A new speaker contributes to it; only revocation or expiry clears it.
export class QQAttention {
  private readonly rooms=new Map<string,Room>()
  private readonly arrivals=new WeakMap<Candidate,Line>()
  constructor(private readonly now:()=>number=Date.now) {}

  private room(group:string,at:number):Room {
    const room=this.rooms.get(group)??{lines:[]}
    if(room.lines.length && (room.lines.at(-1)!.at>at || at-room.lines[0]!.at>=ttl))
      room.lines=room.lines.filter(line=>line.at<=at && at-line.at<ttl)
    this.rooms.delete(group)
    this.rooms.set(group,room)
    if(this.rooms.size>100)this.interrupt(this.rooms.keys().next().value!)
    return room
  }

  private append(group:string,room:Room,line:Line) {
    room.lines.push(line)
    if(room.lines.length>roomLimit)room.lines.shift()
    // One timeout for the oldest entry, even when the group is busy.
    if(room.expiry)return
    const expire=()=>{
      const now=this.now()
      room.lines=room.lines.filter(line=>line.at<=now && now-line.at<ttl)
      if(!room.lines.length)this.interrupt(group)
      else room.expiry=setTimeout(expire,room.lines[0]!.at+ttl-now).unref()
    }
    room.expiry=setTimeout(expire,ttl).unref()
  }

  interrupt(group:string) {
    clearTimeout(this.rooms.get(group)?.expiry)
    this.rooms.delete(group)
  }

  close() {
    for(const group of this.rooms.keys())this.interrupt(group)
  }

  delivered(group:string,prompt:string,reply:string,sender:string,eventId?:string,parts?:readonly string[]) {
    if(!sender || !visible(prompt) || !visible(reply,true))return
    const at=this.now(),room=this.room(group,at),input=excerpt(prompt)
    // An @ can arrive through the explicit path. Keep its question once and
    // preserve any intervening messages received during model generation.
    const matches=room.lines.filter(line=>line.sender===sender && line.input===undefined && line.text===input &&
      (!eventId || (line.address?.messageId && eventId==='qq:'+group+':'+line.address.messageId)))
    // Never attach a delayed receipt to a later, textually identical post.
    // Protocol IDs stay inside the room. A symbol cannot outlive its source
    // as a pointer to its text, author, or QQ identifiers.
    let question=matches.length===1?matches[0]:undefined
    if(!eventId && !matches.length){
      question={at,sender,text:input,to:'mention'}
      this.append(group,room,question)
    }
    const source=question && (question.key??=Symbol())
    this.append(group,room,{at,sender,text:excerpt(reply),input,...(source && {source}),...(parts && {parts})})
  }

  // Bring only confirmed replies to earlier questions into a queued turn.
  // Never copy later speakers, future requests, or unconfirmed model output.
  atDispatch<T extends Attention>(group:string,attention:T):T {
    const current=this.arrivals.get(attention)
    const lines=this.rooms.get(group)?.lines
    if(!current || !lines || lines.at(-1)===current)return attention
    const index=lines.indexOf(current)
    if(index<=0)return attention
    const before=lines.slice(0,index)
    const keys=new Set(before.map(row=>row.key).filter(Boolean))
    const receipts=lines.slice(index+1).filter(row=>row.source && keys.has(row.source))
    if(!receipts.length)return attention
    const historyLines=before.concat(receipts)
    const {frame,anchors}=history(historyLines,current,exchanges(historyLines,current.sender))
    for(const receipt of receipts) {
      const row=anchors.get(receipt)
      if(row)row.afterArrival=true
    }
    return {...attention,...frame}
  }

  consider(group:string,text:string,profile:Profile,sender:string,recipient?:Recipient,local?:Local,sentAt?:number,
    address?:QQAddress,active?:Attention):Candidate|undefined {
    text=text.trim()
    if(!sender || !visible(text))
      return recipient==='mention'?{...history([],{sender}).frame,reason:'明确 @ 伙伴'}:undefined
    const at=this.now(),room=this.room(group,at)
    // A reconnect can replay one event before the durable inbox claims it.
    // One post has one place in the timeline, even when DSH is still busy.
    if(address?.messageId && room.lines.some(row=>row.sender===sender && row.address?.messageId===address.messageId))return
    const pairs=exchanges(room.lines,sender)
    // A text encoder cannot see image bytes. Score the sender's immediately
    // preceding caption with the structured media hint, never a file name.
    // This affects only BGE. The timeline and the original prompt stay exact.
    const prior=address?.media?.only && !address.quoted && !recipient && local && !active?.addressed && adjacent(room.lines,sender,at)
    // Remove the caption from the scoring history too. Otherwise BGE
    // discounts the composite as a duplicate of its own preceding line.
    const caption=prior && !prior.address?.media ? prior : undefined
    const candidateText=caption ? caption.text+' '+text : text
    const dialogue=caption?room.lines.slice(0,-1):room.lines
    const reason=recipient==='mention'?'明确 @ 伙伴':
      recipient==='self'?'引用伙伴已确认发送的消息':
      recipient==='name'?'直接点名伙伴':
      recipient?undefined:opportunity(sender,candidateText,profile,dialogue,at,local,sentAt,pairs,
        active?.addressed ? this.arrivals.get(active) : undefined)
    const line:Line={at,sender,text:excerpt(text),...(recipient&&{to:recipient}),
      ...(address && {address:{...address}}),
      ...(sentAt!==undefined && Number.isSafeInteger(sentAt) && sentAt>0 && sentAt<=at && {sentAt})}
    const projection=reason?history(room.lines,line,pairs):undefined
    this.append(group,room,line)
    if(!reason || !projection)return
    const {frame,anchors}=projection
    const candidate:Candidate={...frame,reason:typeof reason==='string'?reason:'结合群内上下文判断是否接话',
      ...(recipient==='self' && {relation:frame.peer+'引用了你已发出的消息。'})}
    this.arrivals.set(candidate,line)
    if(typeof reason==='string')return candidate
    candidate.decision=reason.then(route=>{
      if(typeof route==='string') {
        if(profile.call && route==='name')line.to='name'
        return route
      }
      // Resolve on the exact snapshot sent with this candidate. New arrivals
      // may have shifted the room while local inference was in flight.
      const anchor=anchors.get(route.anchor)
      if(!anchor)return route.ambient
      anchor.continuation=true
      line.parentAt=route.anchor.at
      return 'continuation'
    })
    return candidate
  }
}
