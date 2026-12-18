import { QQ_ACTIONS, QQ_ACTION_CATEGORIES, QQ_ACTION_MAP } from '../../src/channels/qq/action-catalog.js'
import { validQqId } from '../../src/channels/qq/settings.js'
import type { ChannelConfig } from './channel-types.js'
import type { Connection } from './channel-store.js'
import { httpError } from './http.js'
import { collectionEnabled, groupStickers } from './qq-expression.js'
import { validVoiceId } from './qq-voice.js'

// The panel receives compact labels only. Action parameters are loaded by
// the scoped tool on demand and never accepted from the browser.
export const qqCatalog={
  categories:QQ_ACTION_CATEGORIES,
  actions:QQ_ACTIONS.map(({id,category,title,effect})=>({id,category,title,effect})),
}

type Fields=Record<string,unknown>
const requiredLists=['relayGroups','followGroups','respondGroups','attentionGroups','communityGroups'] as const
const flags=['groupReplies','mentionSender','facesEnabled','groupStickersEnabled','collectStickers','replyVoiceEnabled'] as const
const ruleFields=new Set(['id','op','channel','version','groups','allowDirect','mirrorDirect','offline',...requiredLists,...flags,
  'allGroups','replyVoiceGroupId','voiceCharacter','autonomousActions','enabledActions','qzoneVisibility'])

