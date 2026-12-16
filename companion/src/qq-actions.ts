import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { safeMediaName } from '../../src/channel-message.js'
import { stickerPageBounds } from '../../src/chat/sticker-context.js'
import { stickerMediaType } from '../../src/chat/stickers.js'
import { QQ_ACTION_MAP, type ApiSchema, type QqAction } from '../../src/channels/qq/action-catalog.js'
import { qqCustomCatalog } from '../../src/channels/qq/catalog.js'
import { DEFAULT_QQ_SETTINGS, validQqId } from '../../src/channels/qq/settings.js'
import type { Connection } from './channel-store.js'
import { belongs, inGroup, owner, qqTargets, qqIdText as id, qqObject as object } from './qq-scope.js'
import { isPartnerId } from './shared-state.js'

type Fields=Record<string,unknown>
type Input={
  config:Connection; action:QqAction; params:Fields; offset?:number; limit?:number
  workspace:string; signal:AbortSignal; guard:()=>void; start:()=>void
  call:(action:string,params:Fields,signal:AbortSignal,guard:()=>void)=>Promise<unknown>
}

// Adapt the legacy validateQqParams and qqLocalMedia rules here. Importing
// actions.ts itself loads the old plugin's session and authorization stack.
// No unrecognized schema or key can be passed through to the bridge.
function validateQqParams(schema:ApiSchema,value:unknown) {
  const types=Array.isArray(schema.type)?schema.type:[schema.type]
  const valid=types.some(t=>t==='object'?object(value):t==='array'?Array.isArray(value):
    t==='integer'?Number.isSafeInteger(value):t==='string'||t==='boolean'?typeof value===t:false)
  if (!valid || schema.enum && !schema.enum.includes(value) || schema.not && value===schema.not.const)
    throw Error('请检查 QQ 参数类型和允许值。')
  if (typeof value==='number' && (value<(schema.minimum??-Infinity) || value>(schema.maximum??Infinity)))
    throw Error('QQ 参数超出范围。')
  if (typeof value==='string' && (value.length<(schema.minLength??0) || value.length>(schema.maxLength??12000)))
    throw Error('QQ 参数长度无效。')
  if (Array.isArray(value)) {
    if (!schema.items || value.length>(schema.maxItems??100)) throw Error('QQ 参数数量无效。')
    for (const item of value) validateQqParams(schema.items,item)
  } else if (object(value)) {
    const fields=schema.properties??{}
    for (const key of schema.required??[]) if (!Object.hasOwn(value,key)) throw Error('请填写 '+key+'。')
    for (const [key,item] of Object.entries(value)) {
      if (!Object.hasOwn(fields,key)) throw Error('QQ 操作包含未支持的字段。')
      validateQqParams(fields[key]!,item)
    }
  }
}

function parameters(c:Connection,action:QqAction,raw:Fields) {
  if (!object(raw)) throw Error('QQ 参数必须是对象。')
  const p=structuredClone(raw)
  if (action.id==='send_qzone_msg' && p.ugc_right===undefined)
    p.ugc_right=c.qzoneVisibility??DEFAULT_QQ_SETTINGS.qzoneVisibility
  if ((action.id==='get_ai_record' || action.id==='send_group_ai_record') && p.character===undefined && c.voiceCharacter)
    p.character=c.voiceCharacter
  // Leave optional aliases and empty media fields absent. SnowLuma applies
  // their protocol defaults, whereas a blank image path is not a file.
  validateQqParams(action.schema,p)
  qqTargets(c,action,p)
  return p
}

