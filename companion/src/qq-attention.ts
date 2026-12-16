import { groupCharacter } from './group-character.js'
import type { Decide, Decision } from './attention-runtime.js'
import type { Attention, AttentionDecision, Recipient } from './channel-types.js'
import type { identityFields } from './identity.js'
import type { DirectMessage } from '../../src/channels/direct/transport.js'
import { GROUP_CONVERSATION_WINDOW_MS, conversationEnded, routeGroupReply, scoreGroupReply, topicContinues, type ReplyScoreContext } from '../../src/channels/qq/reply-rules.js'
import { currentCue, reportedInput } from './attunement.js'
import type { CallEvidence } from './channel-follow.js'
import { groupCheck, rankByTopic } from './memory.js'

export function localInterests(identity:ReturnType<typeof identityFields>) {
  return groupCharacter(identity).interests
}
type Local={decide:Decide;profile:string[]}
type TimelineEntry=NonNullable<Attention['timeline']>[number]
type Candidate={context:string[];timeline?:TimelineEntry[];reason:string;decision?:Promise<AttentionDecision>}
type TurnDecision=AttentionDecision|{anchor:Line;ambient:AttentionDecision}
type Profile = {name:string; persona:string; mood?:string;call?:CallEvidence}
// Arrival controls expiry. QQ send time also rules out replies to a later turn.
type Line = {at:number; sentAt?:number; sender:string; text:string; to?:Recipient; input?:string; parentAt?:number}
type Room = {lines:Line[]; expiry?:NodeJS.Timeout}
const ttl=10*60_000
const roomLimit=128, contextLimit=48, contextChars=5200
const nearbyLimit=6, exchangeLimit=3
const allowed=groupCheck()
const question=/[?？]|[吗呢嘛么][。！!]*$|怎么|为何|哪里|多少|哪种|为什么|谁能|有没有|求助|求推荐|求建议|求支招|要不要|该不该|拿不定主意|不知道(?:该|怎么|选|买)/u
const sharing=/(?:^|[，,。！!])(?:我(?:们)?(?:今天|最近|刚刚?|终于|这两天|现在|也)?|今天|最近|刚刚|终于|这两天)(?:又|也|才|刚|终于|已经|还在|准备|打算|计划|真|特别|好|有点|很|太|想)*(?:下班|加班|到家|毕业|考上|考试|面试|通过|成功|完成|开始|学|出发|出门|去|回来|离职|放假|开心|难过|好累|累|烦|郁闷|激动|纠结|迷茫|发现|遇到|拿到|买了|看到|推荐|喜欢|试了|做了|决定)/u
const continued=/^(?:那|所以|接着|然后|但是|可是|不过|还有|刚才|具体|比如|应该|这个|这两|这样|那个|要是|换成|确实|我也|我倒|我觉得|同意|不同意|说得对|有道理|再说说|你刚)/u
const redirected=/^(?:(?:小|老|阿)[\p{Script=Han}]{1,3}(?:你|能不能|帮我|觉得|在吗|[\s,，:：])|[\p{L}\d_-]{1,6}[，,：:\s]+(?:你(?!们)|请你|给我|帮我))|(?:我问的是|我在跟|我跟.{1,8}说|你俩|你们俩)/u
const closing=/别打断|别插话|别说了|不用安慰|别安慰|让我说完|我自己来|不想聊|闭嘴|私聊|私下/u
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
const overlap=(text:string,target:string)=>!!target && rankByTopic([{kind:'fact',text:target}],text,(_,hit)=>hit?1:undefined).length>0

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

