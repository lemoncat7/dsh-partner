import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { PARTNER_MEDIA_MAX_BYTES, safeMediaName } from '../../../src/channel-message.js'
import { DIRECT_MEDIA_MAX_COUNT } from '../../../src/channels/direct/media.js'
import type { InboundBatch, InboundBlock, Incoming, ReplyInput } from '../channel-types.js'

type Part=Parameters<Context['sessionController']['prompt']>[0]['content'][number]
type Upload=Extract<Part,{type:'file'}>
type Stream={sessionId:SessionId;name:string;data:AsyncIterable<Uint8Array>;signal:AbortSignal}
// The plugin also compiles against the earlier SDK without the upload service
// declaration. Only host-issued, session-scoped receipts enter a native prompt.
interface UploadService {
  uploadStream(request:Stream):Promise<{receiptId:Upload['receiptId'];file:FileAttachmentRef}>
  uploadImageStream(request:Stream & {mediaType:string}):Promise<{receiptId:Upload['receiptId'];image:ImageAttachmentRef}>
}
export const missingMedia='【渠道提示】有附件未能接收，请勿当作已读取。'

// No source URL, decryption key, transport callback or raw error is passed
// beyond this boundary. An empty batch means failure, no batch means text.
export async function receiveMedia(event:Pick<Incoming,'media'>,signal:AbortSignal,guard:()=>void):Promise<InboundBatch> {
  if(!event.media)return {}
  guard()
  try {
    const files=await event.media.receive(signal,guard)
    guard()
    if(files.length>DIRECT_MEDIA_MAX_COUNT)throw Error()
    let remaining=PARTNER_MEDIA_MAX_BYTES
    const inbound=files.map(file=>{
      if(!(file.data instanceof Uint8Array) || (remaining-=file.data.byteLength)<0)throw Error()
      const name=safeMediaName(file.name.split(/[\\/]/u).at(-1)!.replace(/\p{Bidi_Control}/gu,''),'附件.bin')
      return {kind:file.kind,name,data:file.data,...(file.mediaType && {mediaType:file.mediaType})}
    })
    return {inbound}
  } catch {
    signal.throwIfAborted()
    guard()
    return {inbound:[]}
  }
}

async function* chunks(bytes:Uint8Array,signal:AbortSignal) {
  // The full guard checks SQLite permissions at file boundaries, not for
  // every chunk. Cancellation remains immediate while the host is writing.
  for(let offset=0;offset<bytes.length;offset+=65536) {
    signal.throwIfAborted()
    yield bytes.subarray(offset,offset+65536)
  }
}

type Projection=Pick<ReplyInput,'attachments'|'mediaFailed'|'collection'>
export async function stageMedia(ctx:Context,{inbound,collection}:InboundBatch,signal:AbortSignal,guard:()=>void,agent?:Agent) {
  const parts:Upload[]=[], attachments:InboundBlock[]=[], projection:Projection={}
  if(!inbound)return {parts,attachments,projection}
  const check=()=>{signal.throwIfAborted();guard()}
  check()
  const store=ctx.get('attachments')
  const uploads=agent?ctx.get('fileUploads') as UploadService|undefined:undefined
  const limits=store?.imageLimits
  let count=0,bytes=0
  let vision=true
  if(inbound.some(file=>file.kind==='image')) {
    const selection=agent?agent.model.current():ctx.get('agentDefaultModel')?.currentSelection()
    if(selection) {
      const model=await ctx.get('llm')?.resolveModelInfo(selection.provider,selection.model).catch(()=>undefined)
      vision=model?.inputModalities?.includes('image')??true
      check()
    }
  }
  for(const file of inbound) {
    const {data,name}=file
    const mediaType=file.mediaType as ImageMediaType
    const stream=agent && {sessionId:agent.session.id,name,signal}
    // Preserve the original as an ordinary file if the selected model cannot
    // see images, the host image budget is full, or normalization fails.
    if(vision && file.kind==='image' && limits?.mediaTypes.includes(mediaType) &&
        count<limits.maxImagesPerMessage && data.length<=limits.maxImageBytes &&
        bytes+data.length<=limits.maxMessageImageBytes) {
      try {
        if(stream) {
          const {receiptId,image}=await uploads!.uploadImageStream({...stream,mediaType,data:chunks(data,signal)})
          parts.push({type:'file',receiptId})
          attachments.push({type:'image',attachment:image})
        } else {
          const image=await store!.saveImage({data,name,mediaType})
          attachments.push({type:'image',attachment:image})
        }
        count++
        collection?.offer(count,data)
        bytes+=data.length
        check()
        continue
      } catch {check()}
    }
    try {
      if(stream) {
        const saved=await uploads!.uploadStream({...stream,data:chunks(data,signal)})
        parts.push({type:'file',receiptId:saved.receiptId})
        attachments.push({type:'file',attachment:saved.file})
      } else {
        const saved=await store!.saveFile({data,name})
        attachments.push({type:'file',attachment:saved})
      }
    } catch {projection.mediaFailed=true}
    check()
  }
  if(!attachments.length)projection.mediaFailed=true
  else projection.attachments=attachments
  // A native turn and its model request share the same session receipts.
  if(collection?.prompt())projection.collection=collection
  inbound.length=0
  return {parts,attachments,projection}
}
