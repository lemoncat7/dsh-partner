import type { Context } from '@deepseek-ai/cordis'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { Channels } from '../channels.js'
import type { Roster } from '../roster.js'
import type { AnimaRuntime } from '../anima-runtime.js'
import { registerIdentity } from '../identity.js'
import { registerWork, type WorkServices } from '../turn-work.js'
import { SessionTools } from '../scoped-tool.js'
import { cleanupStack } from '../cleanup.js'

// Both owners contribute their lookups before the host receives any tools.
// The registry closes before the per-turn state backing its grants.
export function registerCompanionSessions(ctx:Context,workspace:Workspace,store:Roster,
    channels?:Pick<Channels,'snowluma'>,engine?:AnimaRuntime,services?:WorkServices) {
  const tools=new SessionTools()
  const cleanup=cleanupStack(message=>ctx.logger?.warn(message))
  try {
    cleanup.add(registerWork(ctx,workspace.id,store,channels,tools,services))
    cleanup.add(registerIdentity(ctx,workspace,store,engine,tools))
    cleanup.add(tools.mount(ctx))
    return cleanup.close
  } catch(error) {
    cleanup.close()
    throw error
  }
}
