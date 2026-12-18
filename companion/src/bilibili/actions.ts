import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { BILI_ACTION_MAP, type BiliAction } from '../../../src/channels/bilibili/catalog.js'
import { BiliApiError, type BiliClient, loginRequired } from '../../../src/channels/bilibili/client.js'
import type { BiliUploads } from '../../../src/channels/bilibili/uploads.js'
import { validateActionParams } from '../action-params.js'
import type { BilibiliStore, Binding } from './store.js'

type Fields=Record<string,unknown>
const media=new Set(['upload_health','upload_status','upload_draft','publish_video','image_dynamic'])
const jobId=/^[a-f0-9]{32}$/

export function biliParameters(op:BiliAction,raw:Fields) {
  const p=structuredClone(raw)
  validateActionParams(op.schema,p,'B 站')
  for (const key of ['job_id','draft_id']) if (p[key]!==undefined && !jobId.test(String(p[key]))) throw Error('媒体任务编号无效。')
  for (const key of ['uid','media_id','root','parent','dynamic_id']) {
    if (p[key]!==undefined && !/^[1-9]\d{0,24}$/.test(String(p[key]))) throw Error(key+' 格式无效。')
  }
  if (p.bvid!==undefined && !/^BV[0-9A-Za-z]{10}$/.test(String(p.bvid))) throw Error('BV 号格式无效。')
  if (p.parent && !p.root) throw Error('回复评论须提供根评论编号 root。')
  if (op.id==='image_dynamic' && (!Array.isArray(p.image_paths) || !p.image_paths.length))
    throw Error('请选择 1–9 张图片。')
  if (op.id==='upload_draft' && (!Array.isArray(p.tags) || !p.tags.length || (p.copyright===2 && !p.source)))
    throw Error('投稿至少需要一个标签，转载还需要标明来源。')
  return p
}

// BiliUploads also checks the opened descriptor. Do not pass it the shared
// workspace: each partner owns only its non-hidden files.
async function localMedia(workspace:string,c:Binding,p:Fields) {
  const root=resolve(workspace,c.partner)
  const path=async(raw:string)=>{
    const path=normalize(raw)
    const file=resolve(path.startsWith(c.partner+sep)?workspace:root,path)
    const part=relative(root,file)
    if (!part || isAbsolute(part) || part.split(sep).some(s=>s.startsWith('.')) || await realpath(file)!==file)
      throw Error()
    const stat=await lstat(file)
    if (!stat.isFile() || stat.nlink!==1) throw Error()
    return part
  }
  try {
    if (await realpath(root)!==root) throw Error()
    if (Array.isArray(p.image_paths)) p.image_paths=await Promise.all(p.image_paths.map(path))
    else {
      p.video_path=await path(String(p.video_path))
      p.cover_path=await path(String(p.cover_path))
    }
  } catch { throw Error('请使用当前同伴目录里已有的普通媒体文件。') }
  return root
}

// Discovery rows have complementary fields, with highlighted search
// titles and avatar URLs on the popular feed. Keep every row and its IDs
// for follow-up actions, without copying HTML into a reply.
function discovery(data:unknown) {
  const rows=(data as {videos?:Record<string,unknown>[]} | undefined)?.videos
  if (!Array.isArray(rows)) throw Error('B 站未返回视频列表。')
  return {videos:rows.map(row=>{
    const item=Object.fromEntries(Object.entries(row).filter(([,v])=>v!=null && v!==''))
    if (typeof item.title==='string') item.title=item.title.replace(/<\/?em(?: class=["']keyword["'])?>/gi,'')
    if (item.owner && typeof item.owner==='object') {
      item.owner=Object.fromEntries(Object.entries(item.owner).filter(([key])=>key==='name' || key==='mid'))
    }
    if (item.description===item.desc) delete item.description
    return item
  })}
}
function bounded(value:unknown,depth=0):unknown {
  if (depth>8) return null
  if (typeof value==='string') return value.slice(0,12000)
  if (Array.isArray(value)) return value.slice(0,30).map(v=>bounded(v,depth+1))
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).slice(0,60)
    .filter(([key])=>!/cookie|token|sessdata|bili_jct|buvid|password|secret|csrf|session/i.test(key))
    .map(([key,v])=>[key,bounded(v,depth+1)]))
  return value??null
}

type Runtime={
  autonomous:boolean;store:BilibiliStore;client:BiliClient;uploads:BiliUploads;workspace:string
  signal:AbortSignal;guard:()=>void;checkChannel:()=>void;lifetime:AbortSignal
}

export async function callBilibili(runtime:Runtime,c:Binding,operation:string,raw:Fields) {
  const {store,client,uploads,workspace,signal,guard,checkChannel,lifetime}=runtime
  const op=BILI_ACTION_MAP.get(operation)
  if (!op || !c.enabled || !c.enabledActions.includes(operation) || (op.login && (!c.accountId || !c.privateActions)))
    throw Error('B 站操作未授权。')
  const p=biliParameters(op,raw)
  const cwd=operation==='image_dynamic' || operation==='upload_draft'?await localMedia(workspace,c,p):undefined
  guard()
  let receipt=''
  try {
    const credential=op.login?await client.credential(c.key):undefined
    guard()
    if (op.login && credential?.uid!==c.accountId) throw loginRequired()
    if (operation==='upload_draft') {
      const health=await uploads.call(c.key,'upload_health',{},signal,credential)
      guard()
      if ('cooldown' in health && 'retryAt' in health.cooldown && Number(health.cooldown.retryAt)>Date.now()/1000)
        throw Object.assign(Error('B 站投稿限流，请稍后再试。'),{notSubmitted:true})
    }
    if (op.write) receipt=store.begin(c,operation,runtime.autonomous?{bvid:p.bvid}:p)
    const result=media.has(operation)
      ? await uploads.call(c.key,operation,p,signal,credential,cwd,guard,checkChannel)
      : await client.action(operation,p,signal,credential,guard)
    const record=result as Fields|undefined
    lifetime.throwIfAborted()
    if (receipt) store.finish(c,receipt,'confirmed',typeof record?.id==='string'?record.id:undefined)
    if (operation==='upload_status' && record?.published===false && ['failed','interrupted'].includes(String(record.status)))
      store.failedUpload(c,String(p.job_id))
    const safe=bounded(result)
    if (JSON.stringify(safe).length>500_000) throw Error('B 站返回内容过大，请缩小查询范围。')
    return operation==='hot' || operation==='search'?discovery(safe):safe
  } catch (error) {
    const e=error as {notSubmitted?:boolean;loginRequired?:boolean}
    if (!lifetime.aborted) {
      if (receipt) store.finish(c,receipt,e.notSubmitted?'failed':'unknown')
      if (e.loginRequired && store.get(c.partner)===c) store.save({...c,accountId:'',privateActions:false})
    }
    signal.throwIfAborted()
    if (e.loginRequired) throw Error('B 站登录已失效，请重新扫码。')
    if (receipt && !e.notSubmitted) throw Error('B 站操作结果尚待核实，请勿重复提交。')
    if (error instanceof BiliApiError || (error instanceof Error && error.name==='Error' && !('code' in error)))
      throw error
    throw Error('B 站接口暂不可用，请检查授权或网络。')
  }
}
