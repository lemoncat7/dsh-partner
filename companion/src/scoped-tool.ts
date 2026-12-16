import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

// DSH 0.3 scopes a registry's entries by Agent. Its single-argument register()
// ignores the older when callback, which would expose this tool to every chat.
export function registerScopedTool(tools: Context['tools'], tool: ToolDefinition, visible: (agent?: Agent) => boolean) {
  if (!tools) return
  type Registry = {
    include?: (source: {
      get(name: string, agent?: Agent): ToolDefinition | undefined
      getAll(agent?: Agent): ToolDefinition[]
    }) => () => void
  }
  const registry = tools as Registry
  if (typeof registry.include === 'function') return registry.include({
    get: (name, agent) => name === tool.name && visible(agent) ? tool : undefined,
    getAll: agent => visible(agent) ? [tool] : [],
  })
  return tools.register(tool, { when: ({agent}) => visible(agent) })
}
