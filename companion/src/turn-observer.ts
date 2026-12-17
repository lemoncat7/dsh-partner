import { toolNames } from './tools/names.js'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { isPlatform, type Platform } from './channel-adapters/definition.js'

// A display label only. This marker never grants channel access or
// permission to record a message, and the identifier itself stays local.
export function channelLabel(source:SessionEvent<'user/message'>['data']['source']):Platform|undefined {
  if (source.kind==='user' && 'rpcId' in source) return requestPlatform(source.rpcId)
}
export function requestPlatform(requestId:unknown):Platform|undefined {
  if (typeof requestId!=='string') return
  const kind=/^companions-([a-z0-9-]+)-[a-f0-9]{64}$/.exec(requestId)?.[1]
  return isPlatform(kind)?kind:undefined
}

export interface ObservedTurn {
  channel?: Platform
  sessionId: string
  key: string
  receivedAt?:number
  at: number
  prompt: string
  reply: string
}

interface PendingTurn {
  channel?: Platform
  localOnly?: boolean
  receivedAt?:number
  number: number
  input: string
  prompt: string
  reply: string
}

function textOf(parts: SessionEvent<'user/message'>['data']['content']): string {
  return parts.filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
}

// Standard DSH presets append these even to the first ordinary text reply.
// Only skip known, principal-free metadata. Never ingest its body as evidence.
export function hostReminder(event: SessionEvent<'user/message'>) {
  return event.surfaceOp === 'append' && isHostReminder(event.data.source)
}
export function isHostReminder(source: {kind:string;form?:string}|undefined) {
  return !!source && typeof source === 'object' && !('principal' in source) && (
    (source.form === 'snapshot' && (source.kind === 'runtime-context' || source.kind === 'time-context' || source.kind === 'latest-reminder')) ||
    (source.form === 'catalog' && source.kind === 'skill-catalog')
  )
}

// DSH publishes committed appends, never constructor seeds. Attach midway through
// a turn and we deliberately wait for the next one rather than opening its log.
export function registerTurnObserver<T = undefined>(
  ctx: Context,
  isLinked: (sessionId: string) => boolean,
  onTurn: (turn: ObservedTurn, staged?: T) => void | Promise<void>,
  onInput?: (sessionId: string, prompt: string) => void,
  staged?: (sessionId: string, shareable:boolean) => T | undefined,
  abandoned?: (value: T) => void,
  admitted?: (sessionId: string, prompt: string) => void
): () => void {
  const sessions = new Map<string, { seq: number; turn?: PendingTurn }>()
  let stopped = false
  function setInput(id: string, pending: PendingTurn, text: string) {
    if (!onInput || text === pending.input) return
    pending.input = text
    try { onInput(id, text) } catch { ctx.logger.warn('同伴未能同步当前轮次。') }
  }
  function discard(id: string) {
    const state = sessions.get(id)
    if (!state?.turn) return
    const turn = state.turn
    delete state.turn
    setInput(id, turn, '')
  }
  function forget(id: string) {
    discard(id)
    sessions.delete(id)
  }
  // DSH omits principal for the host owner. A shared viewer's input also
  // has kind=user. One such claim (including a retry) invalidates the entire
  // turn, even if an owner steers again before the next prompt assembly.
  function ownerInput(id: string, source: SessionEvent<'user/message'>['data']['source']) {
    if ('principal' in source) {
      const principal = source.principal
      if (!principal || typeof principal !== 'object' || !('kind' in principal) || principal.kind !== 'owner') {
        discard(id)
        return false
      }
    }
    return source.kind === 'user'
  }
  // Claim precedes the first prompt assembly. Unconfirmed input may guide
  // retrieval for this turn, but can never be reported as a completed turn.
  const offClaim = ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const id = agent.session.id
    const pending = sessions.get(id)?.turn
    if (!pending || pending.number !== turn || !ownerInput(id, message.source) || !onInput) return
    if (!isLinked(id)) return forget(id)
    const text = textOf(message.content)
    if (text) setInput(id, pending, pending.input ? pending.input + '\n' + text : text)
  })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (stopped || (event.type !== 'turn/start' && event.type !== 'turn/end' &&
        event.type !== 'user/message' && event.type !== 'assistant/message')) return
    const id = session.id
    const state = sessions.get(id)
    if (event.seq < session.firstLiveSeq || event.seq <= (state?.seq ?? -1)) return
    if (event.type === 'turn/start') {
      if (state) forget(id)
      if (session.header?.origin === 'subagent' || !isLinked(id)) return
      sessions.set(id, { seq: event.seq, turn: { number: event.data.turn, input: '', prompt: '', reply: '' } })
      return
    }
    const pending = state?.turn
    if (!state || !pending) return
    state.seq = event.seq
    if (event.type === 'user/message') {
      if (hostReminder(event)) return
      if (event.data.source.kind!=='user' || event.surfaceOp!=='append' || event.data.content.some(p=>p.type!=='text'))
        pending.localOnly=true
      if (!ownerInput(id, event.data.source) || event.surfaceOp !== 'append') return
      if (!isLinked(id)) return forget(id)
      const text = textOf(event.data.content)
      const channel=channelLabel(event.data.source)
      if (!pending.prompt && channel) pending.channel=channel
      else delete pending.channel
      if (text && !pending.prompt) pending.receivedAt=event.time
      if (text) pending.prompt += (pending.prompt ? '\n' : '') + text
      // A step can claim several messages before appending them individually.
      // Keep the prepared context until the full matching batch is admitted.
      if (!pending.input.startsWith(pending.prompt + '\n')) setInput(id, pending, pending.prompt)
      if (pending.prompt && pending.input === pending.prompt) admitted?.(id, pending.prompt)
      pending.reply = ''
      return
    }
    if (pending.number !== event.data.turn) return
    if (event.type === 'assistant/message') {
      // Never copy a tool result or attachment into an external chat. The
      // reflection tool only annotates the owner's current text in memory.
      if (event.surfaceOp!=='append' || event.data.interrupted || event.data.message.source?.kind!=='model' ||
          event.data.message.content.some(p=>p.type!=='reasoning' && p.type!=='text' &&
            !(p.type==='tool-call' && p.name===toolNames.reflect))) pending.localOnly=true
      if (event.surfaceOp !== 'append') return
      const parts = event.data.message.content
      pending.reply = event.data.interrupted || parts.some(part => part.type === 'tool-call') ? '' : textOf(parts)
      return
    }
    delete state.turn
    const done = event.data.reason.kind === 'completed' && pending.prompt && pending.reply
    const extra = done ? staged?.(id,!pending.localOnly) : undefined
    setInput(id, pending, '')
    if (!done) return
    const turn = {
      sessionId: id, key: `${id}:${event.seq}`, at: event.time,
      ...(pending.receivedAt && {receivedAt:pending.receivedAt}),
      ...(pending.channel && {channel:pending.channel}),
      prompt: pending.prompt, reply: pending.reply,
    }
    // Keep downstream work and failures outside the synchronous append callback.
    void Promise.resolve().then(() => {
      if (!stopped && isLinked(id)) return onTurn(turn, extra)
      if (extra !== undefined) abandoned?.(extra)
    }).catch(() => ctx.logger.warn('同伴未能处理本轮对话。'))
  })
  const offDisposed = ctx.on('session/disposed', session => forget(session.id))
  return () => {
    stopped = true
    offEvent()
    offClaim()
    offDisposed()
    for (const id of sessions.keys()) forget(id)
  }
}