// Preserve advanced choices when an older panel only understands the base
// settings. A new sender or endpoint must not inherit a different owner's grants.
export function qqRules(body:Fields,baseUrl:string,accountId:string,prior?:Connection):ChannelConfig {
  const {senderId,groups,allowDirect}=body
  const valid=(v:unknown):v is string=>typeof v==='string' && validQqId(v)
  if (!valid(senderId) || typeof allowDirect!=='boolean' || !Array.isArray(groups) || groups.length>100 || !groups.every(valid))
    throw httpError(400,'请核对本人 QQ 号、私聊开关和群号，最多选择 100 个群。')
  const config:ChannelConfig={channel:'qq',baseUrl,senderId,allowDirect,groups:[...new Set(groups)],targetId:'',accountId}
  const old=prior && prior.baseUrl===baseUrl && prior.senderId===senderId && prior.accountId===accountId ? prior:undefined
  if (old?.excludedStickerIds?.length) config.excludedStickerIds=[...old.excludedStickerIds]
  for (const key of flags) {
    const value=body[key]===undefined?old?.[key]:body[key]
    if (value===undefined) continue
    if (typeof value!=='boolean') throw httpError(400,'请核对 QQ 回复开关。')
    config[key]=value
  }
  if (!allowDirect && (!groups.length || config.groupReplies===false))
    throw httpError(400,'请核对私聊开关和群聊设置，至少保留一种回复方式，或停用连接。')
  if (body.mirrorDirect!==undefined && typeof body.mirrorDirect!=='boolean') throw httpError(400,'请核对私聊记录设置。')
  if (body.mirrorDirect) {
    if (!allowDirect) throw httpError(400,'请先开启本人私聊。')
    config.mirrorDirect=true
  }
  for (const key of [...requiredLists,'allGroups'] as const) {
    const ids=body[key]===undefined?old?.[key]?.filter(g=>config.groups.includes(g)):body[key]
    if (ids===undefined) continue
    if (!Array.isArray(ids) || ids.length>100 || ids.some(g=>!config.groups.includes(g)))
      throw httpError(400,'仅能在指定的 QQ 群内启用群聊选项。')
    if (ids.length) config[key]=[...new Set<string>(ids)]
  }
  if (config.communityGroups?.some(g=>!config.attentionGroups?.includes(g)))
    throw httpError(400,'请为全群参与选择对应群聊的上下文模式。')
  if (config.allGroups?.some(g=>config.attentionGroups?.includes(g) || config.followGroups?.includes(g) || config.respondGroups?.includes(g)))
    throw httpError(400,'「本人每条」不能和同一群的其他接话方式同时开启。')
  const source=body.replyVoiceGroupId===undefined?old?.replyVoiceGroupId:body.replyVoiceGroupId
  if (source!==undefined && source!=='') {
    if (!valid(source) || !config.groups.includes(source)) throw httpError(400,'请从已选的群里选择语音来源群，或清除该选择。')
    config.replyVoiceGroupId=source
  }
  const voice=body.voiceCharacter===undefined?old?.voiceCharacter:body.voiceCharacter
  if (voice!==undefined) {
    if (typeof voice!=='string' || (voice!=='' && !validVoiceId(voice))) throw httpError(400,'音色 ID 格式无效。')
    if (voice.trim()) config.voiceCharacter=voice.trim()
  }
  // Treat the three grant fields as one versioned choice. A stale panel
  // can still edit its own settings, but cannot change part of this grant.
  const keys=['autonomousActions','enabledActions','qzoneVisibility'] as const
  const permissions=keys.some(key=>body[key]!==undefined)?body:old
  if (permissions && keys.some(key=>permissions[key]!==undefined)) {
    const {autonomousActions,enabledActions,qzoneVisibility}=permissions
    if (typeof autonomousActions!=='boolean' || !Array.isArray(enabledActions) ||
        enabledActions.length>QQ_ACTIONS.length || enabledActions.some(id=>typeof id!=='string' || !QQ_ACTION_MAP.has(id)) ||
        (qzoneVisibility!==1 && qzoneVisibility!==4 && qzoneVisibility!==64))
      throw httpError(400,'请核对 SnowLuma 能力开关、已选操作和空间可见范围。')
    if (prior && !old && (autonomousActions || enabledActions.length))
      throw httpError(400,'更换账号或地址后，请先保存连接，再重新授权 SnowLuma 能力。')
    config.autonomousActions=autonomousActions
    config.enabledActions=[...new Set<string>(enabledActions)]
    config.qzoneVisibility=qzoneVisibility
  }
  if (config.groupStickersEnabled && !groupStickers(config)) {
    if (body.groupStickersEnabled===true)
      throw httpError(400,'请先开启「允许调用 QQ 能力」，并在「收藏表情」中授权「获取自定义表情详情」。')
    // An older panel can revoke the grant without knowing about this switch.
    config.groupStickersEnabled=false
  }
  if(config.collectStickers && !collectionEnabled(config)){
    if(body.collectStickers===true)throw httpError(400,'请先授权获取自定义表情详情、添加收藏表情和修改收藏表情备注。')
    config.collectStickers=false
  }
  return config
}

export function lastRoute(c:Connection) {
  const mode=c.nativeDirect?'native':c.shareDirect?'share':c.lastDirectMode
  return c.channel==='qq' && mode?{lastDirectMode:mode}:{}
}
export function updateQQRules(prior:Connection,body:Fields):Connection {
  if (Object.keys(body).some(k=>!ruleFields.has(k)) || requiredLists.some(k=>!Array.isArray(body[k])) ||
      (!prior.nativeDirect && typeof body.mirrorDirect!=='boolean') ||
      (prior.enabled ? body.offline!==undefined : body.offline!==true))
    throw httpError(400,'请刷新后提交完整的 QQ 回复设置。')
  const rules=qqRules({...body,senderId:prior.senderId,
    mirrorDirect:prior.nativeDirect ? body.allowDirect===true && !!prior.mirrorDirect : body.mirrorDirect},
    prior.baseUrl,prior.accountId,prior)
  const granted=prior.enabled && rules.allowDirect
  return {...rules,partner:prior.partner,key:prior.key,enabled:prior.enabled,version:prior.version+1,
    ...(granted && prior.shareDirect && {shareDirect:true}),
    ...(granted && prior.nativeDirect && {nativeDirect:true}),
    ...(!granted || prior.lastDirectMode?lastRoute(prior):{})}
}
