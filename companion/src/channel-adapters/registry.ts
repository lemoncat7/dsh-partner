import { channelDefinitions, isPlatform, type Platform } from './definition.js'
import { directProtocol } from './direct.js'
import type { ProtocolFactory } from './protocol.js'
import { qqProtocol } from './qq.js'
import { wechatProtocol } from './wechat.js'

// Compile-time exhaustiveness keeps the runtime in sync with stored channel
// ids. Importing a factory must have no side effects.
const adapters={
  qq:{...channelDefinitions.qq,create:qqProtocol},
  wechat:{...channelDefinitions.wechat,create:wechatProtocol},
  matrix:{...channelDefinitions.matrix,create:directProtocol},
  mattermost:{...channelDefinitions.mattermost,create:directProtocol},
} satisfies {[P in Platform]:typeof channelDefinitions[P] & {create:ProtocolFactory}}

export function adapterFor(channel:Platform) {
  if (!isPlatform(channel)) throw Error('未知的渠道类型。')
  return adapters[channel]
}
