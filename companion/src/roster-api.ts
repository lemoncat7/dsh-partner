import type { AttentionRuntime } from './attention-runtime.js'
import type { AnimaRuntime } from './anima-runtime.js'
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
import { Channels } from './channels.js'
import { TtsService } from './tts/index.js'
import { Bilibili } from './bilibili/index.js'
import { cleanupStack } from './cleanup.js'
import { registerActivity } from './activity-runtime.js'
import { DailyJournal } from './journal.js'
import { nativeDirect } from './native-direct.js'
import { styleValue } from './memory.js'
import { createTrial } from './trial.js'
import { legacyImport } from './legacy-import.js'
import { recentConversation } from './recent-conversation.js'
import type { localPortraits } from './portrait-library.js'
import { GroupSessions } from './group-sessions.js'
import { apiPath, maxImageBytes, publicRoomId } from './shared-state.js'

export function registerRoster(
  ctx: Context, web: WebServer, store: Roster, workspace: Workspace,
  portraits: Awaited<ReturnType<typeof localPortraits>>, engine?: AnimaRuntime, attention?: AttentionRuntime
) {
  const connection = ctx.get('connection') as Connection
  const lifetime = new AbortController()
  const groups = new GroupSessions(ctx,workspace,store.rooms,lifetime.signal)
  const journal = new DailyJournal(ctx,store,engine)
  const tts:TtsService=new TtsService(ctx,store.tts,workspace.path,lifetime.signal,id=>channels.isRemoving(id))
  const channels:Channels = new Channels(ctx,store,{
    workspace:workspace.path, journal:engine?journal:undefined, model:attention, recovery:groups,tts,
    directFeed:event=>groups.recordPrivate(event), native:nativeDirect(ctx,workspace,store,conversation),
    nativeGroup:input=>groups.nativeGroup(input),
  })
  const activePartner=(id:string)=>{
    if(channels.isRemoving(id)) throw httpError(409,'角色正在移除。')
    store.channelProfile(id)
  }
  const bilibili=new Bilibili(ctx,store.bilibili,workspace.path,activePartner)
  store.rooms.groups.recent=(owner,group)=>channels.recentGroup(owner,group)
  if(engine) {
    store.publicGuidance=()=>engine.publicGuidance()
    store.publicState=id=>engine.publicState(id)
  }
  const trial=createTrial(ctx,engine && (instructions=>engine.trialGuidance(instructions)),id=>{
    activePartner(partnerId(id))
    return store.brainProfile(id)?.notes.filter(n=>n.style).map(styleValue) ?? []
  })
  const recent = recentConversation(ctx)
  const pending = new Map<string, Promise<{ session: SessionId }>>()
  const streams = new Set<ServerResponse>()
  let closed = false

  async function details(id:string,brief=false) {
    const snapshot=()=>store.mind(id,session=>!ctx.workspaceRegistry.archivedSessionIds.includes(session as SessionId) &&
      !!ctx.workspaceRegistry.get(workspace.id)?.sessionIds.includes(session as SessionId))
    if (brief) return snapshot()
    store.channelProfile(id)
    const page=await journal.view(id)
    if (closed || channels.isRemoving(id)) throw httpError(409,'角色已发生变化，请重新打开。')
    return {...snapshot(),journal:page}
  }

  async function groupConversation(id:string, version:unknown) {
    const room=store.rooms.opening(id,version)
    const sid=room.session as SessionId
    const current=ctx.workspaceRegistry.get(workspace.id)
    if (!current) throw httpError(409,'同伴工作区已移除。')
    const attached=current.sessionIds.includes(sid)
    if (ctx.workspaceRegistry.archivedSessionIds.includes(sid) || (room.ready&&!attached))
      throw httpError(409,'原群会话已归档或移出工作区，在群设置中可以开始新会话。')
    if (!room.ready) {
      if (!attached) {
        const created=await ctx.sessionController.create({sessionId:sid,workspaceId:workspace.id})
        if(created.sessionId!==sid)throw httpError(409,'未能创建独立群会话，请重试。')
      }
      await ctx.sessionController.rename({sessionId:sid,title:'群聊 · '+room.name})
      lifetime.signal.throwIfAborted()
      store.rooms.finish(id,room.version,sid)
    }
    return {session:sid}
  }

  // An owner click and an authorized channel message can arrive together.
  // Both must wait for the same fully attached and named session.
  async function conversation(id: string, source: string): Promise<{ session: SessionId }> {
    if (closed || channels.isRemoving(id)) throw httpError(409, '这位伙伴正在更新，请稍后重试。')
    let job = pending.get(id)
    if (!job) {
      job = openConversation(id, source).finally(() => pending.delete(id))
      pending.set(id, job)
    }
    return job
  }
  async function openConversation(id: string, source: string) {
    const registry = ctx.workspaceRegistry
    if (!registry.get(workspace.id)) throw httpError(409, '同伴工作区已移除，请恢复后再打开。')
    const { session, ready, name } = store.reserveChat(id, source, registry.archivedSessionIds)
    const sessionId = session as SessionId
    const attached = () => registry.get(workspace.id)?.sessionIds.includes(sessionId)
    const verify = () => {
      lifetime.signal.throwIfAborted()
      if (registry.archivedSessionIds.includes(sessionId) || !attached())
        throw httpError(409, '会话已归档或移出同伴工作区，请重新打开。')
    }
    if (!ready) {
      await mkdir(join(workspace.path, id), { recursive: true, mode: 0o700 })
      lifetime.signal.throwIfAborted()
      if (!attached()) {
        const created = await ctx.sessionController.create({ sessionId, workspaceId: workspace.id })
        if (created.sessionId !== sessionId) throw httpError(409, '未能创建专属会话，请重试。')
      }
      verify()
      await ctx.sessionController.rename({ sessionId, title: name })
    }
    verify()
    if (!ready) store.finishChat(id, sessionId, source)
    return { session: sessionId }
  }

  const unregister = web.register({
    kind: 'prefix',
    path: apiPath,
    handler: async (req, res, authenticated) => {
      try {
        // DSH 0.3 calls required web routes with its authenticated Peer.
        // Only older carriers need the explicit Node request admission.
        const admission = authenticated ? {peer:authenticated} : connection.admit(req)
        if ('rejection' in admission) throw httpError(admission.rejection, '请登录当前 DSH 后访问同伴。')
        const { peer } = admission
        if (peer?.principal?.kind !== 'owner' || !peer.signal || peer.signal.aborted)
          throw httpError(403, '需要当前 DSH 所有者权限。')
        const url = new URL(req.url ?? '/', 'http://companions.local')
        const action = url.pathname.slice(apiPath.length + 1)
        if (req.method === 'GET') {
          if (action.startsWith('rooms/mentions/')) return sendJson(res,200,groups.mentions(action.slice('rooms/mentions/'.length)))
          if (action === 'state') return sendJson(res, 200, { ...store.snapshot(), portraitRevision: portraits?.revision })
          if (action.startsWith('mind/')) return sendJson(res, 200, await details(partnerId(action.slice(5)),url.searchParams.get('brief')==='1'))
          if (action.startsWith('recent/') || action.startsWith('history/')) {
            const timeline = action.startsWith('history/')
            const id = partnerId(action.slice(timeline ? 8 : 7))
            const cursor = url.searchParams.get('before')
            if (cursor !== null && (!/^[1-9]\d{0,15}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
              throw httpError(400,'时间线位置无效。')
            if (closed || channels.isRemoving(id)) throw httpError(409,'角色正在更新。')
            // Never bind memories to the current DSH session. Its event
            // numbers restart on archive and its log has different grants.
            store.channelProfile(id)
            const page=await journal.history(id,timeline?32:4,cursor===null?undefined:Number(cursor))
            if (closed || peer.signal.aborted || channels.isRemoving(id))
              throw httpError(409,'角色已发生变化，请重新打开。')
            store.channelProfile(id)
            return sendJson(res,200,page)
          }
          if (action.startsWith('session/')) {
            const id=partnerId(action.slice(8))
            const sessionId = store.linkedSession(id) as SessionId | undefined
            if (!sessionId) return sendJson(res, 200, { turns: [] })
            const available = () => !ctx.workspaceRegistry.archivedSessionIds.includes(sessionId) &&
              ctx.workspaceRegistry.get(workspace.id)?.sessionIds.includes(sessionId)
            if (!available())
              throw httpError(409, '关联的会话已归档或移出同伴工作区。')
            const page = { turns: await recent(sessionId,peer.signal) }
            if (closed || peer.signal.aborted || !available() || store.linkedSession(id)!==sessionId)
              throw httpError(409,'关联的会话已变更，请重新打开。')
            return sendJson(res, 200, page)
          }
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
          if (action.startsWith('owner-photo/') || action.startsWith('images/') || action.startsWith('portraits/')) {
            const uploaded = action.startsWith('owner-photo/') ? store.ownerPhoto(action.slice('owner-photo/'.length)) :
              action.startsWith('images/') ? store.image(action.slice(7)) : undefined
            const bytes = uploaded?.bytes ?? await portraits?.read(action.slice(10), peer.signal)
            if (!bytes || peer.signal.aborted) throw httpError(404, '当前服务器没有这张卡面。')
            res.writeHead(200, {
              'Content-Type': uploaded?.mime ?? 'image/webp',
              'Content-Length': bytes.byteLength,
              'Cache-Control': uploaded ? 'private, no-store' : 'private, max-age=31536000, immutable',
              'X-Content-Type-Options': 'nosniff',
              'Cross-Origin-Resource-Policy': 'same-origin',
            })
            res.end(bytes)
            return
          }
        }
        if (req.method !== 'POST') throw httpError(404, '未知的同伴接口。')
        if (req.headers['x-dsh-companions-request'] !== '1') throw httpError(403, '请求来源无效。')
        const source = String(req.headers['x-companions-client'] ?? '').slice(0, 64)
        // A single atomic save may replace both the card and the owner's photo.
        const imageBudget = Math.ceil(maxImageBytes / 3) * 4 * (action==='save'?2:1)
        const body = await readObject(req, action==='tts'?131_072:
          ['channels','bilibili','continuity','legacy','rooms','room-chat','journal'].includes(action)?32_768:imageBudget + 512_000)
        if (peer.signal.aborted) throw httpError(401, 'DSH 登录已失效。')
        if (closed) throw httpError(503, '同伴正在更新，请稍后重试。')
        if (action==='journal' || action==='mind') {
          const id=partnerId(body.id)
          if (channels.isRemoving(id)) throw httpError(409,'角色正在移除。')
          store.channelProfile(id)
          if (action==='journal') await journal.manage(id,body,source)
          else {
            const old=(body.op==='remove' || body.op==='edit') ?
              store.mind(id).notes.find(n=>n.id===body.noteId) : undefined
            store.change('mind',body,source)
            if (old && old.status==='active' && (body.op==='remove' || old.text!==body.text))
              await journal.invalidate(id,old.text,old.at)
            if (body.op==='policy' && body.policy==='automatic') void journal.catchUp(id)
          }
          return sendJson(res,200,await details(id,action==='mind' && body.brief===true))
        }
        if (action === 'continuity') return sendJson(res,200,store.privateWindows(body))
        if (action === 'channels') return sendJson(res,200,await channels.manage(body,peer.signal))
        if (action==='tts' || action==='bilibili') {
          activePartner(partnerId(body.id))
          const service=action==='tts'?tts:bilibili
          return sendJson(res,200,await service.manage(body,peer.signal))
        }
        if (action === 'trial') {
          const controller=new AbortController()
          const stop=()=>controller.abort()
          res.once('close',stop)
          try {
            const signal=AbortSignal.any([peer.signal,lifetime.signal,controller.signal])
            const result=await trial(body,signal)
            if(!signal.aborted) sendJson(res,200,result)
          } finally { res.off('close',stop) }
          return
        }
        if (action === 'legacy') return sendJson(res,200,await legacyImport(workspace.path,store,body,source,
          AbortSignal.any([peer.signal,lifetime.signal])))
        if (action === 'rooms') return sendJson(res,200,store.rooms.manage(body,id=>pending.has(id)))
        if (action === 'room-chat') {
          if(body.id===publicRoomId)return sendJson(res,200,await groups.open())
          const {id,version}=store.rooms.opening(body.id,body.version)
          let job=pending.get(id)
          if(!job) {
            job=groupConversation(id,version).finally(()=>pending.delete(id))
            pending.set(id,job)
          }
          return sendJson(res,200,await job)
        }
        if (action === 'engine') {
          if (!engine && body.op !== 'status') throw httpError(503, '当前宿主未配置原版引擎。')
          return sendJson(res,200,engine ? await engine.manage(body) : {available:false})
        }
        if (action === 'chat') return sendJson(res, 200, await conversation(partnerId(body.id), source))
        if (action === 'remove') {
          const id=partnerId(body.id)
          if (pending.has(id)) throw httpError(409, '这位伙伴的对话正在打开，请稍后重试。')
          const remove=async()=>{
            journal.cancel(id)
            if (engine) {
              store.mind(id)
              await engine.remove(id)
            }
            return store.change(action,body,source)
          }
          return sendJson(res,200,await channels.deleting(id,()=>bilibili.deleting(id,()=>tts.deleting(id,remove))))
        }
        sendJson(res, 200, store.change(action, body, source))
      } catch (error) {
        sendError(res, error)
      }
    },
  })
  const cleanup=cleanupStack(message=>ctx.logger?.warn(message))
  cleanup.add(()=>{ for (const res of streams) res.end() })
  cleanup.add(unregister)
  cleanup.add(()=>channels.close())
  cleanup.add(()=>bilibili.close())
  cleanup.add(()=>lifetime.abort())
  cleanup.add(()=>journal.close())
  try {
    channels.start()
    journal.start()
    cleanup.add(registerActivity(ctx,store,journal,channels,workspace.id,bilibili))
  } catch (error) {
    // The caller still owns the DB if registration hasn't returned yet.
    closed=true
    cleanup.close()
    throw error
  }
  const close = () => {
    if (closed) return
    closed=true
    cleanup.close()
    const jobs=[...pending.values(),...groups.pending()]
    if (jobs.length) void Promise.allSettled(jobs).then(() => store.close())
    else store.close()
  }
  return Object.assign(close,{channels,bilibili})
}
