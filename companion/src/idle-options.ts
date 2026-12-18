import type { Context } from '@deepseek-ai/cordis'
import { socialMode, type SocialMode } from './activity.js'
import { readActivityQQ, socialQQ } from './activity-qq.js'
import type { Bilibili } from './bilibili/index.js'
import { idleBilibili } from './bilibili/activity.js'
import { discovery, explore, publicTopic, type Source, type WebSearch } from './idle-explore.js'
import { groupCharacter } from './group-character.js'
import type { Channels } from './channels.js'
import type { Roster } from './roster.js'
import { collectionEnabled } from './qq-expression.js'
import { organizeStickers } from './qq-maintenance.js'
import { spaceChoice } from './space-choice.js'

export type IdleTask=Extract<NonNullable<ReturnType<Roster['runningActivity']>>,{minutes:number}>
export type IdleModel={llm:Context['llm'];selection:{provider:string;model:string}}
export type VisitResult={kind:'quiet'} | {kind:SocialMode|'qzone'|'bilibili'|'stickers'|'biliSearch'|keyof typeof discovery;text:string;source?:Source} | {kind:'failed'} | {kind:'unknown'}
type Access={
  web?:WebSearch|undefined;id:string;token:string;manual:boolean;signal:AbortSignal
  task:Pick<IdleTask,'modes'|'spaceScope'|'socialGrant'|'visibility'|'published'|'zone'>
  name:string;persona:string;privateTerms:Pick<IdleTask['identity'],'address'|'initialRelation'>
  channels:Pick<Channels,'snowluma'>|undefined;bilibili:Bilibili|undefined
  mood:ReturnType<Roster['publicMood']>;valid:()=>boolean;onSubmit:()=>void
}
type Visit={description:string;run:()=>Promise<VisitResult>}
type Provider=(grant:Access,model:IdleModel|undefined)=>Visit|undefined

// A provider offers a closed action only after checking the actual grant.
// Only the description crosses into the private decision. A visit receives
// neither the model's JSON nor its private prompt. Public text is composed
// separately, against the platform's verified list and current permissions.
type VisitKind='qzone'|'social'|'bilibili'|'stickers'|'biliSearch'
const providers:Record<VisitKind,Provider>={
  qzone({id,task,channels,signal}) {
    const scope=task.spaceScope
    if (!channels || !scope || !task.modes.includes('qzone')) return
    return {description:'浏览一次 QQ 空间',async run(){
      const {text}=await readActivityQQ(channels,id,{kind:'qzone',subject:'QQ 空间',scope},signal)
      return {kind:'qzone',text}
    }}
  },
  social({id,task,channels,signal,token,mood,valid,onSubmit,name,persona,privateTerms},model) {
    const {socialGrant:grant,visibility}=task
    const modes=task.modes.filter(socialMode)
    if (!channels || !model || !grant || !modes.length || !visibility) return
    return {description:'逛 QQ 空间，再决定要不要互动',async run(){
      const choose=spaceChoice(model.llm,model.selection,{
        modes,visibility,zone:task.zone,name,persona,mood,
      },privateTerms,task.published,signal)
      const answer=await socialQQ(channels,id,{modes,token,grant,valid,onSubmit},signal,choose)
      return 'text' in answer ? answer : {kind:answer.kind}
    }}
  },
  stickers({id,manual,channels,signal,token,valid,onSubmit,persona,privateTerms,mood},model) {
    if(manual || !model)return
    const grant=channels?.snowluma(id)
    if(!grant || !collectionEnabled(grant.config))return
    return {description:'整理自己的 QQ 收藏表情包，合适就保持原样',run:()=>organizeStickers(grant,model,{
      signal,token,valid,onSubmit,persona,privateTerms,mood,
    })}
  },
  bilibili({id,manual,bilibili,task,signal,valid,onSubmit,persona,privateTerms},model) {
    const grant=bilibili?.grant(id,true)
    if (!grant || !model || !grant.actions.includes('hot')) return
    const interactive=!manual && grant.actions.some(k=>k==='like'||k==='comment')
    return {description:interactive?'逛 B 站热门，再决定要不要互动':'看看 B 站热门视频列表',run:()=>idleBilibili(grant,{
      ...model,zone:task.zone,persona,privateTerms,valid,onSubmit,readOnly:!interactive,
    },signal)}
  },
  biliSearch({id,bilibili,task,signal,valid,onSubmit,persona,privateTerms},model) {
    if (!task.modes.includes('biliSearch') || !model) return
    const grant=bilibili?.grant(id,true)
    if (!grant?.actions.includes('search')) return
    const description='去 B 站搜自己感兴趣的视频，只看搜索结果'
    const choice={...model,zone:task.zone,persona,privateTerms,valid,onSubmit,readOnly:true}
    return {description,async run(){
      const keyword=await publicTopic(model,description,choice,signal)
      return keyword?idleBilibili(grant,choice,signal,keyword):{kind:'failed'}
    }}
  },
}

export type IdleKind='quiet'|'creation'|'letter'|VisitKind|keyof typeof discovery
export function idleVisits({task,...options}:Omit<Access,'task'|'name'|'persona'|'privateTerms'> & {task:IdleTask},
    model:IdleModel|undefined) {
  const {identity,entry,modes,spaceScope,socialGrant,visibility,published,zone}=task
  // Keep the narrower explicit legacy projection when one was configured.
  const persona=identity.groupPersona?.trim() || groupCharacter(identity).persona
  const privateTerms={...(identity.address && {address:identity.address}),
    ...(identity.initialRelation && {initialRelation:identity.initialRelation})}
  const access:Access={...options,task:{modes,spaceScope,socialGrant,visibility,published,zone},
    name:entry.name,persona,privateTerms}
  const visits=new Map<IdleKind,Visit>()
  for (const kind of Object.keys(providers) as VisitKind[]) {
    const provider=providers[kind]
    const visit=provider(access,model)
    if (visit) visits.set(kind,visit)
  }
  const {web,signal,valid}=options
  if (model && web?.search) for (const kind of modes) {
    if (Object.hasOwn(discovery,kind)) {
      const topic=kind as keyof typeof discovery
      visits.set(topic,{description:discovery[topic],run:()=>explore(topic,web,model,{persona,privateTerms,zone,valid},signal)})
    }
  }
  return visits
}
