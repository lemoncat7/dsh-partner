import { fork, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cachedAttention, prepareAttention } from './attention-install.js'
import type { Fit,Trained } from './attention-profile.js'
import { httpError } from './http.js'

export type LocalInput={
  text:string;name:string;profile:string[];excluded:string[];callScore?:number
  dialogue:{speaker:number;text:string}[]
  earlier?:string[]
  publicAnswer?:string
  activeExchange?:true
}
// Each index addresses its original, immutable request. Only the QQ room
// knows which members received the earlier public replies.
export type Decision={score:number;route:'skip'|'gray'|'reply';linked?:'self'|'other';linkedIndex?:number;earlierIndex?:number;publicLink?:true;parents?:number[];redirected?:true}
export type Decide=(input:LocalInput,trained?:Trained)=>Promise<Decision|undefined>|undefined
const messages={
  idle:'按需启用',preparing:'正在准备本地模型',starting:'正在启动本地识别',
  ready:'本地识别已就绪',error:'本地模型暂不可用，已回退到基础判断',
}
type Phase=keyof typeof messages
type Pending={finish:(result?:Decision)=>void;timer:NodeJS.Timeout}
type Job={id:string;kind:'train'|'download';controller:AbortController}
type Paths=Awaited<ReturnType<typeof prepareAttention>>

function startWorker(assets:string) {
  const env:NodeJS.ProcessEnv={ELECTRON_RUN_AS_NODE:'1'}
  for(const k of ['PATH','SystemRoot','TMPDIR','TEMP','TMP','LD_LIBRARY_PATH'])
    if(process.env[k])env[k]=process.env[k]
  return fork(join(assets,'worker.mjs'),[],{
    env,execArgv:[],stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,
  })
}

// Use a short-lived second process so fitting never queues ahead of a live QQ turn.
async function train(assets:string,paths:Paths,topics:string[],signal:AbortSignal) {
  signal.throwIfAborted()
  const worker=startWorker(assets)
  const stop=()=>{worker.kill()}
  signal.addEventListener('abort',stop,{once:true})
  try {
    return await new Promise<Fit>((resolve,reject)=>{
      const fail=()=>reject(Error('Training failed'))
      worker.once('exit',fail).once('disconnect',fail).once('error',fail)
      worker.once('message',(result:{fit?:Fit})=>result?.fit?resolve(result.fit):fail())
      worker.send({...paths,train:topics},e=>{if(e)fail()})
    })
  } finally {
    signal.removeEventListener('abort',stop)
    stop()
  }
}

// Shared by all verified QQ connections in this roster. Never wait for
// downloads in a poll, and keep native inference off the host event loop.
export class AttentionRuntime {
  private readonly users=new Set<object>()
  private generation?:AbortController
  private worker?:ChildProcess
  private phase:Phase='idle'
  private seq=0
  private readonly pending=new Map<number,Pending>()
  private failures=0
  private installed=false
  private job:Job|undefined
  private notice:{id:string;text:string}|undefined
  private selected:Trained|undefined
  private closed=false
  constructor(private readonly root:string,private readonly prepare=prepareAttention,
    private readonly assetRoot?:string) {
    if(prepare===prepareAttention)void cachedAttention(root).then(hit=>{if(hit)this.installed=true})
  }

