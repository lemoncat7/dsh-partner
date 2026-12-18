import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { access, lstat, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { childEnv, ensureEnvironment, pythonPath, script, type Environment } from './anima-environment.js'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { httpError } from './http.js'
import type { styleValue } from './memory.js'

const run = promisify(execFile)
const commit = /^[0-9a-f]{40}$/
type Version = { commit: string; version: string; summary: string; previous?: string }
type Message = Record<string, unknown>
type Reply = Message & { ok: boolean }
export type PublicState = 'steady'|'energized'|'subdued'|'tense'
type StateSample = {commit:string; value:Promise<PublicState|undefined>; until:number}
type Pending = { resolve: (value: Reply) => void; reject: (e: Error) => void }

// One pipe, one request at a time. Keep Python off the DSH event loop and
// start it only for an eligible conversation, never for roster reads.
class WorkerPipe {
  private proc: ChildProcessWithoutNullStreams | undefined
  private pending: Pending | undefined
  private idle: NodeJS.Timeout | undefined
  private queue = Promise.resolve()
  private closed = false
  constructor(private readonly launch: () => ChildProcessWithoutNullStreams) {}
  private stop(child = this.proc) {
    if (!child || child !== this.proc) return
    this.proc = undefined
    clearTimeout(this.idle)
    this.pending?.reject(Error('Anima Brain unavailable'))
    this.pending = undefined
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 750)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
  private start() {
    const child = this.proc = this.launch()
    child.on('error', () => this.stop(child))
    child.once('close', () => this.stop(child))
    child.stdin.on('error', () => this.stop(child))
    // Never copy engine stderr or a conversation into the DSH log.
    child.stderr.resume()
    createInterface({input:child.stdout}).on('line', line => {
      if (child !== this.proc) return
      try {
        if (!this.pending || line.length > 256_000) throw Error()
        const res = JSON.parse(line)
        if (typeof res?.ok !== 'boolean') throw Error()
        this.pending.resolve(res)
      } catch { this.stop(child) }
    })
    return child
  }
  send(data: Message) {
    const task = this.queue.then(async () => {
      if (this.closed) throw Error('Anima Brain closed')
      clearTimeout(this.idle)
      const child = this.proc ?? this.start()
      const deadline = setTimeout(() => this.stop(child), 5000)
      try {
        return await new Promise<Reply>((resolve,reject) => {
          this.pending = {resolve,reject}
          child.stdin.write(JSON.stringify(data) + '\n')
        })
      } finally {
        this.pending = undefined
        clearTimeout(deadline)
        this.idle = setTimeout(() => this.stop(child), 120_000)
        this.idle.unref()
      }
    })
    this.queue = task.then(()=>{},()=>{})
    return task
  }
  close() { this.closed = true; this.stop() }
}

export class AnimaRuntime {
  private active: Version | undefined
  private pipe: WorkerPipe | undefined
  private guidance: {commit:string; value:Promise<string>; retryAt:number} | undefined
  private readonly samples = new Map<string,StateSample>()
  private candidate: string | undefined
  private running = 0
  private readonly turns = new Map<string,string>()
  private readonly retired = new Set<string>()
  private busy = false
  private installing = false
  private closed = false
  private problem = ''
  private readonly python: string
  private environment?:Environment

  private constructor(private readonly root: string, private readonly namespace: string) {
    this.python = pythonPath(root)
  }
  static async load(root: string, namespace: string) {
    const rt = new AnimaRuntime(root,namespace)
    rt.environment=await ensureEnvironment(root)
    await rt.reload()
    return rt
  }
  private resetWorker() {
    this.guidance = undefined
    this.samples.clear()
    this.pipe?.close()
    this.pipe = undefined
  }
  private async reload() {
    let info: Version | undefined
    try {
      const meta = JSON.parse(await readFile(join(this.root,'active.json'),'utf8'))
      if (!commit.test(meta.commit) || typeof meta.version !== 'string' || typeof meta.summary !== 'string') throw Error()
      await Promise.all([access(this.python,constants.X_OK),access(join(this.root,'deps','pydantic','__init__.py')),access(script('update')),access(join(this.root,'versions',meta.commit,'src','companion_engine','__init__.py')),access(script('worker'))])
      info = meta
    } catch {}
    if (info?.commit !== this.active?.commit && !this.running && !this.turns.size) {
      this.candidate = undefined
      this.resetWorker()
      this.active = info
      this.problem = ''
    }
  }
  get enabled() { return Boolean(!this.closed && !this.installing && this.active) }
  private status() {
    const error = this.problem || (!this.active && (this.environment?.error || '现有运行环境不完整，已保留原文件。'))
    return { available:this.enabled, active:this.active, environment:this.environment, ...(error && {error}) }
  }
  async manage(body: Message) {
    if (body.op !== 'status' && body.op !== 'check' && body.op !== 'install') throw httpError(400,'未知的引擎操作。')
    if (this.busy) throw httpError(409,'正在处理上一次引擎操作。')
    this.busy = true
    try {
      if (!this.running && !this.turns.size) {
        if (!this.active && body.op==='status') this.environment=await ensureEnvironment(this.root)
        await this.reload()
      }
      if (body.op === 'status') return this.status()
      if (!this.enabled) throw httpError(503,'原版引擎不可用，请先在伙伴设置中重新检测。')
      const install = body.op === 'install'
      if (install) {
        if (!this.candidate || body.commit !== this.candidate || !commit.test(this.candidate)) throw httpError(409,'请重新检查更新并确认提交。')
        if (this.running || this.turns.size) throw httpError(409,'有伙伴会话进行中，请等回复完成后再更新。')
        this.installing = true
        this.resetWorker()
      }
      const args = install ? ['install',this.candidate!] : ['check']
      this.candidate = undefined
      const {stdout} = await run(this.python,['-I','-B',script('update'),'--root',this.root,...args],
        {cwd:this.root,env:childEnv(this.root),windowsHide:true,timeout:install ? 300_000 : 26_000,maxBuffer:64_000})
        .catch(()=>{throw httpError(502,install?'原版更新未完成，请重新检查提交、网络和依赖。':'暂时无法查询作者仓库，请检查服务器至 GitHub 的连接。')})
      const item = JSON.parse(stdout)
      if (!commit.test(item.commit) || typeof item.summary !== 'string') throw httpError(502,'作者仓库返回的数据无效。')
      if (install) {
        await this.reload()
        this.installing = false
        if (!this.active || this.active.commit !== body.commit) throw httpError(502,'请重新核对当前版本。')
        return this.status()
      }
      if (this.active?.commit !== item.commit) this.candidate = item.commit
      return {...this.status(),latest:{commit:item.commit,summary:item.summary}}
    } finally { this.busy = this.installing = false }
  }
  private async request(data:Message) {
    this.running++
    try {
      this.pipe ??= new WorkerPipe(()=>spawn(this.python,['-I','-B',script('worker'),'--serve',this.root,this.active!.commit],
        {env:childEnv(this.root),windowsHide:true,cwd:this.root,stdio:'pipe'}))
      return await this.pipe.send(data)
    } finally { this.running-- }
  }
  async trialGuidance(replyInstructions?:string) {
    if (!replyInstructions) return this.publicGuidance()
    if (!this.enabled) return ''
    // A draft is private to one preview. Never put it in the public cache.
    const answer=await this.request({op:'trial-guidance',replyInstructions}).catch(()=>undefined)
    return answer?.ok && typeof answer.guidance==='string' ? answer.guidance : ''
  }
  publicGuidance():Promise<string> {
    if (!this.enabled || !this.active) return Promise.resolve('')
    const {commit} = this.active
    if (this.guidance?.commit===commit && this.guidance.retryAt>Date.now()) return this.guidance.value
    // Group messages share only SDK constants, never a prepared private turn.
    const value = this.request({op:'public-guidance'}).then(answer =>
      answer.ok && typeof answer.guidance==='string' && answer.guidance.trim() ? answer.guidance : ''
    ).catch(()=>'').then(text=>{
      if (this.guidance?.value!==value) return ''
      if (!text) this.guidance.retryAt = Date.now()+60_000
      return text
    })
    this.guidance = {commit,value,retryAt:Infinity}
    return value
  }
  publicState(id:string):Promise<PublicState|undefined> {
    if (!this.enabled || !this.active || this.retired.has(id)) return Promise.resolve(undefined)
    const {commit}=this.active
    const cached=this.samples.get(id)
    if (cached?.commit===commit && cached.until>Date.now()) return cached.value
    // Concurrent groups share the read, never a prepared context or a relationship note.
    const value:Promise<PublicState|undefined>=this.request({op:'public-state',id,namespace:this.namespace})
      .then(({ok,state})=>ok && (state==='steady' || state==='energized' || state==='subdued' || state==='tense')
        ? state : undefined).catch(()=>undefined).then(state=>{
        const current=this.samples.get(id)
        if (current?.value!==value || this.active?.commit!==commit || !this.enabled) return
        current.until=Date.now()+(state ? 180_000 : 60_000)
        return state
      })
    this.samples.set(id,{commit,value,until:Infinity})
    return value
  }
  private async send(id:string, data:Message) {
    if (!this.enabled) throw Error('Anima Brain offline')
    try {
      const answer=await this.request({...data,id,namespace:this.namespace})
      if (!answer.ok && answer.error==='conflict') throw httpError(409,'记忆已更新，请重新打开后再试。')
      if (!answer.ok) throw Error('Anima Brain rejected request')
      this.problem = ''
      return answer
    } catch (error) {
      if ((error as {status?:number})?.status===409) throw error
      this.problem = '最近一次原版请求未完成，已保留本地资料。'
      throw error
    }
  }
  async journal(id:string, data:Message & {op:'days'|'record'|'recall'|'idle-context'|'history'|'sources'|'save'|'invalidate'}) {
    if (this.retired.has(id)) throw httpError(409,'这位伙伴已被移除。')
    return this.send(id,data)
  }
  async deliveryContext(id:string,replyInstructions?:string) {
    if (this.retired.has(id)) return
    const {context,guidance}=await this.send(id,{op:'delivery-context',now:Date.now(),replyInstructions})
    if (!this.enabled || this.retired.has(id) || typeof guidance!=='string' || !context || typeof context!=='object') return
    return {guidance,context:context as BrainContext}
  }
  async prepare(id:string, data:Message) {
    if (this.retired.has(id)) throw Error('Partner removed')
    const result = await this.send(id,{...data,op:'prepare'})
    // The SDK persists a changed character spec even if the turn is later aborted.
    this.samples.delete(id)
    if (typeof result.turn!=='string' || !result.context || typeof result.context!=='object' ||
        typeof result.guidance!=='string') throw Error('Invalid Anima Brain result')
    this.turns.set(result.turn,id)
    const {lastMainAt}=result
    return {id,turn:result.turn,context:result.context as BrainContext,guidance:result.guidance,
      ...(data.policy==='automatic' && typeof lastMainAt==='number' && Number.isSafeInteger(lastMainAt) && lastMainAt>0 && {lastMainAt})}
  }
  async finish({id,turn}:Prepared, data?:Message) {
    if (!this.turns.delete(turn)) return
    try {
      if (!data) {
        await this.send(id,{op:'abort',turn})
        return
      }
      const receipt=await this.send(id,{...data,op:'commit',turn})
      this.samples.delete(id)
      return receipt as Reply & {assessment:Assessment}
    }
    catch (err) {
      if (data) {
        await this.send(id,{op:'abort',turn}).catch(()=>{})
        this.problem = '最近一次对话未写入原版，已保留本地资料。'
      }
      throw err
    }
  }
  async remove(id:string) {
    if (this.installing) throw httpError(409,'请等引擎更新结束后再删除。')
    if (!this.enabled) {
      const missing = await lstat(join(this.root,'data',this.namespace,id))
        .then(() => false, (e:NodeJS.ErrnoException) => e.code === 'ENOENT')
      if (missing) return
      throw httpError(503,'请先修复原版引擎，以便一起清除这位伙伴的记录。')
    }
    if (this.retired.has(id)) throw httpError(409,'正在删除这位伙伴。')
    // Block new prepares before queueing deletion. Otherwise a prepare with a
    // pre-delete snapshot could recreate the SQLite file after the unlink.
    this.retired.add(id)
    this.samples.delete(id)
    try {
      await this.send(id,{op:'delete'})
      for (const [turn,owner] of this.turns) if (owner===id) this.turns.delete(turn)
    } catch {
      this.retired.delete(id)
      throw httpError(503,'未能清除这位伙伴的原版记录，暂未删除伙伴。')
    }
  }
  close() { this.closed = true; this.resetWorker(); this.turns.clear() }
}
export type BrainContext = {
  relationship_note?:string
  recent?:unknown[]
  current_date?:string
  current_facts?: Array<{id:string; key:string; revision:number; text:string; category:string}>
  reaction_feedback?: 'boundary' | 'rejected_strategy' | 'correction' | 'acceptance'
  response_style?: ReturnType<typeof styleValue>[]
}
export type Assessment = {
  attuned:boolean
  appraisal:'disabled'|'missing'|'neutral'|'applied'
  replayed:boolean
}
export type Prepared = {id:string;turn:string;context:BrainContext;guidance?:string;lastMainAt?:number}
