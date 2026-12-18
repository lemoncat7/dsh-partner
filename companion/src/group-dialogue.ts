import type { Attention, ReplyInput } from './channel-types.js'
import { groupClock } from './conversation-time.js'
import { groupCheck } from './memory.js'
import { safeGroupContext } from './qq-attention.js'

export type GroupContent={text:string;elapsed:string}

// DSH scans every whitespace-delimited skill gesture, even in a quotation.
// Preserve paths and fractions, and render quoted gestures as literal text.
const literal=(line:string)=>line.replace(/(^|\s)\/(?=[a-z0-9]+(?:-[a-z0-9]+)*(?:\s|$))/gu,'$1／')

// The command marker itself is allowed only on the bound sender's turn.
// Its name and arguments still go through the normal public content checks.
export function publicGroupPrompt(prompt:string,owner:boolean,safe:ReturnType<typeof groupCheck>) {
  return safe(owner?prompt.replace(/^\/([a-z0-9-]+)(?=\s|$)/u,'技能 $1'):prompt,'fact')
}

// Prepare the public text before DSH writes the user event. Use the same
// timestamp and exact words for every subsequent step of this one turn.
export function groupContent(input:ReplyInput,skills:boolean,now=Date.now(),speaker?:string):GroupContent|undefined {
  const {attention,group,previous,follow,prompt}=input
  const allowed=groupCheck(input.identity)
  if(attention && (!publicGroupPrompt(prompt,!!group?.fromOwner,allowed) || !safeGroupContext(attention,allowed)))return
  if(previous && (!allowed(previous.name,'fact') || !allowed(previous.text)))return
  if(follow && (!allowed(follow.prompt,'fact') || !allowed(follow.reply)))return
  const clock=group && groupClock(input.zone,group.at,now,attention?.context??[],attention?.timeline)
  const text=groupDialogue(input,clock,allowed,skills)
  return {text:speaker?'【应答同伴】'+speaker+'\n'+text:text,elapsed:clock?.text??''}
}

// Being admitted to the original conversation preserves its tools and
// delivery scope. It does not oblige the character to say something.
export function mayListen(input:ReplyInput) {
  const trigger=input.group?.trigger??input.attention?.trigger
  return input.audience==='group' &&
    (input.attention?.addressed===false || trigger==='continuation' || trigger==='follow')
}

// Index only rows that actually reached this projection. A receipt's actor
// is its recipient, never the author. Free text cannot supply either role.
function speakerIndex(peer:string,rows:NonNullable<Attention['timeline']>) {
  if(!rows.length)return
  const posts=new Map<string,number[]>()
  const sent:string[]=[]
  let other:string|undefined,quote:string|undefined
  for(const [i,row] of rows.entries()){
    const actor=row.actor
    if(!actor)return
    if(row.kind==='self')sent.push('#'+(i+1)+' → '+actor)
    else {
      if(actor!==peer){
        other=actor
        if(row.quoted)quote=actor
      }
      const numbers=posts.get(actor)??[]
      numbers.push(i+1)
      posts.set(actor,numbers)
    }
  }
  const others=new Set<string>()
  // Include the quoted author and the most recent other speaker, even
  // when there is a burst of participants between them.
  if(other)others.add(other)
  if(quote)others.add(quote)
  if(!others.size && !sent.length)return
  const lines=(actor:string)=>{
    const list=posts.get(actor)
    if(!list)return '在上文没有发言'
    return (list.length>4?'最近说了 ':'说了 ')+list.slice(-4).map(i=>'#'+i).join('、')
  }
  const context=Array.from(others,id=>'另一人'+id+lines(id)+'。').join('')
  const receipts=sent.length?'你最近已发 '+sent.slice(-3).join('、')+'。':''
  return '〔本轮发言人〕'+peer+'，'+lines(peer)+'。'+context+receipts
}

// Keep history on the user side. Every quoted post occupies one line,
// even if a participant pasted a transcript. Only protocol evidence gets
// a cross-reference. Semantic predictions never enter the conversation.
function groupDialogue(input:ReplyInput,clock:ReturnType<typeof groupClock>|undefined,
    allowed:ReturnType<typeof groupCheck>,skills:boolean) {
  const {attention,previous,follow,recentGroup,prompt}=input
  const rows:string[]=[]
  const single=(s:string)=>s.replace(/[\r\n\u2028\u2029]+/gu,' ')
  if(previous){
    rows.push(single(previous.name)+'：'+single(previous.text))
  } else if(follow) {
    rows.push('本人：'+single(follow.prompt),'伙伴回复本人：'+single(follow.reply))
  } else if(attention) {
    const lines=clock?.lines??attention.context
    const timeline=attention.timeline
    const aligned=!!timeline && timeline.length===lines.length-1
    // Entry zero is the current speaker heading, not a historical post.
    const start=aligned || attention.peer?1:0
    for(let i=start;i<lines.length;i++){
      const row=aligned?timeline[i-1]:undefined
      const source=row?.replyTo
      const reply=source && source>0 && source<i && row.kind==='self' &&
        timeline?.[source-1]?.kind==='member' && timeline[source-1]?.actor===row.actor
      rows.push('#'+(rows.length+1)+(reply?'（回复 #'+source+'）':'')+' '+single(lines[i]!)+(row?.attachmentSource?'〔本轮附件来源〕':'')+(row?.afterArrival?'〔排队时送达〕':''))
    }
    const index=aligned && attention.peer && speakerIndex(attention.peer,timeline)
    if(index)rows.push(index)
  } else {
    for(const row of recentGroup?.slice(-3)??[]){
      if([row.prompt,row.name,row.reply].every(s=>allowed(s,'fact')))
        rows.push('本人：'+single(row.prompt),single(row.name)+'：'+single(row.reply))
    }
  }
  const peer=attention?.peer??(input.group?.fromOwner?'本人':'群友')
  const words=skills?(prompt.startsWith('/')?' ':'')+prompt:literal(prompt)
  const current=[clock?.current,peer+'：'+words].filter(Boolean).join(' ')
  return (rows.length?'【群聊历史】\n'+rows.map(literal).join('\n')+'\n\n':'')+'【当前群内发言】\n'+current
}
