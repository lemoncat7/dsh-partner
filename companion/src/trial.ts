import type { Context } from '@deepseek-ai/cordis'
import { channelReply } from './channel-reply.js'
import { resolveCall } from './channel-follow.js'
import { httpError } from './http.js'
import { replyInstructions, responseStyleGuide } from './reply-style.js'
import { identityFields } from './identity.js'
import { groupCheck } from './memory.js'
import type { Entry } from './shared-state.js'

// Only an opted-in private preview can read the projected style rules.
// The tester never receives a session, raw notes, a journal or a tool handle.
export function createTrial(ctx:Context,guidance?:(instructions?:string)=>Promise<string>,
  habits?:(id:string)=>unknown[]) {
  let busy=false
  return async (request:Record<string,unknown>, signal:AbortSignal)=>{
    signal.throwIfAborted()
    const {name,group,role,bio,audience,prompt,identity:raw}=request
    if(typeof name!=='string' || !name.trim() || name.length>20 ||
       !(group==='male'||group==='female'||group==='child'||group==='boy'||group==='girl') ||
       typeof role!=='string'||role.length>32 || typeof bio!=='string'||bio.length>180 ||
       !raw || typeof raw!=='object' || Array.isArray(raw) ||
       (audience!=='direct' && audience!=='group' && audience!=='ambient') ||
       typeof prompt!=='string' || !prompt.trim() || prompt.length>600)
      throw httpError(400,'请核对试聊设定，问题限 1 至 600 字。')
    const identity=identityFields(raw as Record<string,unknown>)
    const publicRoom=audience!=='direct'
    if(publicRoom && identity.groupPersona && !groupCheck(identity)(identity.groupPersona,'fact'))
      throw httpError(400,'群聊人设中请勿填写专属称呼、私人关系或敏感内容。')
    if(audience==='ambient' && !groupCheck(identity)(prompt,'fact'))
      throw httpError(400,'请使用适合公开的群聊发言试答。')
    if(busy)throw httpError(409,'正在生成上一条试聊回复，请稍后再试。')
    const entry:Entry={id:'new-trial',name:name.trim(),group,role,bio}
    // A paused role can still be auditioned in the isolated preview.
    const input={entry,identity:{...identity,enabled:true},prompt:prompt.trim(),notes:[],history:[]}
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(60_000)])
    busy=true
    try {
      const brainGuidance=guidance ? await guidance(publicRoom?undefined:replyInstructions(identity)) : ''
      deadline.throwIfAborted()
      const rules=!publicRoom && typeof request.habitsFor==='string' && habits?.(request.habitsFor)
      const tone=rules && rules.length ? responseStyleGuide+'\n'+JSON.stringify({response_style:rules}) : ''
      const named=audience==='group' && resolveCall(input.prompt,[entry],e=>
        identity.wakeAliases?{name:e.name,wakeAliases:identity.wakeAliases}:e)
      // A simulated bystander starts after local selection. Never accept an
      // external timeline, verified identity, emotional state or channel handle.
      const reply=await channelReply(ctx,{...input,trial:true,audience:publicRoom?'group':'direct',
        ...(brainGuidance&&{brainGuidance}),...(tone&&{tone}),
        ...(audience==='ambient' ? {
          group:{trigger:'ambient' as const,fromOwner:false,at:Date.now()},
          attention:{context:[],peer:'群友1',addressed:false,reason:'试聊'},
        } : named ? {group:{trigger:'name' as const}} : {})},deadline)
      deadline.throwIfAborted()
      return {reply}
    } catch {
      if(deadline.aborted) throw httpError(408,'试聊已停止或超时。')
      throw httpError(502,'未能得到适合当前场景的回复，请检查 DSH 默认模型或换句话再试。')
    } finally { busy=false }
  }
}
