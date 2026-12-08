import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WebServer } from './http.js'
import { Roster } from './roster.js'
import { registerRoster } from './roster-api.js'

export const name = 'dsh-companions'
export const inject = ['workspaceRegistry']

export interface Config {
  workspacePath: string
  statePath?: string
}

export function apply(ctx: Context, config: Config): void {
  const workspacePath = resolve(config.workspacePath)
  const statePath = config.statePath ?? resolve(workspacePath, '.companions', 'roster.sqlite')
  const workspace = mkdir(workspacePath, { recursive: true, mode: 0o700 }).then(() =>
    ctx.workspaceRegistry.create(workspacePath, '相伴')
  )
  ctx.effect(async () => {
    await workspace
    return () => {}
  })
  ctx.inject(['webServer', 'sessionController', 'connection'], (scoped) => {
    scoped.effect(async () => {
      const registered = await workspace
      await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
      const store = new Roster(statePath)
      try {
        return registerRoster(scoped, scoped.get('webServer') as WebServer, store, registered)
      } catch (error) {
        store.close()
        throw error
      }
    })
  })
}
