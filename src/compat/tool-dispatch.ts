import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { ToolRuntime, ToolExecutionInput, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

/** Nested calls retain the original scope, host, cancellation and approval pipeline. */
export async function dispatchTool(runtime: ToolRuntime, input: ToolExecutionInput, outer?: ToolRunContext): Promise<ToolExecutionResult> {
  const registry = 'setRoot' in runtime
  if (!registry && typeof runtime.executable !== 'function') {
    return (runtime.execute as unknown as (input: ToolExecutionInput) => Promise<ToolExecutionResult>)(input)
  }
  const ctx = input.agent?.ctx ?? (runtime as unknown as {ctx: Context}).ctx
  if (!ctx) throw new Error('工具调用缺少 Agent 执行作用域')
  // DSH 0.3 execute() accepts a whole model batch. A nested capability
  // resolves through the active registry at both preparation and dispatch.
  type RegistryPipeline = new (context: Context, source: {get: ToolRuntime['get']}) => ToolExecutionPipeline
  const pipeline = registry
    ? new (ToolExecutionPipeline as unknown as RegistryPipeline)(ctx, {get: (name, agent) => runtime.get(name, agent)})
    : new ToolExecutionPipeline(ctx)
  const call = registry && outer
    ? { ...input, parent: {token: outer.token, host: (outer as ToolRunContext & {host?: unknown}).host} } as unknown as ToolExecutionInput
    : input
  const prepared = await pipeline.prepare(call)
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  return pipeline.complete(prepared.exec, outcome)
}
