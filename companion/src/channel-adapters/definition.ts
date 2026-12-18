// Data only. Reading a session, journal or legacy manifest must not import
// the network clients, open a channel, or depend on DSH services.
const direct={
  scheme:'http',tokenRequired:true,bindOnFirstMessage:false,groups:false,
  attachments:false,notify:false,audio:false,pollIntervalMs:2200,reconnectLimit:6,
} as const

export const channelDefinitions={
  qq:{...direct,scheme:'websocket',tokenRequired:false,groups:true,attachments:'images',audio:true,notify:true,noticeLabel:'QQ 私聊',
    pollIntervalMs:150,reconnectLimit:Infinity},
  wechat:{...direct,bindOnFirstMessage:true,attachments:true,audio:true,notify:true,noticeLabel:'微信私聊'},
  matrix:direct,
  mattermost:{...direct,pollIntervalMs:8000},
} as const

export type Platform=keyof typeof channelDefinitions
export const platforms=Object.freeze(Object.keys(channelDefinitions) as Platform[])
export function isPlatform(value:unknown):value is Platform {
  return typeof value==='string' && Object.hasOwn(channelDefinitions,value)
}
type Capable<Key extends 'notify'|'audio'>={
  [P in Platform]:typeof channelDefinitions[P][Key] extends true?P:never
}[Platform]
export type NotificationPlatform=Capable<'notify'>
export function supportsNotifications(value:unknown):value is NotificationPlatform {
  return isPlatform(value) && channelDefinitions[value].notify
}
export type AudioChannel=Capable<'audio'>
export function audioChannel(value:unknown):value is AudioChannel {
  return isPlatform(value) && channelDefinitions[value].audio
}
export const audioChannels=Object.freeze(platforms.filter(audioChannel))

export function validEndpoint(url:URL,channel:Platform) {
  const websocket=channelDefinitions[channel].scheme==='websocket'
  return !url.username && !url.password && !url.search && !url.hash &&
    (websocket?url.protocol==='ws:' || url.protocol==='wss:':url.protocol==='http:' || url.protocol==='https:')
}
