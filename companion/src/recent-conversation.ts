import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { PrivateExchange } from './channel-types.js'
import { taskState } from './task-state.js'
import { httpError } from './http.js'
import { canStoreExchange as shareable } from './memory.js'
import { channelLabel, hostReminder } from './turn-observer.js'
import type { RecentTurn } from './shared-state.js'

const tailSize = 160
const turnLimit = 4
const excerptLimit = 600

// todo/write is contributed to the Session event vocabulary by DSH's optional todo tool.
interface TodoWrite {
  type: 'todo/write'
  time: number
  seq: number
  data: { todos: Array<{ content: string; status: 'in_progress' | 'completed' | 'pending' }> }
}
type HistoryEvent = SessionEvent | TodoWrite

function visibleText(parts: readonly { type: string; text?: string }[], limit: number): string {
  let text = ''
  for (const part of parts) {
    if (part.type !== 'text') continue
    const value = part.text?.trim()
    if (!value) continue
    text += (text ? '\n' : '') + value.slice(0, limit + 1)
    if (text.length > limit) break
  }
  return text
}

function excerpt(text: string): string {
  return text.length > excerptLimit ? text.slice(0, excerptLimit).trimEnd() + '…' : text
}

// A private QQ delivery is one passive notice outside a model turn. Only
// store the body once. The length distinguishes real speaker boundaries from
// identical labels pasted into a multiline message. No QQ IDs enter the log.
const directLabel = 'QQ 私聊 · 已送达'
type PrivateBody = Pick<PrivateExchange,'name'|'prompt'|'reply'|'at'|'repliedAt'>
function validDate(t: number) {
  return Number.isSafeInteger(t) && t > 0 && t < Date.UTC(9999,11,31)
}
// The same notice must be readable after moving DSH to another time zone.
function directPrefix({at,repliedAt}: Pick<PrivateBody,'at'|'repliedAt'>) {
  if (at === undefined && repliedAt === undefined) return directLabel + '\n我：'
  const date = (t: number) => new Date(t + 8 * 3600000).toISOString().slice(0,19).replace('T',' ')
  if (at !== undefined && !validDate(at) || repliedAt !== undefined && !validDate(repliedAt)) return
  const begin = date(at ?? repliedAt!)
  let period = begin
  if (at !== undefined && repliedAt !== undefined) {
    if (at > repliedAt) return
    const end = date(repliedAt)
    if (end !== begin) period += ' → ' + (end.slice(0,10) === begin.slice(0,10) ? end.slice(11) : end)
  }
  return directLabel + ' · ' + period + ' (UTC+8)\n我：'
}

function safePair(name: string, prompt: string, reply: string) {
  return [name,prompt,reply].every(t => typeof t === 'string' && t.trim() && shareable(t)) &&
    !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name)
}

// Native notice rows start collapsed. Keep both speakers recognizable
// without needing to expand every row. DSH limits this field to 120 chars.
function privateSummary(name: string, prompt: string, reply: string) {
  const clip = (text: string, limit: number) => {
    const line = text.trim().replace(/\s+/gu,' ')
    return line.length <= limit ? line : line.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/u,'')+'…'
  }
  return directLabel+' · 我：'+clip(prompt,42)+'　'+clip(name,14)+'：'+clip(reply,46)
}

export function privateNotice({name,prompt,reply,at,repliedAt}: PrivateBody) {
  if (!safePair(name,prompt,reply)) return
  const times = { ...(at !== undefined && {at}), ...(repliedAt !== undefined && {repliedAt}) }
  const prefix = directPrefix(times)
  if (!prefix) return
  return {
    content: [{ type: 'text' as const, text: prefix + prompt + '\n' + name + '：' + reply }],
    source: { kind: 'plugin:@lemoncat7/dsh-companions' as const, form: 'notice' as const,
      summary: privateSummary(name,prompt,reply), qqPrivate: { name, promptLength: prompt.length, ...times } },
  }
}

function privateTurn(event: SessionEvent<'user/message'>): RecentTurn | undefined {
  const { source, content, id, role } = event.data
  if (!id || role !== 'user' || event.surfaceOp !== 'append' || content.length !== 1 ||
      !source || source.kind !== 'plugin:@lemoncat7/dsh-companions' || 'principal' in source ||
      source.form !== 'notice' || !source.qqPrivate) return
  const { name, promptLength, at, repliedAt } = source.qqPrivate
  const part = content[0]
  if (part?.type !== 'text' || typeof part.text !== 'string' || typeof name !== 'string' ||
      !Number.isSafeInteger(promptLength) || promptLength < 1 || promptLength > exchangeLimit) return
  const prefix = directPrefix(source.qqPrivate)
  if (!prefix || !part.text.startsWith(prefix)) return
  const boundary = prefix.length + promptLength
  const separator = '\n' + name + '：'
  if (!part.text.startsWith(separator,boundary)) return
  const prompt = part.text.slice(prefix.length, boundary)
  const reply = part.text.slice(boundary + separator.length)
  if (!safePair(name,prompt,reply) || source.summary !== privateSummary(name,prompt,reply)) return
  return { seq: event.seq, at: at ?? repliedAt ?? event.time, repliedAt: repliedAt ?? event.time,
    channel: 'qq', prompt: excerpt(prompt), reply: excerpt(reply) }
}

