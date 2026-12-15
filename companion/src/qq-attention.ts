import type { DirectMessage } from '../../src/channels/direct/transport.js'
import { scoreGroupReply, topicContinues, type ReplyScoreContext } from '../../src/channels/qq/reply-rules.js'
import { currentCue, reportedInput } from './attunement.js'
import { callsByName } from './channel-follow.js'
import { groupCheck, rankByTopic } from './memory.js'

type Profile = {name:string; persona:string; mood?:string}
type Recipient = 'self'|'other'|'unknown'|'mention'
type Line = {at:number; sender:string; text:string; to?:Recipient; input?:string}
type Room = {lines:Line[]; expiry?:NodeJS.Timeout}
const ttl=10*60_000
const allowed=groupCheck()
const question=/[?？]|[吗呢嘛么][。！!]*$|怎么|为何|哪里|多少|哪种|为什么|谁能|有没有|求助|求推荐|求建议|求支招|要不要|该不该|拿不定主意|不知道(?:该|怎么|选|买)/u
const sharing=/(?:^|[，,。！!])(?:我(?:们)?(?:今天|最近|刚刚?|终于|这两天|现在|也)?|今天|最近|刚刚|终于|这两天)(?:又|也|才|刚|终于|已经|还在|准备|打算|计划|真|特别|好|有点|很|太|想)*(?:下班|加班|到家|毕业|考上|考试|面试|通过|成功|完成|开始|学|出发|出门|去|回来|离职|放假|开心|难过|好累|累|烦|郁闷|激动|纠结|迷茫|发现|遇到|拿到|买了|看到|推荐|喜欢|试了|做了|决定)/u
const continued=/^(?:那|所以|接着|然后|但是|可是|不过|还有|刚才|具体|比如|应该|这个|这两|这样|那个|要是|换成|确实|我也|我倒|我觉得|同意|不同意|说得对|有道理|再说说|你刚)/u
const redirected=/^(?:(?:小|老|阿)[\p{Script=Han}]{1,3}(?:你|能不能|帮我|觉得|在吗|[\s,，:：])|[\p{L}\d_-]{1,6}[，,：:\s]+(?:你(?!们)|请你|给我|帮我))|(?:我问的是|我在跟|我跟.{1,8}说|你俩|你们俩)/u
const closing=/别打断|别插话|别说了|不用安慰|别安慰|让我说完|我自己来|不想聊|闭嘴|私聊|私下/u
const excerpt=(text:string)=>text.normalize('NFKC').replace(/\d{5,}/gu,'〔数字已隐去〕')
  .replace(/\s+/gu,' ').trim().slice(0,360).replace(/[\uD800-\uDBFF]$/u,'')
const visible=(text:string)=>!!text.trim() && allowed(text,'fact') && !/[\p{Bidi_Control}]|\[CQ:/iu.test(text)
const overlap=(text:string,target:string)=>!!target && rankByTopic([{kind:'fact',text:target}],text,(_,hit)=>hit?1:undefined).length>0

// Old 伙伴 routing handles explicit mentions, replies, closing turns and
// conversation continuity. The optional external classifier isn't required.
// The final model may stay silent when a local conversational cue fits poorly.
function opportunity(event:DirectMessage,profile:Profile,lines:Line[],now:number) {
  const {sender,text}=event
  const delivered=lines.filter(line=>line.input!==undefined)
  const latest=delivered.at(-1)
  const recent=delivered.filter(line=>line.sender===sender).at(-1)
  const context:ReplyScoreContext={
    name:profile.name,now,seed:text,
    ...(latest && {groupRecent:latest}),...(recent && {recent}),
    singleParticipant:!!latest && latest.sender===sender && lines.every(line=>line.sender===sender),
  }
  const route=scoreGroupReply(event,context)
  if(route.route==='direct')return route.reasons[0]
  if(route.route==='other' || route.route==='closing' || closing.test(text))return
  if(callsByName(text,profile.name))return '直接叫到伙伴名字'
  if(/[@＠]/u.test(text) || redirected.test(text) && !/^(?:大家|各位|你们|所以|那|我|请问|对了|其实)/u.test(text))return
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
function history(lines:Line[],sender:string) {
  const ids=new Map<string,number>()
  const label=(id:string)=>{
    if(!ids.has(id))ids.set(id,ids.size+1)
    return '群友'+ids.get(id)
  }
  for(const line of lines)label(line.sender)
  const context:string[]=[]
  let remaining=2200
  for(const line of lines.slice().reverse()) {
    const speaker=label(line.sender)
    const from=line.input!==undefined?'伙伴回复'+speaker:
      line.to==='other'?speaker+'对其他人':line.to==='unknown'?speaker+'引用未确认消息':
      line.to?speaker+'对伙伴':speaker
    const item=from+'：'+line.text
    if(item.length>remaining)break
    remaining-=item.length
    context.unshift(item)
  }
  return ['当前发言者：'+label(sender),...context]
}

// One instance per verified connection. Each group has an ordered public
// window. A new speaker contributes to it; only revocation or expiry clears it.
export class QQAttention {
  private readonly rooms=new Map<string,Room>()
  constructor(private readonly now:()=>number=Date.now) {}

  private room(group:string,at:number):Room {
    const room=this.rooms.get(group)??{lines:[]}
    room.lines=room.lines.filter(line=>line.at<=at && at-line.at<ttl)
    this.rooms.delete(group)
    this.rooms.set(group,room)
    if(this.rooms.size>100)this.interrupt(this.rooms.keys().next().value!)
    return room
  }

  private append(group:string,room:Room,line:Line) {
    room.lines.push(line)
    if(room.lines.length>16)room.lines.shift()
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
    if(!sender || !visible(prompt) || !visible(reply))return
    const at=this.now(),room=this.room(group,at),input=excerpt(prompt)
    // An @ can arrive through the explicit path. Keep its question once and
    // preserve any intervening messages received during model generation.
    if(!room.lines.some(line=>line.sender===sender && !line.input && line.text===input))
      this.append(group,room,{at,sender,text:input,to:'mention'})
    this.append(group,room,{at,sender,text:excerpt(reply),input})
  }

  consider(group:string,text:string,profile:Profile,sender:string,recipient?:Recipient):{context:string[];reason:string}|undefined {
    text=text.trim()
    if(!sender || !visible(text))
      return recipient==='mention'?{context:history([],sender),reason:'明确 @ 伙伴'}:undefined
    const at=this.now(),room=this.room(group,at)
    const event:DirectMessage={id:'',sender,text,qqGroup:{
      groupId:group,userId:sender,senderName:'',autonomous:true,mentioned:recipient==='mention',
      hasReply:recipient==='self'||recipient==='other'||recipient==='unknown',
      ...((recipient==='self'||recipient==='other') && {replyTo:recipient}),
    }}
    const reason=recipient==='mention'?'明确 @ 伙伴':opportunity(event,profile,room.lines,at)
    const candidate=reason?{context:history(room.lines,sender),reason}:undefined
    this.append(group,room,{at,sender,text:excerpt(text),...(recipient&&{to:recipient})})
    return candidate
  }
}
