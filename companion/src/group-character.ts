import type { identityFields } from './identity.js'
import { groupCheck } from './memory.js'

type Identity=ReturnType<typeof identityFields>
type Character={persona:string;interests:string[]}
const profiles=new WeakMap<Identity,{view:Character;role:string|undefined;address:string|undefined;relation:string|undefined;legacy:string|undefined}>()

// The main role field contains character traits. Older profiles may also
// contain private material. Drop private passages, never project the other
// owner-only fields, and don't mix the old group description into a new role.
const privateLabels=['私下','私密','私聊','私人','隐私','专属','仅限','只在','不公开','保密']
export function groupCharacter(identity:Identity) {
  const cached=profiles.get(identity)
  const {roleText,address,initialRelation,groupPersona}=identity
  if(cached && cached.role===roleText && cached.address===address &&
      cached.relation===initialRelation && cached.legacy===groupPersona)return cached.view
  const safe=groupCheck(identity)
  const plain=groupCheck()
  const traits:string[]=[]
  for(const paragraph of (identity.roleText??'').split(/[\r\n]+/u)) {
    for(const sentence of paragraph.split(/[。！？；]/u)) {
      if(!sentence.trim() || !plain(sentence,'fact'))continue
      // Keep independent clauses such as age or hobbies when another
      // clause names the owner. Never redact just the name in a relationship.
      // A private clause often governs everything after its comma. Keep
      // only the independent public prefix, never the dangling private tail.
      const clauses:string[]=[]
      for(const fragment of sentence.split(/[，,]/u)){
        const clause=fragment.trim()
        if(!clause)continue
        const normalized=clause.normalize('NFKC').replace(/\s+/gu,'')
        if(!safe(clause,'fact') || privateLabels.some(marker=>normalized.includes(marker)))break
        clauses.push(clause)
      }
      const part=clauses.join('，')
      if(!part || !safe(part,'fact'))continue
      if(traits.join('。').length+part.length+1<=800)traits.push(part)
      if(traits.length===10)break
    }
    if(traits.length===10)break
  }
  const text=traits.join('。')
  const legacy=identity.groupPersona?.trim()||''
  const persona=text && safe(text,'fact') ? text : legacy && safe(legacy,'fact') ? legacy : ''
  const source=identity.roleText?.trim()?traits:legacy.split(/[。！？；\n]/u,32)
  const interests=source.filter(s=>s && safe(s,'fact')).slice(0,6).map(s=>s.trim().slice(0,160))
  const view={persona,interests}
  profiles.set(identity,{view,role:roleText,address,relation:initialRelation,legacy:groupPersona})
  return view
}

// Keep the same voice across public entry points. Personality belongs to
// the saved role, not a separate group persona or a canned reply library.
export function characterVoice(name:string,profile:string) {
  return [
    profile && '人物设定 '+JSON.stringify(profile),
    '你就是群里的'+name+'，用你这个年纪平常会说的词，直接说给那个人听，不写署名。',
    '真有话想说时，让脾气露在反应里。玩笑看交情和场合，认真求助就说有用的。',
    '别先复述再点评，也不用拿自己的爱好和编来的经历套近乎。话说完就停，不必追问。',
  ].filter(Boolean).join('\n')
}
