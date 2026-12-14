import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { dispatchTool } from '../lib/compat/tool-dispatch.js'
import { nativePresentation, toolSchemas } from '../lib/compat/native-presentation.js'

test('0.3 nested dispatch preserves the enclosing host, cancellation and live denials', { skip: !ToolRuntime.prototype.setRoot }, async t => {
  const { Session } = await import('@deepseek-ai/dsh-session-store')
  const { checkSessionLog } = await import('@deepseek-ai/dsh-session')
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  const root = new Context()
  const data = new ArraySessionData(checkSessionLog('partner-guard', undefined, [], undefined, 'snapshot'), new SessionDataService(root))
  const agent = {session: Session.fromData(data, {mode:'create'}), options:{}}
  root.provide('systemPrompt', {tools:()=>()=>{}})
  new ToolRuntime(root)
  const scope = createScope(root,agent)
  t.after(()=>scope.dispose())
  agent.ctx = scope.ctx
  const tools = agent.ctx.tools
  const outer = {token:{},host:undefined}
  let calls = 0
  const unregister = tools.register({
    name:'read',description:'fixture',parameters:{type:'object'},
    output:{schema:{type:'object'},render:()=>[]},
    async execute(_, exec) {
      assert.equal(exec.parent.token, outer.token)
      assert.equal(exec.parent.host, outer.host)
      calls++
      return {}
    },
  })
  const stop = nativePresentation(agent.ctx)
  assert.deepEqual(toolSchemas(tools, agent).map(x=>x.name),['read'])
  const invoke = signal=>dispatchTool(tools,{callId:'lookup',name:'read',arguments:{},agent,signal},outer)
  const signal=new AbortController().signal
  assert.equal((await invoke(signal)).isError,false)
  const remove = tools.guard(()=>'denied')
  assert.equal((await invoke(signal)).isError,true)
  remove()
  assert.equal((await invoke(AbortSignal.abort())).isError,true)
  unregister()
  assert.equal((await invoke(signal)).isError,true)
  assert.equal(calls,1)
  stop()
})