function exchanges(lines:Line[],sender:string) {
  const pairs:Exchange[]=[]
  let reply:Line|undefined
  for(let i=lines.length-1;i>=0 && pairs.length<exchangeLimit;i--) {
    const line=lines[i]!
    if(line.sender!==sender)continue
    if(line.input!==undefined) {
      if(line.input!==reply?.input)reply=line
    } else if(reply && line.text===reply.input) {
      pairs.push({question:line,reply})
      reply=undefined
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
  // An immediately adjacent reaction can follow a verified continuation
  // whose parent has already scrolled out of the six-message classifier.
  const question=turns.at(-2),reply=turns.at(-1)
  if(question?.parentAt!==undefined && question.sender===sender && reply && eligible(reply) &&
    question.text===reply.input && question.at>=question.parentAt && reply.at>=question.at &&
    now-question.parentAt<GROUP_CONVERSATION_WINDOW_MS)return 1
  const strong=.65
  let mass=0,receipts=0,distance=0,uninterrupted=true
  let prompt:string|undefined
  for(let i=turns.length-1;i>=0;i--) {
    const line=turns[i]!
    if(line.input===undefined) {
      if(line.sender!==sender)uninterrupted=false
      else if(line.to==='other' || line.to==='unknown' || conversationEnded(line.text) || closing.test(line.text))break
      else if(line.text===prompt)prompt=undefined
      continue
    }
    // A second delivery (e.g. task completion) is not a second exchange.
    if(prompt!==undefined || !eligible(line))break
    prompt=line.input
    if(!distance)distance=turns.length-i
    mass+=parents[i]!
    receipts++
    if(receipts>=2 && (mass>=strong || (distance===1 && uninterrupted && result.score>=.5 && 1-mass<strong)))
      return distance
  }
}

// The fallback remains available offline, while installing and on overload.
function opportunity(event:DirectMessage,profile:Profile,lines:Line[],now:number,local?:Local,sentAt?:number,pairs:Exchange[]=[]):
  string|undefined|Promise<TurnDecision> {
  const {sender,text}=event
  const nearbyTurns=lines.slice(-nearbyLimit)
  if (profile.call) {
    if (conversationEnded(text)) return
    return classifyCall(profile.call,nearbyTurns,sender,local)
  }
  const latest=lastLine(lines,line=>line.input!==undefined)
  const recent=lastLine(lines,line=>line.sender===sender && line.input!==undefined)
  const context:ReplyScoreContext={
    // Recipient resolution is complete. Do not let legacy directAddress
    // infer another recipient from punctuation or a phrase list.
    name:'',now,seed:text,
    ...(latest && {groupRecent:latest}),...(recent && {recent}),
    singleParticipant:!!latest && latest.sender===sender && lines.every(line=>line.sender===sender),
  }
  const explicit=routeGroupReply(event,context)
  if(explicit?.route==='direct')return explicit.reasons[0]
  if(explicit?.route==='other' || explicit?.route==='closing' || closing.test(text))return
  if(/[@＠]/u.test(text))return
  const participating=nearbyTurns.some(line=>line.input!==undefined)
  const elsewhere=redirected.test(text) && !/^(?:大家|各位|你们|所以|那|我|请问|对了|其实)/u.test(text)
  if((!local || !participating) && elsewhere)return
  // Only a delivered answer to this speaker can anchor a continuation.
  // OneBot timestamps have one-second precision. Do not promote old arrivals.
  const eligible=(line?:Line)=>line?.input!==undefined && line.sender===sender &&
    now-line.at<GROUP_CONVERSATION_WINDOW_MS &&
    (sentAt===undefined || Math.floor(sentAt/1000)>=Math.floor(line.at/1000))
  if(local) {
    const dialogue=dialogueFor(nearbyTurns,sender)
    const earlier:Line[]=[]
    if(!explicit && !elsewhere && recent && !nearbyTurns.includes(recent) &&
      lastLine(lines,line=>line.sender===sender)===recent && pairs[0]?.reply===recent) {
      for(const {question,reply} of pairs) {
        if(!eligible(reply) || question.to==='other' || question.to==='unknown')break
        earlier.unshift(reply)
        if(question.parentAt===undefined)break
      }
    }
    const pending=local.decide({name:profile.name,text:excerpt(text),dialogue,profile:local.profile,excluded:[],
      ...(earlier.length && {earlier:earlier.map(line=>line.text.slice(0,160))})})
    if(pending) {
      const snapshot=lines.slice()
      return pending.then<TurnDecision>(result=>{
        if(!result) {
          const fallback=opportunity(event,profile,snapshot,now,undefined,sentAt)
          return typeof fallback==='string'?'fallback':fallback??'skip'
        }
        if(result.redirected)return 'skip'
        if(result.linked==='self') {
          // A strong parent link and a low interest score can coexist. Only
          // the link answers "whose turn?". Older workers lack an index, so
          // accept their evidence only for an immediately adjacent receipt.
          const index=result.linkedIndex===undefined?nearbyTurns.length-1:result.linkedIndex
          if(Number.isInteger(index) && eligible(nearbyTurns[index]))
            return {anchor:nearbyTurns[index]!,ambient:result.route}
        }
        if(!result.linked && result.earlierIndex!==undefined && Number.isInteger(result.earlierIndex)) {
          const anchor=earlier[result.earlierIndex]
          if(anchor)return {anchor,ambient:result.route}
        }
        if(!explicit && !elsewhere && participating) {
          const distance=threadDistance(nearbyTurns,sender,eligible,result,now)
          if(distance)return {anchor:nearbyTurns.at(-distance)!,ambient:result.route}
        }
        // Training examples balance silence and invitations. A new topic
        // in a busy group needs stronger evidence than a live conversation.
        if(!participating && result.route==='gray' && result.score<2/3)return 'skip'
        return result.route
      })
    }
  }
  if(eligible(nearbyTurns.at(-1)))return Promise.resolve<TurnDecision>({anchor:nearbyTurns.at(-1)!,ambient:'skip'})
  const route=explicit??scoreGroupReply(event,context)
  if(route.reply)return route.reasons[0]
  if(!/[\p{L}\p{N}]/u.test(text))return
  if(currentCue(text).comfort)return '发言者表达了疲惫或难受'
  if(question.test(text))return '群友提出问题或征求建议'
  if(topicContinues(text,context))return '延续伙伴刚参与的群内话题'
  if(!reportedInput(text) && sharing.test(text))return '群友分享近况或感受'
  if(overlap(text,profile.persona))return '话题与群聊人设相关'
  const nearby=lines.slice(-4).filter(line=>line.to!=='other' && line.to!=='unknown')
  if(nearby.length && (continued.test(text) || nearby.some(line=>overlap(text,line.text))))
    return '群友正在接续讨论'
}

// Assign aliases inside this context only. Both the bound speaker and other
// members get the same treatment. No account, group, reply or message IDs.
function history(lines:Line[],sender:string,pairs:Exchange[]=[]) {
  const ids=new Map<string,number>()
  const label=(id:string)=>{
    if(!ids.has(id))ids.set(id,ids.size+1)
    return '群友'+ids.get(id)
  }
  const selected=new Map<Line,string>()
  let remaining=contextChars
  const take=(line:Line)=>{
    if(selected.has(line))return
    const speaker=label(line.sender)
    const from=line.input!==undefined?'伙伴回复'+speaker:
      line.to==='other'?speaker+'对其他人':line.to==='unknown'?speaker+'引用未确认消息':
      line.to?speaker+'对伙伴':speaker
    const item=from+'：'+line.text
    if(item.length>remaining || selected.size===contextLimit)return
    remaining-=item.length
    selected.set(line,item)
  }
  // Keep the six near turns, the last group receipt (for the clock), and
  // three complete exchanges even if long, unrelated messages fill the tail.
  for(const line of lines)label(line.sender)
  for(const line of lines.slice(-nearbyLimit))take(line)
  const latest=lastLine(lines,line=>line.input!==undefined)
  if(latest)take(latest)
  for(const {question,reply} of pairs) {take(question);take(reply)}
  let own=0
  for(let i=lines.length-1;i>=0 && own<4;i--) {
    const line=lines[i]!
    if(line.sender===sender && line.input===undefined) {take(line);own++}
  }
  for(let i=lines.length-1;i>=0 && selected.size<contextLimit && remaining>0;i--)take(lines[i]!)
  const context:string[]=[],timeline:TimelineEntry[]=[]
  const anchors=new Map<Line,TimelineEntry>()
  let last=-1
  for(const [index,line] of lines.entries()) {
    const item=selected.get(line)
    if(!item)continue
    const skipped=index-last-1
    const entry:TimelineEntry={at:line.sentAt??line.at,kind:line.input===undefined?'member':'self',
      ...(line.to && {target:line.to}),...(skipped && last>=0 && {skipped})}
    if(line.input!==undefined)anchors.set(line,entry)
    context.push(item)
    timeline.push(entry)
    last=index
  }
  return {frame:{context:['当前发言者：'+label(sender),...context],timeline},anchors}
}

// One instance per verified connection. Each group has an ordered public
// window. A new speaker contributes to it; only revocation or expiry clears it.
export class QQAttention {
  private readonly rooms=new Map<string,Room>()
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

  delivered(group:string,prompt:string,reply:string,sender:string) {
    if(!sender || !visible(prompt) || !visible(reply,true))return
    const at=this.now(),room=this.room(group,at),input=excerpt(prompt)
    // An @ can arrive through the explicit path. Keep its question once and
    // preserve any intervening messages received during model generation.
    if(!room.lines.some(line=>line.sender===sender && !line.input && line.text===input))
      this.append(group,room,{at,sender,text:input,to:'mention'})
    this.append(group,room,{at,sender,text:excerpt(reply),input})
  }

  consider(group:string,text:string,profile:Profile,sender:string,recipient?:Recipient,local?:Local,sentAt?:number):Candidate|undefined {
    text=text.trim()
    if(!sender || !visible(text))
      return recipient==='mention'?{...history([],sender).frame,reason:'明确 @ 伙伴'}:undefined
    const at=this.now(),room=this.room(group,at)
    const event:DirectMessage={id:'',sender,text,qqGroup:{
      groupId:group,userId:sender,senderName:'',autonomous:true,mentioned:recipient==='mention',
      hasReply:recipient==='self'||recipient==='other'||recipient==='unknown',
      ...((recipient==='self'||recipient==='other') && {replyTo:recipient}),
    }}
    // The roster has already resolved a unique name or alias. Keep the same
    // time window as @ without a second name check or semantic classification.
    const pairs=exchanges(room.lines,sender)
    const reason=recipient==='mention'?'明确 @ 伙伴':
      recipient==='name'?(conversationEnded(text)?undefined:'直接点名伙伴'):
      opportunity(event,profile,room.lines,at,local,sentAt,pairs)
    const line:Line={at,sender,text:excerpt(text),...(recipient&&{to:recipient}),
      ...(sentAt!==undefined && Number.isSafeInteger(sentAt) && sentAt>0 && sentAt<=at && {sentAt})}
    const projection=reason?history(room.lines,sender,pairs):undefined
    this.append(group,room,line)
    if(!reason || !projection)return
    const {frame,anchors}=projection
    if(typeof reason==='string')return {...frame,reason}
    return {...frame,reason:'结合群内上下文判断是否接话',decision:reason.then(route=>{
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
    })}
  }
}
