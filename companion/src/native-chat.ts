import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { writeState } from './api-client.js'
import { isPartnerId, isRoomId } from './shared-state.js'

export interface ChatIdentity {
  id: string
  version?: number
}

export function parseChatIdentity(value: unknown): ChatIdentity | undefined {
  if (value && typeof value === 'object' && 'id' in value && isPartnerId(value.id)) return { id: value.id }
  if (value && typeof value === 'object' && 'id' in value && isRoomId(value.id) &&
      'version' in value && typeof value.version==='number' && Number.isSafeInteger(value.version))
    return {id:value.id,version:value.version}
}

export function nativeChat(ctx: Context, close: () => void) {
  return async ({ id, version }: ChatIdentity, signal: AbortSignal): Promise<void> => {
    const result = await writeState(isRoomId(id)?'room-chat':'chat', { id,version }, signal)
    if (typeof result.session !== 'string') throw Error('DSH 会话无效。')
    signal.throwIfAborted()
    // The host supplies the role at assembly time. Never alter the user's draft.
    close()
    ctx.uiWorkspace.openSession(result.session as SessionId)
  }
}
