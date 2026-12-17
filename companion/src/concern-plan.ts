import type { Context } from '@deepseek-ai/cordis'
import type { AgentDefaultModelConfig } from '@deepseek-ai/dsh-agent-default-model'
import { boundedConcernCheckMinutes, MAX_CONCERN_CHECK_MINUTES, MIN_CONCERN_CHECK_MINUTES } from '../../src/concern-domain.js'
import { watchSources, type Watch } from './concerns.js'
import { changeText, type Inspection } from './activity.js'
import { localStamp } from './conversation-time.js'
import { modelText } from './model-text.js'

export type Schedule={minutes:number;plan:string}

// The source decides what changed. The scheduler only chooses when to look
// again. Never include file paths, external text, account info or a chat.
export async function planNext(ctx:Context,w:Watch,result:Inspection,zone:string,signal:AbortSignal):Promise<Schedule|undefined> {
  const selection=(ctx.get('agentDefaultModel') as AgentDefaultModelConfig|undefined)?.currentSelection()
  const llm=ctx.get('llm') as Context['llm']|undefined
  if (!selection?.provider || !selection.model || !llm) return
  const now=Date.now()
  const changed=!!changeText(w,result)
  const facts={
    当前时间:localStamp(zone,now),来源:watchSources[w.kind],
    本次:!w.result?'首次建立基准':changed?'发现变化':'无变化',
    连续无变化次数:changed || !w.result?0:(w.unchanged??0)+1,
    距上次成功分钟:w.lastSuccessAt?Math.round((now-w.lastSuccessAt)/60_000):undefined,
    上次连续失败次数:w.failures??0,置顶:!!w.pinned,
    范围:result.kind==='issues'?result.text:undefined,
  }
  const raw=await modelText(llm,{
    provider:selection.provider,model:selection.model,tools:[],maxTokens:650,
    system:'根据已核实的检查结果决定下次检查间隔。只返回 JSON {"nextCheckInMinutes":整数,"plan":"简短说明决策依据"}。'+
      '间隔范围 '+MIN_CONCERN_CHECK_MINUTES+' 至 '+MAX_CONCERN_CHECK_MINUTES+' 分钟。兼顾及时和低频。变化频繁或置顶可缩短，连续无变化逐渐放宽。'+
      '多个 GitHub 仓库共用匿名请求限额。仅给出一句中文依据，不编造变化、时间、用户偏好或通知结果。',
    messages:[{role:'user',content:[{type:'text',text:JSON.stringify(facts)}]}],
  },signal,512)
  const choice=JSON.parse(raw.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu,'$1'))
  const minutes=boundedConcernCheckMinutes(choice?.nextCheckInMinutes)
  if (minutes===undefined) return
  const reason=typeof choice.plan==='string'?choice.plan.trim():''
  return {minutes,plan:reason && reason.length<=96 && !/[\p{C}<>]|https?:|www\./iu.test(reason)?reason:'模型已根据本次结果安排下次检查。'}
}
