import type { Context } from '@deepseek-ai/cordis'
import type { PickOutcome } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { validMentionName } from './room-mention.js'
import { apiPath, isPartnerId } from './shared-state.js'

type Session = { sessionId: string }
type Query = { query: string; quoted?: boolean; drilled: boolean; signal: AbortSignal }
type Pick = { session: Session; candidate: { name: string; value?: string }; action: string }
type Snapshot = {
  items: readonly { workspaceId: string; sessionIds: readonly string[] }[]
  archivedSessionIds: readonly string[]
}
type Directory = {
  workspaceId: string
  kind: 'public' | 'qq' | 'custom' | null
  members: { id: string; name: string }[]
}

// Tiny initials fit the host's 14px icon slot and cost no portrait downloads.
function badge(name: string) {
  const hue = (name.codePointAt(0)! * 47) % 360
  return () => <span aria-hidden="true" style={{
    display: 'grid', placeItems: 'center', width: 17, height: 17, borderRadius: '50%',
    background: 'hsl(' + hue + ' 48% 78% / .5)', fontSize: 11, lineHeight: 1,
  }}>{Array.from(name)[0]}</span>
}

/** Only the native @ picker calls this source. DSH owns selection, IME and draft edits. */
export function registerMentions(ctx: Context, request = fetch) {
  const lifetime = new AbortController()
  const cache = new Map<string, { expires: number; result: Promise<Directory | undefined> }>()
  let workspaceId: string | undefined

  function eligible(sid: string) {
    if (lifetime.signal.aborted || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sid)) return false
    const snapshot: Snapshot | undefined = ctx.get('workspaces')?.list?.getSnapshot()
    if (snapshot?.archivedSessionIds.includes(sid)) return false
    const workspace = workspaceId && snapshot?.items.find(row => row.workspaceId === workspaceId)
    return !workspace || workspace.sessionIds.includes(sid)
  }

  async function read(sid: string): Promise<Directory | undefined> {
    const response = await request(apiPath + '/rooms/mentions/' + sid, {
      credentials: 'same-origin', cache: 'no-store',
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
    })
    if (!response.ok || response.redirected) return
    const data: Directory = await response.json()
    if (typeof data?.workspaceId === 'string') workspaceId = data.workspaceId
    if (['public', 'qq', 'custom'].includes(data?.kind ?? '') && Array.isArray(data.members)) return data
  }

  // Consecutive keystrokes cancel individual queries but share a single read.
  // No draft text or query goes to the endpoint. The room rechecks names on send.
  function roster(sid: string) {
    const current = cache.get(sid)
    if (current && current.expires > Date.now()) return current.result
    if (cache.size >= 16) cache.delete(cache.keys().next().value!)
    const result = read(sid).catch(() => undefined)
    cache.set(sid, { expires: Date.now() + 5000, result })
    return result
  }

  const unregister = ctx.get('inputTriggers')!.registerSource({
    trigger: '@', name: 'companions-room', order: -20, showGroupTitle: false,
    async candidates({ sessionId }: Session, { query, signal, quoted, drilled }: Query) {
      if (signal.aborted || quoted || drilled || !eligible(sessionId) ||
          !/^[\p{Script=Han}a-zA-Z0-9_-]{0,16}$/u.test(query)) return []
      const room = await roster(sessionId)
      if (!room || signal.aborted || !eligible(sessionId)) return []
      const members = room.members.filter(m => isPartnerId(m?.id) && typeof m.name === 'string' && validMentionName(m.name))
      if (!members.length) return []
      const match = query.toLowerCase()
      const matches = members.filter(m => m.name.toLowerCase().includes(match))
      const section = '群内同伴' + (room.kind === 'qq' ? ' · 仅在 DSH 回复' : '') +
        (matches.length > 24 ? ' · 输入名字筛选' : '')
      if (match) {
        const score = (name: string) => name === match ? 2 : name.startsWith(match) ? 1 : 0
        matches.sort((a,b) => score(b.name.toLowerCase()) - score(a.name.toLowerCase()))
      }
      const items = matches.slice(0, 24)
        .map(({ name }) => ({ name, section, icon: badge(name), value: sessionId }))
      if (members.length > 1 && ('全体'.includes(match) || 'all'.startsWith(match))) {
        const count = Math.min(members.length, room.kind === 'custom' ? 3 : 8)
        return [...items, {
          name: '全体', section, icon: 'session' as const, value: sessionId,
          description: (members.length > count ? '前 ' : '') + count + ' 位 · 各调用一次模型',
        }]
      }
      return items
    },
    onPick({ action, session, candidate }: Pick): PickOutcome {
      if (action !== 'pick' || candidate.value !== session.sessionId || !eligible(session.sessionId)) return
      if (candidate.name === '全体' || validMentionName(candidate.name)) return { text: '@' + candidate.name + ' ' }
    },
  })
  return () => {
    lifetime.abort()
    cache.clear()
    unregister()
  }
}
