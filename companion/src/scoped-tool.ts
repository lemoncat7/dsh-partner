import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CompanionToolName } from './tools/names.js'
import { cleanupStack } from './cleanup.js'

type Execution=Parameters<ToolDefinition['execute']>[1]
export type ToolAccess<T>=(agent:Agent,phase:'declare'|'execute')=>T|undefined
type Spec<T> = Pick<ToolDefinition,'description'|'parameters'> & {
  name:CompanionToolName
  title:string
  output:'object'|'string'
  denied:string
  guidance?:string
  // Capability label for the lightweight conversation model. It can
  // request a handoff, but receives neither a tool schema nor a grant.
  handoff?:string
  execute(scope:T,args:unknown,exec:Execution):unknown
}

type Entry={tool:ToolDefinition;visible(agent?:Agent):boolean;guidance:string|undefined;handoff:string|undefined}

// A declaration (including the model hint in PTC mode) only checks the
// current agent. Never retain the grant: reacquire it for each invocation.
export function scopedTool<T>(access:ToolAccess<T>,spec:Spec<T>):Entry {
  const {name,description,parameters,title,output}=spec
  return {
    visible:agent=>!!agent && access(agent,'declare')!==undefined,
    guidance:spec.guidance,
    handoff:spec.handoff,
    tool:{
      name,description,parameters,
      output:{schema:{type:output},render:(_,value)=>[{type:'text',text:output==='object'?JSON.stringify(value):String(value)}]},
      presentCall:()=>({card:'generic',title}),
      async execute(args,exec) {
        exec.signal.throwIfAborted()
        const scope=exec.agent && access(exec.agent,'execute')
        if (scope===undefined) throw Error(spec.denied)
        return spec.execute(scope,args,exec)
      },
    },
  }
}

type Registry={
  include?(source:{
    get(name:string,agent?:Agent):ToolDefinition|undefined
    getAll(agent?:Agent):ToolDefinition[]
  }):()=>void
}

// DSH 0.3 ignores register(..., {when}). Offer one agent-scoped source
// there, and use conditional registrations only on the 0.2 host.
function install(tools:Context['tools'],entries:Entry[]) {
  const registry=tools as Registry
  if (typeof registry.include==='function') return registry.include({
    get(name,agent) {
      const entry=entries.find(e=>e.tool.name===name)
      return entry?.visible(agent)?entry.tool:undefined
    },
    getAll:agent=>entries.filter(e=>e.visible(agent)).map(e=>e.tool),
  })
  const undo=cleanupStack()
  try {
    for (const {tool,visible} of entries) undo.add(tools.register(tool,{when:({agent})=>visible(agent)}))
    return undo.close
  } catch (error) {
    undo.close()
    throw error
  }
}

export class SessionTools {
  private readonly entries:Entry[]=[]
  private live:Entry[]|undefined
  add(entry:Entry) {
    if (this.entries.some(e=>e.tool.name===entry.tool.name)) throw Error('重复的同伴工具 '+entry.tool.name)
    this.entries.push(entry)
  }
  visible(agent:Agent,name:CompanionToolName) {
    return !!this.live?.some(entry=>entry.tool.name===name && entry.visible(agent))
  }
  guidance(agent:Agent,kind:'guidance'|'handoff'='guidance') {
    if (!this.live) return
    // In PTC mode the root registry only lists run_code. Reuse the same
    // visibility decision as the SDK and never parse its generated text.
    return this.live.filter(e=>e[kind] && e.visible(agent)).map(e=>e[kind]).join(kind==='handoff'?'、':'\n')
  }
  mount(ctx:Context) {
    let closed=false
    const subscription=ctx.inject(['tools'],scope=>{
      // Some lightweight hosts invoke the optional injection before
      // providing a tool registry. Keep ordinary conversations available.
      if (closed || !scope.tools) return
      // A tool step may still hold a definition across a hot reload.
      const live=():boolean=>this.live===entries
      const entries:Entry[]=this.entries.map(({tool,visible,guidance,handoff})=>({
        guidance,handoff,visible:agent=>live() && visible(agent),
        tool:{...tool,async execute(args,exec) {
          if (!live()) throw Error('同伴工具已重新加载，请重试。')
          return tool.execute(args,exec)
        }},
      }))
      const remove=install(scope.tools,entries)
      this.live=entries
      return ()=>{
        if (live()) this.live=undefined
        remove()
      }
    })
    return ()=>{
      if (closed) return
      closed=true
      this.live=undefined
      // Cordis returns a Fiber. A lightweight host may return the effect
      // disposer directly or skip installing an optional service.
      const handle:unknown=subscription
      if (typeof handle==='function') handle()
      else if (subscription) void Promise.resolve(subscription.dispose()).catch(()=>
        ctx.logger?.warn('同伴工具订阅未能正常关闭。'))
    }
  }
}
