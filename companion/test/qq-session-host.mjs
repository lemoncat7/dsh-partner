import assert from 'node:assert/strict'
import { sessionHost } from './session-host.mjs'

// Load the same SDK instance as the bundle under test. The DSH request
// marker belongs to its SDK, including when testing against an external host.
export async function qqSessionHost(host,workspace,tools=[]) {
  const {Context}=await host('cordis')
  const {agentEvents}=await host('dsh-agent')
  const {LlmRuntime,createUserMessage,createAssistantMessage,markAgentLoopRequest,BlockAssembler}=await host('dsh-llm')
  const ctx=new Context(),sessions=await sessionHost(ctx,host),model=await ctx.plugin(LlmRuntime)
  const agents=new Map(),titles=new Map(),submitted=[]
  const registry={archivedSessionIds:[],get:id=>id===workspace.id?workspace:undefined}
  ctx.provide('workspaceRegistry',registry)
  const selection={provider:'mock',model:'group'}
  const block=text=>({type:'text',text})
  // Simulate the controller's actual claim/commit ordering. Only the final
  // model boundary is stubbed. Use real session events and the host loop marker.
  async function runTurn(agent,message,signal){
    const {session}=agent
    const turn=++agent.turn
    agent.status='running'
    try{
      session.append('turn/start',{turn})
      agentEvents(ctx,agent).emit('agent/inbox/claimed',{turn,message})
      session.append('user/message',message,{surfaceOp:'append'})
      const result=new BlockAssembler()
      const earlier=createUserMessage({source:{kind:'user'},content:[block('历史中的本地草稿')]})
      const options=markAgentLoopRequest({sessionId:session.id,...selection,signal,
        messages:[earlier,message],system:'宿主指引',tools})
      for await(const chunk of ctx.llm.stream(options))result.push(chunk)
      const answer=createAssistantMessage({source:selection,content:result.blocks()})
      session.append('assistant/message',{turn,step:1,message:answer,stream:[]},{surfaceOp:'append'})
      session.append('turn/end',{turn,reason:{kind:'completed'}})
      return answer.content.map(b=>b.text).join('')
    }finally{agent.status='idle'}
  }
  const controller={
    async create({sessionId,workspaceId}){
      assert.equal(workspaceId,workspace.id)
      const session=await sessions.create(sessionId)
      agents.set(sessionId,{id:sessionId,session,status:'idle',turn:0,
        model:{current:()=>selection},inbox:{nextStep:[],nextTurn:[]},async whenIdle(){}})
      workspace.sessionIds.push(sessionId)
      return {sessionId}
    },
    async rename({sessionId,title}){titles.set(sessionId,title)},
    async resolveAgent(id){return {agent:agents.get(id)}},
    async prompt({sessionId,requestId,content,mode},signal){
      signal.throwIfAborted()
      assert.equal(mode,'queue')
      assert.ok(requestId)
      assert.ok(!submitted.includes(requestId))
      submitted.push(requestId)
      const message=createUserMessage({source:{kind:'user',rpcId:requestId},content})
      await runTurn(agents.get(sessionId),message,signal)
      return {accepted:true}
    },
  }
  ctx.provide('sessionController',controller)
  return {ctx,registry,controller,agents,titles,submitted,runTurn,
    async close(){await model.dispose();await sessions.dispose()}}
}
