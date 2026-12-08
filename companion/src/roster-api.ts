import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { WebServer, Connection } from './http.js'
import { httpError, readObject, sendError, sendJson } from './http.js'
import { partnerId, Roster } from './roster.js'
import { apiPath, maxImageBytes } from './shared-state.js'

export function registerRoster(ctx: Context, web: WebServer, store: Roster, workspace: Workspace): () => void {
  const connection = ctx.get('connection') as Connection
  const pending = new Map<string, Promise<{ session: string; initialize: boolean }>>()
  const streams = new Set<ServerResponse>()
  let closed = false

  async function conversation(id: string, source: string) {
    const { session, ready, name } = store.reserveChat(id, source)
    let sessionId = session as SessionId
    if (ctx.workspaceRegistry.archivedSessionIds.includes(sessionId))
      throw httpError(409, '这段对话已归档，请在 DSH 中恢复后再打开。')
    const attached = workspace.sessionIds.includes(sessionId)
    if (ready && !attached) throw httpError(409, '关联的对话已移出相伴工作区，请在 DSH 会话列表中查看。')
    if (!ready) {
      await mkdir(join(workspace.path, id), { recursive: true, mode: 0o700 })
      if (!attached) {
        const created = await ctx.sessionController.create({ sessionId, workspaceId: workspace.id })
        sessionId = created.sessionId
      }
      await ctx.sessionController.rename({ sessionId, title: name })
      store.finishChat(id, sessionId, source)
    }
    return { session: sessionId, initialize: !ready }
  }

  const unregister = web.register({
    kind: 'prefix',
    path: apiPath,
    handler: async (req, res) => {
      try {
        const admission = connection.admit(req)
        if ('rejection' in admission) throw httpError(admission.rejection, '请登录当前 DSH 后访问相伴。')
        const { peer } = admission
        if (peer.principal.kind !== 'owner' || peer.signal.aborted)
          throw httpError(403, '需要当前 DSH 所有者权限。')
        const url = new URL(req.url ?? '/', 'http://companions.local')
        const action = url.pathname.slice(apiPath.length + 1)
        if (req.method === 'GET') {
          if (action === 'state') return sendJson(res, 200, store.snapshot())
          if (action === 'events') {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache, no-transform',
              'X-Accel-Buffering': 'no',
            })
            const notify = (revision: number, source: string) => {
              res.write('id: ' + revision + '\ndata: ' + JSON.stringify({ revision, source }) + '\n\n')
            }
            res.write(': connected\n\n')
            const revoked = () => res.end()
            peer.signal.addEventListener('abort', revoked, { once: true })
            streams.add(res)
            store.listeners.add(notify)
            res.once('close', () => {
              peer.signal.removeEventListener('abort', revoked)
              streams.delete(res)
              store.listeners.delete(notify)
            })
            const last = req.headers['last-event-id'] ?? url.searchParams.get('since')
            if (String(store.revision) !== String(last)) notify(store.revision, '')
            return
          }
          if (action.startsWith('images/')) {
            const image = store.image(action.slice(7))
            res.writeHead(200, {
              'Content-Type': image.mime,
              'Content-Length': image.bytes.byteLength,
              'Cache-Control': 'private, no-store',
              'X-Content-Type-Options': 'nosniff',
            })
            res.end(image.bytes)
            return
          }
        }
        if (req.method !== 'POST') throw httpError(404, '未知的相伴接口。')
        if (req.headers['x-dsh-companions-request'] !== '1') throw httpError(403, '请求来源无效。')
        const source = String(req.headers['x-companions-client'] ?? '').slice(0, 64)
        const body = await readObject(req, Math.ceil(maxImageBytes / 3) * 4 + 128_000)
        if (peer.signal.aborted) throw httpError(401, 'DSH 登录已失效。')
        if (closed) throw httpError(503, '相伴正在更新，请稍后重试。')
        if (action === 'chat') {
          const id = partnerId(body.id)
          let job = pending.get(id)
          if (!job) {
            job = conversation(id, source).finally(() => pending.delete(id))
            pending.set(id, job)
          }
          return sendJson(res, 200, await job)
        }
        if (action === 'remove' && pending.has(partnerId(body.id)))
          throw httpError(409, '这位伙伴的对话正在打开，请稍后重试。')
        sendJson(res, 200, store.change(action, body, source))
      } catch (error) {
        sendError(res, error)
      }
    },
  })
  return () => {
    closed = true
    unregister()
    for (const res of streams) res.end()
    if (pending.size) void Promise.allSettled(pending.values()).then(() => store.close())
    else store.close()
  }
}
