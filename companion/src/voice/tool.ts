import { scopedTool, type ToolAccess } from '../scoped-tool.js'
import { toolNames } from '../tools/names.js'
import type { VoiceTurn } from './turn.js'

type Scope={voice:VoiceTurn;signal:AbortSignal;guard:()=>void}
export const voiceGuidance='对方想听语音时，用 '+toolNames.voice+' 的 status 查看当前渠道，启用后优先用 speak 直接说出答复。默认沿用已设音色，只填要说的话，省去表情和动作旁白。确认送达后不重复发文字。未启用时保留原渠道的文字或原生语音流程。'
export function voiceTool(access:ToolAccess<Scope>) {
  return scopedTool(access,{
    name:toolNames.voice,title:'语音回复',output:'object',
    denied:'请在当前授权的 QQ 或微信来信中使用语音回复。',
    description:'只向当前聊天对象发送语音。对方要求语音时，status 查看服务；启用后 speak 用你自己的语气填写 text，QQ 发送语音条，微信发送音频附件。本人私聊可用 send_file 发送当前同伴目录内的 WAV/MP3，最多 10 MB，不要求启用合成。默认确认后结束本轮；需继续试听或补充时设 continueTurn=true，不要把已说的内容重复发文字。结果不明禁止重发。',
    guidance:voiceGuidance,handoff:'查看语音服务或用语音回复',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['status','speak','send_file']},
      text:{type:'string',minLength:1,maxLength:2000},voice:{type:'string',maxLength:200},
      path:{type:'string',minLength:1,maxLength:4096},continueTurn:{type:'boolean'},
    }},
    async execute({voice,signal,guard},args,exec) {
      try {return await voice.invoke(args,AbortSignal.any([exec.signal,signal]),guard)}
      catch(error) {
        if (!voice.unknown) throw error
        // Stop the native and PTC loops. A missing receipt is never a
        // reason to ask the model to send text or try a second recording.
        exec.concludeTurn()
        return {status:'unknown',retry:false}
      }
    },
  })
}
