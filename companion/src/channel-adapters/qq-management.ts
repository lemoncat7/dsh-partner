import { signature } from '../attention-profile.js'
import type { AttentionRuntime } from '../attention-runtime.js'
import { groupCharacter } from '../group-character.js'
import { httpError } from '../http.js'
import type { ChannelRuntime } from '../channel-runtime.js'
import type { Roster } from '../roster.js'

const modelOps=new Set(['download-attention','train-attention','reset-attention'])
const fields=new Set(['id','op','version','channel'])
type Fields=Record<string,unknown>
type QQContext={
  store:Roster
  model?:AttentionRuntime|undefined
  live:(id:string)=>ChannelRuntime|undefined
  removing:(id:string)=>boolean
  lifetime:AbortSignal
}
export class QQManagement {
  constructor(private readonly context:QQContext) {}
  private topics(id:string) {return groupCharacter(this.context.store.channelProfile(id).identity).interests}
  status(id:string) {
    const {model,store}=this.context
    if (model) return {...model.status(id),trained:store.attention.status(id,this.topics(id))}
  }
  // Return undefined only for operations handled by the connection service.
  // Model jobs can outlive the settings dialog but not this plugin instance.
  manage(id:string,body:Fields,signal:AbortSignal) {
    const {store,model,live,removing,lifetime}=this.context
    const {channel,op}=body
    if (op==='groups' || op==='voices' || op==='sticker-count') return this.directory(id,body,op,signal)
    if (typeof op!=='string' || (!modelOps.has(op) && op!=='qq-history' && op!=='retry-attention')) return
    if (channel!=='qq' || Object.keys(body).some(k=>!fields.has(k)))
      throw httpError(400,modelOps.has(op)?'请选择 QQ 群聊的本地模型。':'请选择当前 QQ 连接。')
    const current=()=>store.channels.get(id,'qq')
    const prior=current()
    if (modelOps.has(op) && !model) throw httpError(400,'请选择 QQ 群聊的本地模型。')
    if (removing(id) || (prior?.version??0)!==body.version) throw httpError(409,'请先核对已保存的 QQ 连接。')
    if (op==='qq-history' || op==='retry-attention') {
      if (!prior) throw httpError(409,'请先核对已保存的 QQ 连接。')
      if (op==='qq-history') return {items:store.channels.qqHistory(prior)}
      if (!model || !prior.enabled || prior.groupReplies===false || !prior.attentionGroups?.length ||
          live(id)?.state.status!=='running') throw httpError(409,'请先连接 QQ 并启用群聊上下文。')
      model.retry()
    } else if (model) {
      if (op==='reset-attention') {
        if (model.status(id).busy) throw httpError(409,'请等待本地模型任务完成。')
        store.attention.reset(id)
        model.forget(id)
      } else {
        const topics=this.topics(id)
        model.maintain(id,op==='train-attention'?'train':'download',topics,fit=>{
          lifetime.throwIfAborted()
          if (removing(id) || (current()?.version??0)!==body.version || signature(this.topics(id))!==signature(topics))
            throw Error('Role changed while training')
          store.attention.save(id,topics,fit)
        })
      }
    }
    return 'refresh' as const
  }
  private async directory(id:string,body:Fields,op:'groups'|'voices'|'sticker-count',signal:AbortSignal) {
    const voices=op==='voices'
    const group=voices && typeof body.groupId==='string'?body.groupId:undefined
    if (body.channel!=='qq' || typeof body.version!=='number' ||
        (voices && !group) || Object.keys(body).some(key=>!fields.has(key) && !(voices && key==='groupId')))
      throw httpError(400,'请从已启用的 QQ 连接选择群聊。')
    const runtime=this.context.live(id)
    const result=await runtime?.directory(body.version,signal,op,group).catch(()=>{
      if(op==='sticker-count')throw httpError(503,'无法读取收藏表情，请核对 QQ 连接和收藏表情权限。')
      throw httpError(503,voices?'无法读取音色，请确认来源群及 QQ 语音支持。':'无法读取群列表，请核对 QQ 登录状态，或手动填写群号。')
    })
    if (!result || this.context.live(id)!==runtime)
      throw httpError(409,'QQ 尚未连接或设置已更改，请刷新状态后再试。')
    return result
  }
}