function ownerPrompt(event: SessionEvent<'user/message'>): Pick<RecentTurn, 'prompt' | 'channel'> | undefined {
  const source = event.data.source
  if (!source || source.kind !== 'user' || event.surfaceOp !== 'append' ||
      ('principal' in source && source.principal?.kind !== 'owner')) return
  const prompt = visibleText(event.data.content, exchangeLimit)
  if (!shareable(prompt)) return
  const channel = channelLabel(source)
  return channel ? { prompt, channel } : { prompt }
}

// Undefined invalidates the exchange. A tool step is safe to skip but can
// never supply the visible reply, including when followed by an interruption.
function assistantReply(event: SessionEvent<'assistant/message'>, expected: number | undefined): string | undefined {
  const { turn, interrupted, message } = event.data
  if (event.surfaceOp !== 'append' || turn !== expected || interrupted ||
      (message.source && message.source.kind !== 'model')) return
  if (message.content.some(part => part.type === 'tool-call')) return ''
  const reply = visibleText(message.content, exchangeLimit)
  return shareable(reply) ? reply : undefined
}

function recentTurns(events: readonly HistoryEvent[], floor: number): RecentTurn[] {
  const turns: RecentTurn[] = []
  // A window starting midway through a turn may hide a guest input. Older
  // unnumbered logs only establish a boundary at the floor or after turn/end.
  const legacy = !events.some(e => e.type === 'turn/start')
  let accepted = legacy && events[0]?.seq === floor
  let number: number | undefined
  let current: RecentTurn | undefined
  // Only a completed, single-owner request in this same bounded window can
  // be updated. Keep the real prompt and channel, never the synthetic notice.
  const originals=new Map<string,RecentTurn>()
  let origin:string|undefined
  let delivery=false
  function finish(closed=false) {
    if (!accepted || !current || !shareable(current.prompt)) return
    if (delivery) {
      const prior=origin && originals.get(origin)
      if (!closed || !prior || !current.reply || !current.repliedAt) return
      turns.splice(turns.indexOf(prior),1)
      originals.delete(origin!)
    } else if (closed && origin && current.reply) originals.set(origin,current)
    current.prompt = excerpt(current.prompt)
    turns.push(current)
  }
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = undefined
      origin=undefined
      delivery=false
      number = event.data.turn
      accepted = Number.isSafeInteger(number)
    } else if (event.type === 'turn/end') {
      if (event.data.turn === number && (event.data.reason?.kind === 'completed' || (legacy && !event.data.reason))) finish(true)
      current = undefined
      number = undefined
      accepted = legacy && event.data.turn === undefined
    } else if (event.type === 'user/message' && number === undefined && !current && event.data.source?.kind === 'plugin:@lemoncat7/dsh-companions') {
      const direct = privateTurn(event)
      if (direct) turns.push(direct)
      else accepted = false
    } else if (!accepted) continue
    else if (event.type === 'user/message') {
      if (hostReminder(event)) continue
      const {source,content,id}=event.data
      if (!legacy && !current && source?.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice' &&
          source.taskOrigin && !source.qqPrivate && !('principal' in source) && !('rpcId' in source) &&
          event.surfaceOp==='append' && content.length===1 && content[0]?.type==='text' &&
          taskState(source.summary,content[0].text,true)) {
        origin=source.taskOrigin
        const prior=originals.get(origin)
        if (!prior) accepted=false
        else {
          current={...prior}
          delete current.reply
          delete current.repliedAt
          delivery=true
        }
        continue
      }
      const input = ownerPrompt(event)
      if (!input || delivery) accepted = false
      else if (!current) {
        origin=id
        current = { seq: event.seq, at: event.time, ...input }
      } else {
        origin=undefined
        current.prompt += '\n' + input.prompt
        delete current.channel
        accepted = current.prompt.length <= exchangeLimit
        delete current.reply
        delete current.repliedAt
      }
    } else if (current && event.type === 'todo/write') {
      const list = event.data.todos
      if (!list.length || list.some(todo => !shareable(todo.content))) {
        delete current.progress
      } else {
        const done = list.filter(item => item.status === 'completed')
        const progress: NonNullable<RecentTurn['progress']> = { at: event.time, total: list.length, completed: done.length }
        const active = list.find(item => item.status === 'in_progress')
        const next = list.find(item => item.status === 'pending')
        if (active) progress.active = active.content.slice(0, 160)
        if (done.length) progress.finished = done[done.length - 1]!.content.slice(0, 160)
        if (next) progress.next = next.content.slice(0, 160)
        current.progress = progress
      }
    } else if (event.type === 'assistant/message') {
      if (legacy && (event.surfaceOp !== 'append' || event.data.interrupted)) continue
      const reply = assistantReply(event, number)
      if (!current || reply === undefined || (delivery && (!reply || current.reply))) accepted = false
      else if (reply) {
        current.reply = excerpt(reply)
        current.repliedAt = event.time
      }
    }
  }
  finish() // The newest turn can still be in progress.
  return turns.slice(-turnLimit).reverse()
}

