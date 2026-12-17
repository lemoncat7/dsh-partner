import { createHash } from 'node:crypto'
import { channelTts, ttsProfile } from '../../../src/voice/domain.js'
import type { WeixinChannel } from '../../../src/domain.js'
import { httpError } from '../http.js'
import { visitLegacy } from '../legacy-import.js'
import type { TtsCredentials } from './credentials.js'
import { audioChannels } from '../channel-adapters/definition.js'
import type { Assignment, Profile, TtsStore } from './store.js'

const invalid=()=>httpError(409,'无法核对旧伙伴的语音配置，请先检查原配置。')
const validId=(id:unknown):id is string=>typeof id==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id)

// Read only through the validated local manifest. Never accept a credential
// identifier, endpoint, file or account number from the import request.
async function source(workspace:string,legacyId:string,signal:AbortSignal) {
  const profiles=new Map<string,{profile:Profile;credential?:string}>()
  const rows:WeixinChannel[]=[]
  let found=false
  try {
    await visitLegacy(workspace,legacyId,signal,(state,_root,id)=>{
      if(!Array.isArray(state.companions) || id && state.companions.length!==1)throw invalid()
      for(const person of state.companions) {
        if(person.id!==legacyId)continue
        if(found)throw invalid()
        found=true
        const entries=person.ttsProfiles??[]
        if(!Array.isArray(entries) || entries.length>20)throw invalid()
        for(const entry of entries) {
          if(!validId(entry.id) || profiles.has(entry.id) ||
            entry.credentialId!==undefined && !validId(entry.credentialId))throw invalid()
          const digest=createHash('sha256').update(JSON.stringify([legacyId,entry.id])).digest('hex')
          const profile=ttsProfile({...entry},'legacy-'+digest,Date.now())
          profiles.set(entry.id,{profile,...(entry.credentialId && {credential:entry.credentialId})})
        }
      }
      if(Array.isArray(state.channels))for(const item of state.channels) {
        if(item?.companionId===legacyId && item.tts)rows.push(item)
      }
    })
  } catch {
    signal.throwIfAborted()
    throw invalid()
  }
  if(!found)throw httpError(404,'找不到选择的旧伙伴。')
  if(!profiles.size)throw httpError(409,'这位旧伙伴还没有保存通用语音服务。')
  return {profiles,rows}
}

export async function importVoice(store:TtsStore,vault:TtsCredentials,workspace:string,partner:string,
    legacyId:unknown,signal:AbortSignal,guard:()=>void) {
  if(!validId(legacyId) || legacyId.length>96)throw httpError(400,'请选择要迁入的旧伙伴。')
  const {profiles,rows}=await source(workspace,legacyId,signal)
  guard()
  const existing=new Set(store.profiles(partner).map(p=>p.id))
  const changes:{profile:Profile;key:string}[]=[], defaults:Assignment[]=[]
  for(const channel of audioChannels) {
    const candidates=rows.filter(c=>channel==='qq'?c.platform==='qq':(c.platform??'weixin')==='weixin')
    const account=store.connection(partner,channel)?.accountId
    const eligible=candidates.length<2?candidates:candidates.filter(c=>account && c.accountId===account)
    if(eligible.length!==1)continue
    const item=eligible[0]!.tts!
    const profile=profiles.get(item.profileId)?.profile
    if(!profile)continue
    try {
      defaults.push({...channelTts({...item}),channel,profileId:profile.id,enabled:false})
    } catch {throw invalid()}
  }
  for(const {profile,credential} of profiles.values()) {
    if(existing.has(profile.id))continue
    guard()
    const key=credential?await vault.legacy(credential):''
    if(!key && (credential || profile.provider!=='http'))profile.missingKey=true
    changes.push({profile,key})
  }
  if(changes.length)await vault.commit(partner,changes,guard,()=>{
    store.save(partner,changes.map(c=>c.profile),defaults)
  })
  return {imported:changes.length,missingKeys:changes.filter(c=>c.profile.missingKey).length}
}
