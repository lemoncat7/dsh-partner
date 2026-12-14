import { ToolRuntime, projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeOf, scopeChainOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolExecutor } from '@deepseek-ai/dsh-tools'

// 0.3 moved native execution into the host pipeline. Only load the legacy
// executor on a host that still provides it.
const legacy = 'setRoot' in ToolRuntime.prototype ? undefined : await import('@deepseek-ai/dsh-tool-executor-native')
type View = (tools: readonly ToolDefinition[]) => readonly ToolDefinition[]
type Registry = {
  getAll(scope?: ScopeKey): readonly ToolDefinition[]
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined
  include(registry: Registry): () => void
  register(tool: ToolDefinition): () => void
}
type CurrentTools = { setRoot(registry: Registry): () => void, getAll(scope?: ScopeKey): readonly ToolDefinition[] }
const pipeline: string = '@deepseek-ai/dsh-tools/pipeline'
const current: { NativeToolRegistry: new () => Registry } | undefined = legacy ? undefined : await import(pipeline)
const views = new WeakMap<object, {filter?: View}>()
function installView(ctx: Context, scope: ScopeKey, tools: CurrentTools, filter: View) {
  if (!current) throw Error('当前宿主缺少工具注册表')
  let state = views.get(scope)
  if (!state) {
    const registry = new current.NativeToolRegistry()
    const all = registry.getAll.bind(registry)
    const selected: {filter?: View} = { filter }
    // Preserve dispatch through the registry and the Host guard chain. Only
    // project model-facing entries, including live changes to access and tools.
    registry.getAll = key => {
      const definitions = all(key)
      return selected.filter ? selected.filter(definitions) : definitions
    }
    // A model step can only execute the identical entry it declared. Keep
    // schema projections stable while allowing live, guarded nested lookups.
    const get = registry.get.bind(registry)
    registry.get = (name, key) => {
      const actual = get(name, key)
      if (!actual || !selected.filter) return actual
      return registry.getAll(key).find(tool => tool.name === name) ?? actual
    }
    tools.setRoot(registry)
    views.set(scope, state = selected)
    ctx.effect(() => () => { views.delete(scope) })
  }
  state.filter = filter
  return () => { if (state.filter === filter) delete state.filter }
}

export function toolDefinitions(tools: ToolRuntime, agent: Agent) {
  return typeof tools.definitions === 'function' ? tools.definitions(agent)
    : (tools as unknown as CurrentTools).getAll(agent)
}
export function toolSchemas(tools: ToolRuntime, agent: Agent, set?: Parameters<ToolRuntime['schemas']>[1]) {
  return typeof tools.schemas === 'function' ? tools.schemas(agent, set)
    : toolDefinitions(tools, agent).map(tool => projectToolSchema(tool, true))
}


// DSH 0.2.2-rc.1 has no public read accessor for the selected executor. Keep
// this version-pinned adapter in one place; never mutate host registry records.
// Restoration resolves the inherited provider again, so unloading it fails closed.
type ExecutorRegistry = {selectExecutor(scope?: ScopeKey): ToolExecutor}
const presentations = new WeakMap<object, {active?: ToolExecutor}>()
export function nativePresentation(ctx: Context, filter: (tools: readonly ToolDefinition[]) => readonly ToolDefinition[] = tools => tools): () => void {
  const tools = ctx.tools as ToolRuntime & {presentAs?: (mode: 'native') => () => void}
  if (typeof tools.presentAs === 'function') return tools.presentAs('native')
  const scope=scopeOf(ctx)
  if (!scope) throw new Error('伙伴工具展示需要独立 Agent 作用域')
  if ('setRoot' in tools) return installView(ctx, scope, tools as unknown as CurrentTools, filter)
  if (!legacy) throw Error('当前宿主缺少原生工具执行器')
  let state=presentations.get(scope)
  if(!state){
    const registry=tools as unknown as ExecutorRegistry
    if(typeof registry.selectExecutor!=='function')throw new Error('当前宿主缺少已验证的执行器选择接口')
    state={};const selected=state
    const inherited=()=>registry.selectExecutor(scopeChainOf(scope)[1])
    let inheritedSections: ToolExecutor['sections']=[]
    try {inheritedSections=inherited().sections??[]}catch { /* A native-only child may provide the first executor. */ }
    const sections=inheritedSections.map(section=>({...section,text:(definitions:readonly ToolDefinition[])=>{
      if(selected.active)return ''
      const current=inherited().sections?.find(item=>item.name===section.name)
      return typeof current?.text==='function'?current.text(definitions):current?.text??''
    }}))
    tools.setExecutor({sections,describe: definitions=>(selected.active??inherited()).describe(definitions),execute: input=>(selected.active??inherited()).execute(input)})
    presentations.set(scope,state)
    ctx.effect(()=>()=>{presentations.delete(scope)})
  }
  const native=new legacy.NativeToolExecutor(ctx)
  const executor:ToolExecutor={describe: definitions=>native.describe(filter(definitions)),execute: input=>native.execute(input)}
  state.active=executor
  return ()=>{if(state.active===executor)delete state.active}
}