function mediaError() {return Error('媒体必须来自本角色专属目录，不能使用链接、隐藏文件或其他角色的文件。')}
async function mediaFile({workspace,config,signal}:Input,path:string) {
  const partner=config.partner
  if (!workspace || !isPartnerId(partner) || !path || path.length>4096 ||
      /[\\\p{Cc}\p{Bidi_Control}]|^[a-z][\w+.-]*:/iu.test(path) || path.split('/').includes('..')) throw mediaError()
  const root=resolve(workspace,partner)
  const local=path.replace(/^(?:\.\/)+/u,'')
  const file=resolve(local.startsWith(partner+'/')?workspace:root,local)
  const child=relative(root,file)
  if (!child || isAbsolute(child) || child.split(sep).some(part=>part.startsWith('.') ||
      isPartnerId(part) || /^(?:node_modules|__pycache__|companions-anima)$/iu.test(part))) throw mediaError()
  try {
    if (await realpath(root)!==root || await realpath(file)!==file) throw mediaError()
    const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      const before=await handle.stat({bigint:true})
      if (!before.isFile() || before.nlink!==1n || !before.size || before.size>16n*1024n*1024n ||
          await realpath('/proc/self/fd/'+handle.fd)!==file) throw mediaError()
      const data=Buffer.alloc(Number(before.size))
      for (let at=0;at<data.length;) {
        signal.throwIfAborted()
        const {bytesRead}=await handle.read(data,at,data.length-at,at)
        if (!bytesRead) throw mediaError()
        at+=bytesRead
      }
      const after=await lstat(file,{bigint:true})
      if (after.dev!==before.dev || after.ino!==before.ino || after.ctimeNs!==before.ctimeNs ||
          after.nlink!==1n || await realpath(file)!==file) throw mediaError()
      return {data,name:child.split(sep).at(-1)!}
    } finally { await handle.close() }
  } catch {
    signal.throwIfAborted()
    throw Error('请检查本角色专属目录中的媒体文件，单个文件须为 1 字节至 16 MB。')
  }
}

async function prepareMedia(input:Input,action:QqAction,p:Fields,guard:()=>void) {
  let total=0,md5:string|undefined
  for (const field of action.media??[]) {
    const value=p[field]
    if (value===undefined) continue
    if (value==='' && action.schema.properties?.[field]?.default==='') {
      delete p[field]
      continue
    }
    const paths=Array.isArray(value)?value:[value]
    if (paths.length>9) throw Error('一次最多上传 9 个文件。')
    const encoded:string[]=[]
    for (const path of paths) {
      guard()
      const {data,name}=await mediaFile(input,path)
      if ((total+=data.length)>32*1024*1024) throw Error('媒体合计不能超过 32 MB。')
      if (action.id==='add_custom_face') {
        stickerMediaType(data)
        md5=createHash('md5').update(data).digest('hex')
      }
      if (field==='file' && action.schema.properties?.name)
        p.name=safeMediaName(typeof p.name==='string' && p.name?p.name:name,'附件.bin')
      encoded.push('base64://'+data.toString('base64'))
    }
    p[field]=Array.isArray(value)?encoded:encoded[0]
  }
  return md5
}

