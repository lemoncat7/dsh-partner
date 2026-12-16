import { mkdir } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WebServer } from './http.js'
import { AnimaRuntime } from './anima-runtime.js'
import { registerWork } from './turn-work.js'
import { registerIdentity } from './identity.js'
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
      const engineRoot = config.animaRoot || (basename(workspacePath)==='dsh-companions' ? resolve(workspacePath,'../companions-anima') : undefined)
      const engine = engineRoot ? await AnimaRuntime.load(resolve(engineRoot),store.database) : undefined
      let detachWork: (() => void) | undefined
      let detachIdentity: (() => void) | undefined
      let detachRooms: (() => void) | undefined
      let detachRoster: ReturnType<typeof registerRoster> | undefined
      let detachCare: (() => void) | undefined
      try {
        detachRoster = registerRoster(scoped, scoped.get('webServer') as WebServer, store, registered, portraits, engine,
          new AttentionRuntime(basename(workspacePath)==='dsh-companions' ? resolve(workspacePath,'../companions-attention') : resolve(dirname(statePath),'attention')))
        detachWork = registerWork(scoped, registered.id, store, detachRoster.channels)
        detachIdentity = registerIdentity(scoped, registered, store, engine)
        detachRooms = registerRooms(scoped,registered,sid=>store.rooms.resolve(sid),store.publicGuidance)
        detachCare = registerCare(scoped,store)
        return () => {
          detachCare?.()
          detachRooms?.()
          detachIdentity?.()
          detachWork?.()
          engine?.close()
          detachRoster?.()
        }
      } catch (error) {
        detachCare?.()
        detachRooms?.()
        detachIdentity?.()
        detachWork?.()
        engine?.close()
        if (detachRoster) detachRoster()
        else store.close()
        throw error
      }
    })
  })
}
