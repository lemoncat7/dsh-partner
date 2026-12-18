import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ApiSchema } from '../../src/channels/qq/action-catalog.js'
import { validateActionParams } from './action-params.js'
import { companionEntry, companionRequest, type CompanionToolName } from './tools/names.js'

type Execution=Parameters<ToolDefinition['execute']>[1]
export type ToolAccess<T>=(agent:Agent,phase:'declare'|'execute')=>T|undefined
type Spec<T> = {
  name:CompanionToolName
  title:string
  description:string
  parameters:ApiSchema
  denied:string
  guidance?:string
  checkTransfer?(scope:T,args:unknown):void
  execute(scope:T,args:unknown,exec:Execution):unknown
}
type Operation=ReturnType<typeof scopedTool>

// A private operation has no registration, call ID or approval of its own.
// Resolve its scope again for every invocation, including cached host handles.
export function scopedTool<T>(access:ToolAccess<T>,spec:Spec<T>) {
  const {name,title,description,parameters,guidance}=spec
  function resolve(agent:Agent|undefined,args:unknown) {
    const scope=agent && access(agent,'execute')
    if (scope===undefined) throw Error(spec.denied)
    validateActionParams(parameters,args,title)
    return scope
  }
  return {
    name,title,description,parameters,guidance,
    canTransfer(agent:Agent,args:unknown) {
      if (!spec.checkTransfer) return false
      try {
        spec.checkTransfer(resolve(agent,args),args)
        return true
      } catch { return false }
    },
    visible:(agent:Agent,phase:'declare'|'execute')=>access(agent,phase)!==undefined,
    async execute(args:unknown,exec:Execution) {
      exec.signal.throwIfAborted()
      return spec.execute(resolve(exec.agent,args),args,exec)
    },
  }
}

type Registry={
  include?(source:{
    get(name:string,agent?:Agent):ToolDefinition|undefined
    getAll(agent?:Agent):ToolDefinition[]
  }):()=>void
}

function dispatcher(operations:ReadonlyMap<string,Operation>,live:()=>boolean):ToolDefinition {
  return {
    name:companionEntry,
    description:'同伴操作。已知参数直接 call，传 tool 和 arguments。只在参数不明时 describe 指定 tool，缺少目录时 list。',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['list','describe','call']},
      tool:{type:'string'},
      arguments:{type:'object',additionalProperties:true},
    }},
    output:{schema:{type:'object',additionalProperties:true},render:(_,value)=>[
      {type:'text',text:value && typeof value==='object' && !Array.isArray(value) &&
        typeof value.text==='string' && Object.keys(value).length===1?value.text:JSON.stringify(value)}
    ]},
    isConcurrencySafe:raw=>{
      const request=companionRequest(raw)
      return request?.action==='list' || request?.action==='describe'
    },
    presentCall:raw=>{
      const request=companionRequest(raw)
      const label=request && request.action!=='list' && operations.get(request.tool)?.title
      return {card:'generic',title:label?'同伴 · '+label: '同伴 · 操作目录'}
    },
    async execute(raw,exec) {
      exec.signal.throwIfAborted()
      if (!live()) throw Error('同伴工具已重新加载，请重试。')
      const agent=exec.agent
      const request=companionRequest(raw)
      if (!agent || !request) throw Error('请使用 companions 的 list、describe 或 call，调用时传 tool 和 arguments。')
      const denied='本轮没有这项授权，请用 list 查看可用操作。'
      if (request.action==='list') {
        const list=Array.from(operations.values()).filter(op=>op.visible(agent,'execute'))
        if (!list.length) throw Error(denied)
        return {operations:list.map(op=>({name:op.name,summary:op.title}))}
      }
      const op=operations.get(request.tool)
      if (!op) throw Error(denied)
      if (request.action==='describe') {
        if (!op.visible(agent,'execute')) throw Error(denied)
        return {name:op.name,description:op.description,parameters:structuredClone(op.parameters)}
      }
      const result=await op.execute(request.arguments,exec)
      return typeof result==='string'?{text:result}:result
    },
  }
}

export class SessionTools {
  private readonly operations=new Map<string,Operation>()
  private entry:ToolDefinition|undefined
  add(op:Operation) {
    if (this.operations.has(op.name)) throw Error('重复的同伴操作 '+op.name)
    this.operations.set(op.name,op)
  }
  canTransfer(agent:Agent,raw:unknown) {
    const request=companionRequest(raw)
    return !!this.entry && request?.action==='call' &&
      !!this.operations.get(request.tool)?.canTransfer(agent,request.arguments)
  }
  guidance(agent:Agent) {
    if (!this.entry) return
    const available=Array.from(this.operations.values()).filter(op=>op.visible(agent,'declare'))
    if (!available.length) return ''
    return ['同伴入口 companions，参数 {action:"call",tool:"操作名",arguments:{...}}。本轮操作：'+available.map(op=>op.name).join('、')+'。',
      ...available.map(op=>op.guidance).filter(Boolean)].join('\n')
  }
  mount(ctx:Context) {
    let closed=false
    const subscription=ctx.inject(['tools'],scope=>{
      if (closed || !scope.tools) return
      const current=()=>this.entry===entry
      const entry:ToolDefinition=dispatcher(this.operations,current)
      const visible=(agent?:Agent)=>{
        if (!current() || !agent) return false
        for(const op of this.operations.values()) if (op.visible(agent,'declare')) return true
        return false
      }
      // 0.3 uses a scoped source. Older hosts use the conditional registration.
      const registry=scope.tools as Registry
      this.entry=entry
      try {
        const remove=typeof registry.include==='function'?registry.include({
          get:(name,agent)=>name===companionEntry && visible(agent)?entry:undefined,
          getAll:agent=>visible(agent)?[entry]:[],
        }):scope.tools.register(entry,{when:({agent})=>visible(agent)})
        return ()=>{
          if (current()) this.entry=undefined
          remove()
        }
      } catch(error) {
        if (current()) this.entry=undefined
        throw error
      }
    })
    return ()=>{
      if (closed) return
      closed=true
      this.entry=undefined
      const handle:unknown=subscription
      if (typeof handle==='function') handle()
      else if (subscription) void Promise.resolve(subscription.dispose()).catch(()=>
        ctx.logger?.warn('同伴工具订阅未能正常关闭。'))
    }
  }
}
