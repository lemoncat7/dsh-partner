import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'

export async function* confirmation(answer:Promise<string>, usage?:()=>TokenUsage|undefined):AsyncGenerator<StreamChunk> {
  const text=await answer
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  const tokens=usage?.()
  if (tokens) yield {type:'usage',usage:tokens}
  yield {type:'finish',reason:{kind:'stop'}}
}

export function combine(rows:TokenUsage[]):TokenUsage {
  const sum:TokenUsage={inputTokens:0,outputTokens:0}
  for (const u of rows) {
    for (const key of ['inputTokens','outputTokens','totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens'] as const)
      if (u[key]!==undefined) sum[key]=(sum[key]??0)+u[key]
  }
  if (rows.some(row=>row.totalTokens===undefined)) delete sum.totalTokens
  return sum
}
