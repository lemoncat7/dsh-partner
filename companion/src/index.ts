import { mkdir } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WebServer } from './http.js'
import { AnimaRuntime } from './anima-runtime.js'
import { registerCompanionSessions } from './tools/sessions.js'
import { cleanupStack } from './cleanup.js'
import { registerRooms } from './room-runtime.js'
import { registerCare } from './care-runtime.js'
import { localPortraits } from './portrait-library.js'
import { Roster } from './roster.js'
import { AttentionRuntime } from './attention-runtime.js'
import { registerRoster } from './roster-api.js'

export const name = 'dsh-companions'
export const inject = ['workspaceRegistry']

export interface Config {
  workspacePath: string
  statePath?: string
  animaRoot?: string
}

export function apply(ctx: Context, config: Config): void {
  const workspacePath = resolve(config.workspacePath)
  const statePath = config.statePath ?? resolve(workspacePath, '.companions', 'roster.sqlite')
  const workspace = mkdir(workspacePath, { recursive: true, mode: 0o700 }).then(() =>
    ctx.workspaceRegistry.create(workspacePath, '同伴')
  ).then(async registered => {
    // Preserve a user-chosen title and all existing session IDs.
    if (registered.title === '相伴') await registered.setTitle('同伴')
    return registered
  })
  ctx.effect(async () => {
    await workspace
    return () => {}
  })
  ctx.inject(['webServer', 'sessionController', 'connection', 'systemPrompt'], (scoped) => {
    scoped.effect(async () => {
      const registered = await workspace
      await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
      const portraits = await localPortraits(workspacePath)
      const store = new Roster(statePath)
      const standard=basename(workspacePath)==='dsh-companions'
      const engineRoot=config.animaRoot || (standard?resolve(workspacePath,'../companions-anima'):undefined)
      const attentionRoot=standard?resolve(workspacePath,'../companions-attention'):resolve(dirname(statePath),'attention')
      // Once registered, the roster API closes the database only after
      // pending conversation opens have finished. Clean up partial starts
      // in the same order as a regular hot unload.
      let closeRoster:()=>void=()=>store.close()
      const cleanup=cleanupStack(message=>scoped.logger?.warn(message))
      cleanup.add(()=>closeRoster())
      try {
        const engine=engineRoot?await AnimaRuntime.load(resolve(engineRoot),store.database):undefined
        if (engine) cleanup.add(()=>engine.close())
        const roster=registerRoster(scoped,scoped.get('webServer') as WebServer,store,registered,portraits,engine,
          new AttentionRuntime(attentionRoot))
        closeRoster=roster
        cleanup.add(registerCompanionSessions(scoped,registered,store,roster.channels,engine,{bilibili:roster.bilibili}))
        cleanup.add(registerRooms(scoped,registered,sid=>store.rooms.resolve(sid),store.publicGuidance))
        cleanup.add(registerCare(scoped,store))
        return cleanup.close
      } catch (error) {
        cleanup.close()
        throw error
      }
    })
  })
}
