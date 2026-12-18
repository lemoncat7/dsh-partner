import { sensitive } from './task-privacy.js'
import { longOperation, usesReferences } from './tools/execution.js'
import { companionEntry, channelOperation } from './tools/names.js'

export type WorkCall={name:string;args:unknown}
export type Attempt=WorkCall & {result:string;isError?:boolean}
export type Delegation={task:string;ack?:string}

const foregroundLimit=2
const protectedData='后台未启动。交接内容里有疑似凭据，已停止转交。'
const missing='后台未启动，缺少任务说明。'
const unavailable='后台未启动，无法核实交接内容。'

function inspect(value:unknown) {
  try {return sensitive.test(JSON.stringify(value))?protectedData:undefined}
  catch {return unavailable}
}

function receipt(content:unknown) {
  if (!Array.isArray(content)) return '工具已返回。'
  let text=''
  for (const block of content) {
    if (block?.type==='text' && typeof block.text==='string') text+=block.text.slice(0,4000-text.length)
    if (text.length>=4000) break
  }
  return text || '工具已返回非文本结果。'
}

// A routing decision never grants tool access. The host owns approvals and
// the calling agent must be admitted independently of this per-turn budget.
export function planCall(call:WorkCall,queued:boolean,attempts:number) {
  // Count actual work inside run_code and companions, never a directory
  // lookup or a parent-side action such as reflection or delegation.
  if (call.name==='run_code' || (call.name===companionEntry && !channelOperation(call.name,call.args))) return 'parent'
  return queued || attempts>=foregroundLimit || longOperation(call.name,call.args) ? 'background' : 'foreground'
}

export class WorkSchedule {
  constructor(private readonly canTransfer?:(args:unknown)=>boolean) {}
  private readonly running=new Map<unknown,Attempt>()
  private readonly completed:Attempt[]=[]
  private readonly pending:WorkCall[]=[]
  private brief?:Delegation
  private sealed=false
  private reviewed=0
  private problem:string|undefined

  get needsReferences() { return this.pending.some(call=>usesReferences(call.name)) }
  get queued() { return !this.sealed && (!!this.brief || !!this.pending.length) }

  delegate(brief:Delegation) {
    if (this.sealed || this.brief || !brief.task.trim()) throw Error('无法交接当前任务。')
    this.brief=brief
  }

  private description(input:string) {
    return this.brief?input+'\n本轮任务说明：'+this.brief.task:input
  }

  // The pending list is append-only. Inspect each new call once, including
  // parallel PTC batches. The final snapshot below also covers late receipts.
  review(input:string) {
    const prompt=this.description(input)
    while (!this.problem && this.reviewed<this.pending.length)
      this.problem=inspect(this.pending[this.reviewed++])
    const reason=this.problem || (!prompt.trim()?missing:inspect([prompt,this.completed]))
    return {reason,code:reason?'COMPANION_HANDOFF_BLOCKED':'COMPANION_HANDOFF_PENDING'}
  }

  // Only this transition can produce a worker request. Consume it even on
  // failure; retrying after an ambiguous host response can run work twice.
  take(input:string) {
    if (!this.queued) throw Error('没有待交接的任务。')
    this.sealed=true
    this.running.clear()
    const prompt=this.description(input)
    if (this.problem || !prompt.trim()) return {ok:false as const,reason:this.problem??missing}
    try {
      const batch=structuredClone({prompt,completed:this.completed,pending:this.pending})
      const reason=inspect(batch)
      return reason?{ok:false as const,reason}:{ok:true as const,...batch,ack:this.brief?.ack}
    } catch {return {ok:false as const,reason:unavailable}}
  }

  // Reserve before any await so parallel calls cannot spend the same slot.
  reserve(token:unknown,name:string,args:unknown) {
    if (this.sealed) return 'denied'
    const call={name,args}
    const route=planCall(call,this.queued,this.completed.length)
    if (route==='background') {
      // The foreground execution hook will not run for a queued call.
      // Check the same operation before it can create a child or a grant.
      if (name===companionEntry && !this.canTransfer?.(args)) return 'denied'
      this.pending.push(call)
    }
    if (route==='foreground') {
      const attempt={...call,result:'未收到工具回执。'}
      this.completed.push(attempt)
      this.running.set(token,attempt)
    }
    return route
  }

  record(token:unknown,content:unknown,isError:boolean) {
    const attempt=this.running.get(token)
    if (!attempt) return
    attempt.result=receipt(content)
    attempt.isError=isError
    this.running.delete(token)
  }
}