export function recentConversation(ctx: Context) {
  const cache = new Map<SessionId, { revision: string; turns: RecentTurn[] }>()
  return async (sessionId: SessionId, signal: AbortSignal): Promise<RecentTurn[]> => {
    const log = await verifiedLog(ctx, sessionId, signal)
    if (!log) return []
    const { storage, info } = log
    const cached = cache.get(sessionId)
    if (cached && cached.revision === info.revision) return cached.turns

    let turns: RecentTurn[] | undefined
    let inherited = 0
    if (info.eventCount !== undefined || info.header.isSeeded) {
      const handle = await storage.open(sessionId, 'read', { signal })
      try {
        if (!validHandle(handle, sessionId, info.header.isSeeded)) return []
        inherited = handle.inheritedEventCount
        if (info.eventCount !== undefined) {
          if (inherited >= info.eventCount) return []
          const start = Math.max(inherited, info.eventCount - tailSize)
          const { events } = await handle.read(start, info.eventCount - start, { signal })
          if (!contiguous(events, start, info.eventCount)) return []
          turns = recentTurns(events, inherited)
        }
      } finally {
        await handle.close()
      }
    }
    if (!turns) {
      // Backends without a counted log expose the host's passive, message-aligned page.
      const page = await ctx.sessionController.events(
        { address: { kind: 'session', sessionId }, maxMessages: turnLimit * 2 },
        signal
      )
      const events = page.records.slice(-tailSize).map(record => record.event as unknown as HistoryEvent)
        .filter(event => event.seq >= inherited)
      if (events.length && !contiguous(events, events[0]!.seq)) return []
      turns = recentTurns(events, inherited)
    }
    signal.throwIfAborted()
    if (info.revision) {
      cache.delete(sessionId)
      if (cache.size >= 24) cache.delete(cache.keys().next().value!)
      cache.set(sessionId, { revision: info.revision, turns })
    }
    return turns
  }
}

type HistoryPage = { turns: RecentTurn[]; before?: number }
const pageSize = 32
const blockSize = 128
const readLimit = 1024
const exchangeLimit = 16_000 // canStoreExchange refuses longer inputs

async function verifiedLog(ctx: Context, sessionId: SessionId, signal: AbortSignal) {
  signal.throwIfAborted()
  const storage = ctx.get('sessionPersistence') as Context['sessionPersistence'] | undefined
  const info = await storage?.stat(sessionId, { signal })
  signal.throwIfAborted()
  if (!storage || !info?.header || info.header.origin === 'subagent' || info.formatStatus === 'migration-required' ||
      (info.header.id !== undefined && info.header.id !== sessionId) ||
      (info.eventCount !== undefined && (!Number.isSafeInteger(info.eventCount) || info.eventCount <= 0))) return
  return { storage, info }
}

function validHandle(handle: SessionHandle, sessionId: SessionId, seeded?: boolean): boolean {
  return handle.header?.origin !== 'subagent' && (handle.id === undefined || handle.id === sessionId) &&
    (handle.header?.id === undefined || handle.header.id === sessionId) &&
    Number.isSafeInteger(handle.inheritedEventCount) && handle.inheritedEventCount >= 0 &&
    (!(seeded || handle.header?.isSeeded) || handle.inheritedEventCount > 0)
}

function contiguous(events: readonly HistoryEvent[], start: number, end = start + events.length): boolean {
  return Number.isSafeInteger(start) && events.length === end - start && events.every((e, i) => e.seq === start + i)
}

// A backwards scan sees the final answer first. Retain only text for one
// candidate, never its tools, streams, reasoning or the log blocks themselves.
type Candidate = Pick<RecentTurn, 'seq' | 'prompt' | 'at' | 'channel'> & {
  turn: number
  reply: string
  repliedAt: number
}