// Keep credentials, raw frames and local media out of tool results. Bound
// both visitation and the serialized response, including nested arrays.
const hidden=/cookie|token|secret|password|passwd|authorization|clientkey|skey|rkey|apikey|credential|sessionid|accesskey|html|rawmessage|base64|localpath|filepath|^(?:auth|pwd|sid|raw|proto|constructor)$/i
const opaque=/(?:base64:\/\/|file:\/\/|data:[^,\s]+;base64,|\bbearer\s|(?:cookie|token|secret|password|passwd|skey|rkey|client[-_]?key|api[-_]?key|auth(?:orization)?)\s*["']?\s*[:=]|https?:\/\/[^/\s]+@)/iu
function clean(value:unknown) {
  let budget=4000
  const visit=(v:unknown,depth:number):unknown=>{
    if (--budget<0 || depth>10) return null
    if (typeof v==='string') return opaque.test(v)?'[已隐藏]':v.slice(0,8000)
    if (Array.isArray(v)) return v.slice(0,100).map(x=>visit(x,depth+1))
    if (object(v)) {
      const entries:[string,unknown][]=[]
      for (const [k,x] of Object.entries(v)) {
        if (budget<=0 || entries.length>=100) break
        if (k.length>100 || hidden.test(k.replace(/[^a-z]/gi,'')) || opaque.test(k)) continue
        entries.push([k,visit(x,depth+1)])
      }
      return Object.fromEntries(entries)
    }
    return v??null
  }
  const safe=visit(value,0),json=JSON.stringify(safe)
  return json.length>64_000?{truncated:true,excerpt:json.slice(0,60_000)}:safe
}

const history=(op:string)=>op==='get_group_msg_history' || op==='get_friend_msg_history'
function project(c:Connection,action:QqAction,p:Fields,value:unknown,page?:ReturnType<typeof stickerPageBounds>) {
  if (page) {
    if (!Array.isArray(value)) throw Error('QQ 收藏列表格式无效。')
    const faces=qqCustomCatalog(value),end=page.offset+page.limit
    return {items:faces.slice(page.offset,end).map(f=>({emoji_id:f.nativeId,stickerId:'qq-custom-'+f.id,tags:f.tags??[]})),
      total:faces.length,offset:page.offset,nextOffset:end<faces.length?end:null}
  }
  if (action.id==='add_custom_face') {
    const [face]=qqCustomCatalog([value])
    return face?{emoji_id:face.nativeId,stickerId:'qq-custom-'+face.id}:null
  }
  if (action.id==='get_group_list' || action.id==='get_friend_list') {
    if (!Array.isArray(value)) throw Error('QQ 目录格式无效。')
    return value.filter(row=>object(row) && (action.id==='get_group_list'?inGroup(c,row.group_id):owner(c,row.user_id)))
  }
  if (history(action.id)) {
    const rows=Array.isArray(value)?value:object(value)?value.messages:undefined
    if (!Array.isArray(rows)) throw Error('QQ 历史消息格式无效。')
    const messages=rows.filter(row=>belongs(c,row,p,action.id==='get_group_msg_history'))
    return Array.isArray(value)?messages:{messages}
  }
  if (p.group_id!==undefined) {
    const sameGroup=(row:unknown)=>!object(row) || row.group_id===undefined || id(row.group_id)===id(p.group_id)
    if (!sameGroup(value)) throw Error('QQ群结果不属于指定群。')
    if (Array.isArray(value)) return value.filter(sameGroup)
  }
  if (object(value) && value.user_id!==undefined) {
    if (action.id==='get_login_info' && id(value.user_id)!==c.accountId) throw Error('QQ 账号已变化。')
    if (['get_stranger_info','get_group_member_info'].includes(action.id) && id(value.user_id)!==id(p.user_id))
      throw Error('QQ 结果不属于指定账号。')
  }
  return value
}

/** The host owns the session guard and receipt. Preflight reads never
 * consume a write receipt, and no request is retried here. */
export async function runQQAction(input:Input):Promise<unknown> {
  const {config:c,signal}=input
  const action=QQ_ACTION_MAP.get(input.action.id)
  if (!action || !c.enabled || c.channel!=='qq' || !validQqId(c.senderId) || !validQqId(c.accountId) ||
      c.accountId===c.senderId) throw Error('当前 QQ 连接或操作不可用。')
  const guard=()=>{ signal.throwIfAborted();input.guard() }
  guard()
  const p=parameters(c,action,input.params)
  const op=action.id
  const page=op==='fetch_custom_face_detail'?stickerPageBounds(input.offset,input.limit):undefined
  const read=async(name:string,params:Fields)=>{
    guard()
    const result=await input.call(name,params,signal,guard)
    guard()
    return result
  }
  if (op==='get_group_list' && (c.groupReplies===false || !c.groups.length) || op==='get_friend_list' && !c.allowDirect) return []
  if (action.messageScope || (history(op) && p.message_id)) {
    const msg=await read('get_msg',{message_id:p.message_id})
    if (!object(msg) || id(msg.message_id)!==id(p.message_id) || !belongs(c,msg,p,action.category==='notices'))
      throw Error('无法确认消息属于指定的授权会话。')
    if (op==='get_msg') return clean(msg)
  }
  const md5=await prepareMedia(input,action,p,guard)
  if (md5) {
    const existing=await read('fetch_custom_face_detail',{count:200})
    if (!Array.isArray(existing)) throw Error('无法核对收藏表情，未上传。')
    const duplicate=existing.find(e=>typeof e?.md5==='string' && e.md5.toLowerCase()===md5)
    if (duplicate) {
      const [face]=qqCustomCatalog([duplicate])
      if (!face) throw Error('此表情已在收藏中，未重复上传。')
      return clean({alreadyCollected:true,emoji_id:face.nativeId,stickerId:'qq-custom-'+face.id})
    }
  }
  const voice=op==='send_voice'
  const name=voice?(p.group_id?'send_group_msg':'send_private_msg'):op
  const params=voice?{...(p.group_id?{group_id:p.group_id}:{user_id:p.user_id}),
    message:[{type:'record',data:{file:p.file}}]}:p
  guard()
  if (action.effect!=='read') input.start()
  const raw=await input.call(name,params,signal,guard)
  guard()
  if ((voice || op==='send_group_ai_record') && (!object(raw) || !/^-?[1-9]\d{0,18}$/.test(id(raw.message_id))))
    throw Error('QQ 未确认发送结果，请检查实际消息，勿重复发送。')
  return clean(project(c,action,p,raw,page))
}
