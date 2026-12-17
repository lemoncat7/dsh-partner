import type { Context } from '@deepseek-ai/cordis'
import { channelReply } from './channel-reply.js'
import { resolveCall } from './channel-follow.js'
import { httpError } from './http.js'
import { identityFields } from './identity.js'
import { groupCheck } from './memory.js'
import type { Entry } from './shared-state.js'

// The tester has no roster, credentials, channel, session or engine handle.
// It can only make a single, tool-free call against the host's default model.
export function createTrial(ctx:Context,guidance?:()=>Promise<string>) {
  let busy=false
  return async (request:Record<string,unknown>, signal:AbortSignal)=>{
    signal.throwIfAborted()
    const {name,group,role,bio,audience,prompt,identity:raw}=request
    if(typeof name!=='string' || !name.trim() || name.length>20 ||
       !(group==='male'||group==='female'||group==='child'||group==='boy'||group==='girl') ||
       typeof role!=='string'||role.length>32 || typeof bio!=='string'||bio.length>180 ||
       !raw || typeof raw!=='object' || Array.isArray(raw) ||
       (audience!=='direct' && audience!=='group') ||
       typeof prompt!=='string' || !prompt.trim() || prompt.length>600)
      throw httpError(400,'请核对试聊设定，问题限 1 至 600 字。')
    const identity=identityFields(raw as Record<string,unknown>)
    if(audience==='group' && identity.groupPersona && !groupCheck(identity)(identity.groupPersona,'fact'))
      throw httpError(400,'群聊人设中请勿填写专属称呼、私人关系或敏感内容。')
    if(busy)throw httpError(409,'正在生成上一条试聊回复，请稍后再试。')
    const entry:Entry={id:'new-trial',name:name.trim(),group,role,bio}
    // A paused role can still be auditioned in the isolated preview.
    const input={entry,identity:{...identity,enabled:true},prompt:prompt.trim(),notes:[],history:[]}
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(60_000)])
    busy=true
    try {
      const brainGuidance=audience==='group' && guidance?await guidance():''
      const named=audience==='group' && resolveCall(input.prompt,[entry],e=>
        identity.wakeAliases?{name:e.name,wakeAliases:identity.wakeAliases}:e)
      const reply=await channelReply(ctx,{...input,trial:true,audience,...(brainGuidance&&{brainGuidance}),
        ...(named && {group:{trigger:'name' as const}})},deadline)
      deadline.throwIfAborted()
      return {reply}
    } catch {
      if(deadline.aborted) throw httpError(408,'试聊已停止或超时。')
      throw httpError(502,'未能得到适合当前场景的回复，请检查 DSH 默认模型或换句话再试。')
    } finally { busy=false }
  }
}
