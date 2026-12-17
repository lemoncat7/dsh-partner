import type { ReplyInput } from './channel-types.js'
import type { groupClock } from './conversation-time.js'
import type { groupCheck } from './memory.js'

// Being admitted to the original conversation preserves its tools and
// delivery scope. It does not oblige the character to say something.
export function mayListen(input:ReplyInput) {
  const trigger=input.group?.trigger??input.attention?.trigger
  return input.audience==='group' &&
    (input.attention?.addressed===false || trigger==='continuation' || trigger==='follow')
}

// Keep history on the user side. Every quoted post occupies one line,
// even if a participant pasted a transcript. Only protocol evidence gets
// a cross-reference. Semantic predictions never enter the conversation.
export function groupDialogue(input:ReplyInput,clock:ReturnType<typeof groupClock>|undefined,
    allowed:ReturnType<typeof groupCheck>) {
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
      rows.push('#'+(rows.length+1)+(reply?'（回复 #'+source+'）':'')+' '+single(lines[i]!))
    }
  } else {
    for(const row of recentGroup?.slice(-3)??[]){
      if([row.prompt,row.name,row.reply].every(s=>allowed(s,'fact')))
        rows.push('本人：'+single(row.prompt),single(row.name)+'：'+single(row.reply))
    }
  }
  const peer=attention?.peer??(input.group?.fromOwner?'本人':'群友')
  const current=[clock?.current,peer+'：'+prompt].filter(Boolean).join(' ')
  return (rows.length?'【群聊历史】\n'+rows.join('\n')+'\n\n':'')+'【当前群内发言】\n'+current
}
