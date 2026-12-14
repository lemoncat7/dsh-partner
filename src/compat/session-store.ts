import * as sessionModule from '@deepseek-ai/dsh-session'

// Session records moved to dsh-session-store in DSH 0.3. Do not load a
// second Session class because identity is used to validate cleanup writes.
const currentModule: string = '@deepseek-ai/dsh-session-store'
const store: typeof sessionModule = typeof sessionModule.appendPluginRecord === 'function'
  ? sessionModule : await import(currentModule)
export const { appendPluginRecord, pluginRecordOf, Session } = store
export type Session = sessionModule.Session
export type SessionEvent = sessionModule.SessionEvent