function acceptEvent(pair: Candidate, event: SessionEvent): boolean {
  if (event.type === 'user/message') {
    if (hostReminder(event)) return true
    const input = ownerPrompt(event)
    if (!pair.reply || !input) return false
    if (!pair.prompt && input.channel) pair.channel = input.channel
    else delete pair.channel
    pair.prompt = input.prompt + (pair.prompt ? '\n' + pair.prompt : '')
    pair.at = event.time
    return pair.prompt.length <= exchangeLimit
  }
  if (event.type === 'assistant/message') {
    const reply = assistantReply(event, pair.turn)
    if (reply === undefined) return false
    if (!reply) return Boolean(pair.reply)
    if (!pair.reply) {
      pair.reply = reply
      pair.repliedAt = event.time
    }
  }
  return true
}

async function historyPage(handle: SessionHandle, end: number, signal: AbortSignal): Promise<HistoryPage> {
  const floor = handle.inheritedEventCount
  if (!Number.isSafeInteger(floor) || floor < 0 || floor >= end) return { turns: [] }
  const stop = Math.max(floor, end - readLimit)
  const turns: RecentTurn[] = []
  let pair: Candidate | undefined
  let cursor = end
  while (cursor > stop) {
    signal.throwIfAborted()
    const start = Math.max(stop, cursor - blockSize)
    const { events } = await handle.read(start, cursor - start, { signal })
    signal.throwIfAborted()
    // Never join messages across a gap where another user's input could hide.
    if (!contiguous(events, start, cursor)) return { turns: [] }
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (event.type === 'user/message' && !pair) {
        const direct = privateTurn(event)
        if (direct) {
          turns.push(direct)
          if (turns.length === pageSize) return { turns, ...(event.seq > floor && { before: event.seq }) }
        }
      } else if (event.type === 'turn/end') {
        pair = event.data.reason?.kind === 'completed' && Number.isSafeInteger(event.data.turn)
          ? { turn: event.data.turn, seq: event.seq, prompt: '', at: 0, reply: '', repliedAt: 0 }
          : undefined
      } else if (pair && event.type === 'turn/start') {
        // Match the observer's evidence key (turn/end seq), while the next
        // page ends immediately BEFORE this turn's first event.
        if (event.data.turn === pair.turn && pair.reply && shareable(pair.prompt)) {
          turns.push({ seq: pair.seq, at: pair.at, prompt: excerpt(pair.prompt),
            reply: excerpt(pair.reply), repliedAt: pair.repliedAt, ...(pair.channel && { channel: pair.channel }) })
          if (turns.length === pageSize) return { turns, ...(event.seq > floor && { before: event.seq }) }
        }
        pair = undefined
      } else if (pair && !acceptEvent(pair, event)) pair = undefined
    }
    cursor = start
  }
  if (stop === floor) return { turns }
  // Re-read a split candidate from its end next time. If a single turn
  // exceeds the entire read budget, skip it safely and still make progress.
  const before = pair && pair.seq + 1 < end ? pair.seq + 1 : stop
  return { turns, before }
}

export function conversationHistory(ctx: Context) {
  return async (sessionId: SessionId, signal: AbortSignal, before?: number): Promise<HistoryPage> => {
    signal.throwIfAborted()
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) return { turns: [] }
    try {
      const log = await verifiedLog(ctx, sessionId, signal)
      if (!log) return { turns: [] }
      let count=log.info.eventCount
      if(count===undefined) {
        // JSONL reports a revision but no event count. Anchor this read to
        // the controller's inclusive cursor without loading the whole log.
        if(log.info.header.id!==sessionId || !ctx.sessionController?.events)return {turns:[]}
        const tail=await ctx.sessionController.events({address:{kind:'session',sessionId},maxMessages:1},signal)
        signal.throwIfAborted()
        if(!Number.isSafeInteger(tail.cursor) || tail.cursor<0 || tail.cursor>=Number.MAX_SAFE_INTEGER)return {turns:[]}
        count=tail.cursor+1
      }
      const end = Math.min(before ?? count, count)
      const handle = await log.storage.open(sessionId, 'read', { signal })
      let page: HistoryPage
      try {
        page = validHandle(handle, sessionId, log.info.header.isSeeded)
          ? await historyPage(handle, end, signal) : { turns: [] }
      } finally {
        await handle.close()
      }
      signal.throwIfAborted()
      return page
    } catch {
      signal.throwIfAborted()
      throw httpError(503, '暂时无法读取会话摘录，请稍后重试。')
    }
  }
}
