import type { Context } from '@deepseek-ai/cordis'

import { writeState } from './api-client.js'
const knownSamples = new Set(['xianyue', 'beichen', 'yaya', 'molan', 'chuibai', 'poyan', 'lili'])

export interface ChatIdentity {
  id: string
  name: string
  role: string
  bio: string
  drive: string
  voice: string
  boundary: string
}

interface SessionBinding {
  session: { rename(title: string): Promise<unknown> }
}
interface NativeContext {
  sessions: {
    using<T>(id: string, options: { source: 'controllerOperation'; signal: AbortSignal }, callback: (reference: { binding: SessionBinding }) => T | Promise<T>): Promise<T>
  }
  conversation: {
    input: {
      requestDraftInitialization(binding: SessionBinding, options: { prompt: string; whenDraftExists: 'keep' }): unknown
    }
  }
  uiWorkspace: {
    openSession(id: string): void
  }
}

function isCompanionId(id: string): boolean {
  return knownSamples.has(id) || /^new-[a-z0-9-]{5,65}$/.test(id)
}

export function parseChatIdentity(value: unknown): ChatIdentity | undefined {
  if (typeof value !== 'object' || value === null) return
  const input = value as Partial<Record<keyof ChatIdentity, unknown>>
  const limits = { id: 68, name: 20, role: 32, bio: 180, drive: 100, voice: 100, boundary: 100 }
  const result = {} as ChatIdentity
  for (const field of Object.keys(limits) as Array<keyof ChatIdentity>) {
    if (typeof input[field] !== 'string' || input[field].length > limits[field]) return
    result[field] = input[field].trim()
  }
  if (!isCompanionId(result.id) || !result.name) return
  return result
}

function firstDraft(identity: ChatIdentity): string {
  const details = [
    ['名字', identity.name], ['身份', identity.role], ['简介', identity.bio],
    ['动机', identity.drive], ['表达', identity.voice], ['相处约定', identity.boundary],
  ].filter(([, text]) => text).map(([label, text]) => `${label}：${text}`)
  return '请按下面的角色设定和我对话。\n' + details.join('\n')
}

export function nativeChat(ctx: Context, close: () => void) {
  const host = ctx as unknown as NativeContext
  return async (identity: ChatIdentity, signal: AbortSignal): Promise<void> => {
    const result=await writeState('chat',{id:identity.id},signal)
    if (typeof result.session!=='string') throw Error('DSH 会话无效。')
    if (result.initialize) {
      await host.sessions.using(result.session,{source:'controllerOperation',signal},({binding})=>{
        host.conversation.input.requestDraftInitialization(binding,{prompt:firstDraft(identity),whenDraftExists:'keep'})
      })
    }
    signal.throwIfAborted()
    close()
    host.uiWorkspace.openSession(result.session)
  }
}