  private get assets(){return this.assetRoot??fileURLToPath(new URL('../attention/',import.meta.url))}
  status(id?:string) {
    return {phase:this.phase,message:messages[this.phase],installed:this.installed,
      ...(this.job && {busy:this.job.kind}),
      ...(this.notice && this.notice.id===id && {notice:this.notice.text})}
  }
  maintain(id:string,kind:Job['kind'],topics:string[],apply:(result:Fit)=>void) {
    if(this.closed || this.job || this.phase==='preparing' || this.phase==='starting')
      throw httpError(409,'本地模型正在处理，请稍后再试。')
    const job=this.job={id,kind,controller:new AbortController()}
    this.notice=undefined
    const signal=AbortSignal.any([job.controller.signal,AbortSignal.timeout(420_000)])
    void (async()=>{
      let text=''
      try {
        const paths=await this.prepare(this.root,signal,undefined,kind==='download')
        signal.throwIfAborted()
        this.installed=true
        if(kind==='train') {
          const result=await train(this.assets,paths,topics,signal)
          signal.throwIfAborted()
          apply(result)
          text='训练完成，已启用这位同伴的分类器。'
        } else text='下载和校验已完成。'
        this.retry()
      } catch {
        text=kind==='train'?'训练未完成，保留原分类器。请核对连接、模型和角色设置后重试。':
          '下载或检查失败，已保留原文件。请检查网络和磁盘空间后重试。'
      } finally {
        if(this.job===job) {
          this.job=undefined
          if(!job.controller.signal.aborted)this.notice={id,text}
        }
      }
    })()
  }
  forget(id:string) {
    if(this.job?.id===id)this.job.controller.abort()
    if(this.notice?.id===id)this.notice=undefined
  }
  enable(owner:object,on:boolean) {
    if(on) {
      this.users.add(owner)
      if(this.phase==='idle')this.start()
    } else if(this.users.delete(owner) && !this.users.size) this.reset('idle')
  }
  retry() {
    if(this.users.size && this.phase==='error') this.start()
  }
  close() {
    this.closed=true
    this.job?.controller.abort()
    this.users.clear()
    this.reset('idle')
  }
  private reset(phase:Phase) {
    this.phase=phase
    this.generation?.abort()
    delete this.generation
    this.worker?.kill()
    delete this.worker
    this.selected=undefined
    for(const {finish,timer} of this.pending.values()) {
      clearTimeout(timer)
      finish()
    }
    this.pending.clear()
    this.failures=0
  }
  private start() {
    const generation=this.generation=new AbortController()
    const {signal}=generation
    this.phase='preparing'
    const failed=()=>{if(!signal.aborted)this.reset('error')}
    void this.prepare(this.root,signal).then(paths=>{
      if(signal.aborted)return
      this.phase='starting'
      this.installed=true
      const assets=this.assets
      const worker=this.worker=startWorker(assets)
      const timer=setTimeout(failed,20_000).unref()
      signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
      worker.once('exit',failed).once('disconnect',failed).on('error',failed)
      worker.on('message',(msg:{id:number;ready?:boolean;expired?:boolean;result?:Decision})=>{
        if(signal.aborted)return
        if(msg?.ready===true && this.phase==='starting') {
          clearTimeout(timer)
          this.phase='ready'
          return
        }
        const result=msg?.result
        this.finish(msg?.id,result && ['skip','gray','reply'].includes(result.route) &&
          Number.isFinite(result.score)?result:undefined,msg?.expired)
      })
      worker.send({...paths,assets:join(assets,'heads')},e=>{if(e)failed()})
    }).catch(failed)
  }

  private finish(id:number,result?:Decision,expired=false) {
    const pending=this.pending.get(id)
    if(!pending)return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.finish(result)
    if(expired)return
    if(result)this.failures=0
    else if(++this.failures>=4 && !this.pending.size)this.reset('error')
  }
  readonly decide:Decide=(input,trained)=>{
    const worker=this.worker
    if(this.phase!=='ready' || !worker?.connected || this.pending.size>=16)return
    const id=++this.seq, budget=240
    return new Promise<Decision|undefined>(finish=>{
      const timer=setTimeout(()=>this.finish(id,undefined,true),budget).unref()
      this.pending.set(id,{finish,timer})
      try {
        // The IPC channel is ordered. Send weights only when changing
        // profile, with an explicit null when switching back to defaults.
        const change=this.selected!==trained
        worker.send({id,input,expiresAt:Date.now()+budget,...(change && {weights:trained?.weights??null})},
          e=>{if(e && this.worker===worker)this.reset('error')})
        this.selected=trained
      } catch {this.finish(id)}
    })
  }
}
