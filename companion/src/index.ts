import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

export const name = 'dsh-companions'
export const inject = ['workspaceRegistry']

export interface Config {
  workspacePath: string
}

/** Register the shared native workspace used for the independent companion sessions. */
export function apply(ctx: Context, config: Config): void {
  const workspacePath = resolve(config.workspacePath)
  const host = ctx as Context & { workspaceRegistry: WorkspaceRegistry }
  ctx.effect(async () => {
    await mkdir(workspacePath, { recursive: true, mode: 0o700 })
    await host.workspaceRegistry.create(workspacePath, '相伴')
    return () => {}
  }, 'dsh-companions.workspace')
}
