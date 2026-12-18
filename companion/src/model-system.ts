import type { GenerateOptions, SystemMessage } from '@deepseek-ai/dsh-llm'

// The rc.1 type surface predates DSH's per-block system attribution.
type Section={name:string;noticeIndex?:readonly number[]} & (
  {state:'active';order:number;contentIndex:number} | {state:'retired';contentIndex?:never}
)
type Source=SystemMessage['source'] & {sections:readonly Section[];reset?:true;complete?:true}

function attribution({source,content}:SystemMessage) {
  const meta=source as Source
  if(meta?.kind!=='system-prompt' || !Array.isArray(meta.sections) || !Array.isArray(content) ||
      (meta.reset!==undefined && meta.reset!==true) || (meta.complete!==undefined && meta.complete!==true))return
  for(const b of content)if(b?.type!=='text' || typeof b.text!=='string')return
  const names=new Set<string>(),used=new Set<number>()
  const claim=(i:number)=>{
    if(!Number.isSafeInteger(i) || i<0 || i>=content.length || used.has(i))return false
    used.add(i)
    return true
  }
  for(const s of meta.sections){
    if(!s || typeof s.name!=='string' || !s.name || names.has(s.name))return
    names.add(s.name)
    if(s.state==='active'){
      if(!Number.isFinite(s.order) || !claim(s.contentIndex))return
    }else if(s.state!=='retired' || s.contentIndex!==undefined)return
    if(s.noticeIndex!==undefined && !Array.isArray(s.noticeIndex))return
    for(const i of s.noticeIndex??[])if(!claim(i))return
  }
  return meta
}

function withoutSdk(message:SystemMessage,meta:Source,sdk:Section & {state:'active'}) {
  const removed=new Set([sdk.contentIndex,...sdk.noticeIndex??[]])
  const positions:number[]=[],content:SystemMessage['content'][number][]=[]
  for(const [i,block] of message.content.entries()){
    if(removed.has(i))continue
    positions[i]=content.length
    content.push(block)
  }
  const sections=meta.sections.filter(s=>s!==sdk).map(s=>{
    const notices=s.noticeIndex?{noticeIndex:s.noticeIndex.map(i=>positions[i]!)}:{}
    return s.state==='active'?{...s,...notices,contentIndex:positions[s.contentIndex]!}:{...s,...notices}
  })
  if(!content.length && !meta.reset && !sections.length)return
  return {...message,content,source:{...meta,sections}}
}

// Project the current tool catalogue only for inference. DSH keeps a full
// SDK at every registry change. Leave the durable transcript, tool results,
// skills and all non-SDK instructions in their original order.
export function currentToolCatalog(messages:GenerateOptions['messages']) {
  const result:GenerateOptions['messages']=[]
  let replaced=false
  for(let i=messages.length-1;i>=0;i--){
    const message=messages[i]!
    if(message.role!=='system'){
      result.push(message)
      continue
    }
    const meta=attribution(message)
    const sdk=meta?.sections.find(s=>s.name==='tools:sdk')
    if(replaced && meta && !meta.complete && sdk?.state==='active'){
      const kept=withoutSdk(message,meta,sdk)
      if(kept)result.push(kept)
    }else result.push(message)
    // Legacy and malformed messages break the chain of proven replacements.
    replaced=!!meta && !!(replaced || sdk || meta.reset || meta.complete)
  }
  return result.reverse()
}

export function groupSystem(messages:GenerateOptions['messages']):SystemMessage[] {
  return currentToolCatalog(messages).filter(m=>m.role==='system')
}
