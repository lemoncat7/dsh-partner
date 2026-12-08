import type { Context } from '@deepseek-ai/cordis'

const chatKey = '@lemoncat7/dsh-companions/chat/v1'
const workspaceDirectory = 'dsh-companions'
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

interface WorkspaceInfo {
  workspaceId: string
  path: string
  sessionIds: readonly string[]
}
interface Observable<S> {
  getSnapshot(): S
  subscribe(listener: () => void): () => void
}
interface SessionBinding {
  session: { rename(title: string): Promise<unknown> }
}
interface NativeContext {
  workspaces: {
    list: Observable<{ items: readonly WorkspaceInfo[]; archivedSessionIds: readonly string[] }>
  }
  sessions: {
    create(options: { workspaceId: string }): Promise<string>
    using<T>(id: string, options: { source: 'controllerOperation'; signal: AbortSignal }, callback: (reference: { binding: SessionBinding }) => T | Promise<T>): Promise<T>
  }
  conversation: {
    input: {
      requestDraftInitialization(binding: SessionBinding, options: { prompt: string; whenDraftExists: 'keep' }): unknown
    }
  }
  uiWorkspace: {
    openSession(id: string): void
    createDirectory?(path: string, name: string): Promise<string>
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

function readLinks(): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(chatKey) || '{}')
    if (!saved || typeof saved !== 'object') return {}
    return Object.fromEntries(Object.entries(saved).filter(([key,value]) => isCompanionId(key) && typeof value === 'string' && value.length <= 160))
  } catch {
    return {}
  }
}

export function knownConversations(): string[] {
  return Object.keys(readLinks())
}

export function forgetConversation(id: string): void {
  const links = readLinks()
  if (!Object.hasOwn(links,id)) return
  delete links[id]
  try { localStorage.setItem(chatKey,JSON.stringify(links)) } catch {}
}

function workspaceFor(snapshot: { items: readonly WorkspaceInfo[] }): WorkspaceInfo | undefined {
  return snapshot.items.find(item => item.path.replace(/\\/g, '/').replace(/\/$/,'').endsWith('/' + workspaceDirectory))
}

async function waitForWorkspace(host: NativeContext, signal: AbortSignal): Promise<WorkspaceInfo> {
  const list = host.workspaces.list
  const current = workspaceFor(list.getSnapshot())
  if (current) return current
  return new Promise((resolve, reject) => {
    let stop = () => {}
    const timer = window.setTimeout(() => finish(), 5000)
    const abort = () => finish()
    const finish = (workspace?: WorkspaceInfo) => {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      stop()
      if (workspace) resolve(workspace)
      else reject(new Error('相伴工作区还未就绪，请稍后重试。'))
    }
    stop = list.subscribe(() => {
      const workspace = workspaceFor(list.getSnapshot())
      if (workspace) finish(workspace)
    })
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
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
  const pending = new Map<string, Promise<string>>()
  const createdHere = new Map<string, string>()

  const sessionFor = async (identity: ChatIdentity, signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted()
    const workspace = await waitForWorkspace(host, signal)
    const links = readLinks()
    const localSession = createdHere.get(identity.id)
    const saved = links[identity.id] ?? localSession
    if (saved && host.workspaces.list.getSnapshot().archivedSessionIds.includes(saved)) {
      throw new Error('这段对话已归档，请在 DSH 中恢复后再打开。')
    }
    if (saved && (workspace.sessionIds.includes(saved) || saved === localSession)) return saved
    // The native directory action is permission-scoped. An existing folder or an unavailable
    // picker does not prevent the shared workspace from hosting the conversation.
    await host.uiWorkspace.createDirectory?.(workspace.path, identity.id).catch(() => {})
    signal.throwIfAborted()
    const id = await host.sessions.create({ workspaceId: workspace.workspaceId })
    createdHere.set(identity.id, id)
    try { localStorage.setItem(chatKey, JSON.stringify({ ...readLinks(), [identity.id]: id })) } catch {}
    await host.sessions.using(id, { source: 'controllerOperation', signal }, async ({ binding }) => {
      await binding.session.rename(identity.name)
      host.conversation.input.requestDraftInitialization(binding, { prompt: firstDraft(identity), whenDraftExists: 'keep' })
    })
    return id
  }

  return async (identity: ChatIdentity, signal: AbortSignal): Promise<void> => {
    let connection = pending.get(identity.id)
    if (!connection) {
      const connect = () => sessionFor(identity, signal)
      const created = navigator.locks
        ? Promise.resolve(navigator.locks.request(chatKey + '/' + identity.id, { signal }, connect))
        : connect()
      pending.set(identity.id, created)
      connection = created
    }
    try {
      const id = await connection
      signal.throwIfAborted()
      close()
      host.uiWorkspace.openSession(id)
    } finally {
      if (pending.get(identity.id) === connection) pending.delete(identity.id)
    }
  }
}
