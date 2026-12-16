import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

// Only expose a bounded delay, never a provider message, prompt or URL.
export class TemporaryModelFailure extends Error {
  constructor(readonly delayMs=750) {super('渠道文字回复未完成。')}
}
export function temporaryFailure(error:unknown) {
  if (error instanceof TemporaryModelFailure) return error
  if (!error || typeof error!=='object') return
  const {code,status,message,providerRetryAfterMs:wait}=error as Record<string,unknown>
  if (typeof code==='string' && /QUOTA|BILLING|CREDIT|PERMISSION|AUTH/.test(code)) return
  if (typeof status==='number' && status>=400 && status<500 && status!==408 && status!==429) return
  // Some Responses-compatible proxies begin an HTTP 200 stream before
  // emitting a terminal overload event. Never pass their prose to the UI.
  const overloaded=code==='PI_AI_ERROR' && typeof message==='string' &&
    /\b(?:overloaded|server_overloaded|upstream_sse_stream_failed)\b/i.test(message)
  if (overloaded || (typeof code==='string' && ['SERVER','TIMEOUT','TRANSPORT','EMPTY_RESPONSE','RATE_LIMIT',
      'ECONNRESET','ETIMEDOUT','EAI_AGAIN'].includes(code)) ||
      (typeof status==='number' && [408,429,500,502,503,504].includes(status))) {
    if (typeof wait==='number' && (!Number.isFinite(wait) || wait>10000)) return
    return new TemporaryModelFailure(Math.max(750,typeof wait==='number'?wait:0))
  }
}

// Let the original DSH loop apply the selected provider's retry policy.
export class ConversationFailure extends Error {
  constructor(readonly finish:Extract<StreamChunk,{type:'finish'}>) {super('对话模型请求失败。')}
}

// Only a complete text answer can leave the model adapter. A provider may
// replace provisional deltas with a different final block. Treat it as
// authoritative, even when the provisional text looked safe to share.
export async function modelText(llm:Context['llm'],request:Parameters<Context['llm']['stream']>[0],
    signal:AbortSignal,limit:number,onUsage?:(usage:TokenUsage)=>void,
    responses?:ReadonlyMap<string,(data:Record<string,unknown>)=>string>) {
  signal.throwIfAborted()
  async function read() {
    const blocks=new Map<number,string>()
    let done=false, index:number|undefined, name:string|undefined, raw:string|undefined
    for await (const part of llm.stream({...request,signal})) {
      signal.throwIfAborted()
      if (done) throw Error()
      // An optional, request-local response format. Never dispatch a tool,
      // persist its arguments, or surface provisional fields in the session.
      if (part.type==='tool-call-delta' || (part.type==='block-start' && part.blockType==='tool-call') ||
          (part.type==='block-end' && part.block.type==='tool-call')) {
        if (!responses || raw!==undefined || (index!==undefined && part.index!==index)) throw Error()
        index=part.index
        const next=part.type==='tool-call-delta'?part.name:
          part.type==='block-end' && part.block.type==='tool-call'?part.block.name:undefined
        if (next) {
          if (!responses.has(next) || (name && next!==name)) throw Error()
          name=next
        }
        if (part.type==='block-end' && part.block.type==='tool-call') {
          if (!name || part.block.name!==name || part.block.arguments.length>8192) throw Error()
          raw=part.block.arguments
        }
        continue
      }
      if(part.type==='usage') onUsage?.(part.usage)
      else if(part.type==='finish') {
        if (responses && (part.reason.kind==='error' || part.reason.kind==='aborted'))
          throw new ConversationFailure({type:'finish',reason:part.reason})
        if(part.reason.kind==='error') throw temporaryFailure(part.reason.failure)??Error()
        if(part.reason.kind!=='stop' && !(part.reason.kind==='tool-calls' && raw!==undefined)) throw Error()
        done=true
      } else if(part.type==='text-delta') {
        const previous=blocks.get(part.index)??''
        blocks.set(part.index,previous+part.text.slice(0,limit+1-previous.length))
      } else if(part.type==='block-end' && part.block.type==='text') {
        blocks.set(part.index,part.block.text.slice(0,limit+1))
      }
      if(blocks.size>16) throw Error()
    }
    const text=[...blocks.values()].join('').trim()
    if (!done) throw new TemporaryModelFailure()
    if (index!==undefined) {
      const handler=name && responses?.get(name)
      if (!handler || raw===undefined || text) throw Error()
      let data
      try {data=JSON.parse(raw)} catch {throw Error()}
      if (!data || typeof data!=='object' || Array.isArray(data)) throw Error()
      return handler(data)
    }
    if (!text) throw new TemporaryModelFailure()
    return text
  }
  // An adapter which ignores cancellation must not stall the next request.
  let cancel:()=>void
  const aborted=new Promise<never>((_,reject)=>{
    cancel=()=>reject(signal.reason)
    signal.addEventListener('abort',cancel,{once:true})
  })
  try { return await Promise.race([read(),aborted]) }
  finally { signal.removeEventListener('abort',cancel!) }
}
