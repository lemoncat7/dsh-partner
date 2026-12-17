import { toolNames } from './tools/names.js'
import { taskState } from './task-state.js'
import type { GenerateOptions, LlmRuntime, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { moodLabels } from './emotion.js'
import { memoryRequest, nativeParameters } from './anima-reflection.js'
import { canStoreExchange } from './memory.js'
import { ConversationFailure, modelText } from './model-text.js'
import { combine, confirmation } from './model-stream.js'
import { channelLabel, isHostReminder } from './turn-observer.js'
import { expectsConcern } from './concern-tool.js'

// Only an entire, standalone greeting qualifies. A greeting followed by a
// question, an attachment or a command still uses the full conversation.
export function greeting(input:string) {
  return input.length<=48 &&
    /^(?:h[ae]l+o+|hi+|hey+|yo+|good\s+(?:morning|evening|afternoon)|你[好早]|您好|哈[喽啰罗囉]|嗨+|嘿+|(?:还)?在(?:[吗嘛么]|不在?)|早[安上]?好?|(?:中午|下午|晚上)好|晚安)[呀啊哇哦啦呢~!,.?，。…\s]*$/iu.test(input.normalize('NFKC').trim())
}

export function resendRequest(input:string) {
  const text=input.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.!?,~呀啊吧呢]+$/u,'')
  if (!text || text.length>50) return false
  const what='(?:(?:刚才|刚刚|上次|之前|上一|刚|上回)?(?:的)?(?:那|这|上)?(?:一)?(?:张|个|份|段|批)?(?:图片?|附件|照片|文件|原图|音频|视频|文档|压缩包|漫画|表格|报告|音乐)|刚才那张|上一张|刚才那个)'
  const repeat='(?:再|重(?:新)?|补|重新给我|再给我)发(?:送)?(?:给我)?(?:一遍|一下|一次|过来)?'
  return new RegExp('^(?:请|麻烦|你|帮我|给我|能不能|可以){0,3}(?:(?:把)?'+what+'(?:给我)?'+repeat+'|'+repeat+'(?:刚才那张|上一张|刚才那个|'+what+')?)(?:给我|过来|可以吗|吗)?$','u').test(text) ||
    new RegExp('^(?:我)?(?:还|也|怎么|这边)?(?:没有|没)(?:收到|看到|看见)'+what+'$|^'+what+'(?:我)?(?:还|也|怎么|这边)?(?:没有|没)(?:收到|看到|看见|发出来|发过来|显示出来)$','u').test(text) ||
    /^resend(?:the)?(?:last)?(?:image|attachment|file|photo)?$/iu.test(text)
}

export function requestedType(text:string) {
  if (/图片?|照片|漫画|张|image|photo/iu.test(text)) return '图片'
  if (/音频|音乐/u.test(text)) return '音频'
  if (/视频/u.test(text)) return '视频'
  if (/压缩包/u.test(text)) return '压缩包'
  if (/文档|报告|表格/u.test(text)) return '文档'
}

// DSH projects a plugin notice as user content. Some adapters concatenate it
// with the very next owner message. Never put a delivery instruction, link
// or a previous private-channel transcript in the user's mouth.
export function withoutNotices(messages:GenerateOptions['messages']) {
  return messages.filter(m=>m.role!=='user' || m.source?.kind!=='plugin:@lemoncat7/dsh-companions' ||
    m.source.form!=='notice')
}

export function activityNotice(m:GenerateOptions['messages'][number]) {
  const source=m.role==='user' && m.source
  return !!source && source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice' &&
    !('principal' in source) && !('rpcId' in source) && !('taskOrigin' in source) &&
    !source.qqPrivate && !!m.id?.startsWith('companions-activity-')
}

// Bounded scan of the existing model projection. No additional history reads.
// Stop at a different speaker, a new operation or a different channel.
export function recentTask(messages:GenerateOptions['messages'],immediate=false) {
  let current=false,channel:ReturnType<typeof channelLabel>,turns=0
  let state:string|undefined,origin:string|undefined
  let answered=false
  for (let i=messages.length-1;i>=0 && i>=messages.length-96;i--) {
    const message=messages[i]!
    if (message.role==='assistant' && !state) {
      if (message.content.some(b=>b.type==='tool-call' && b.name!==toolNames.reflect)) return
      if (message.content.some(b=>b.type==='text' && b.text.trim())) answered=true
    }
    if (message.role!=='user') continue
    const source=message.source
    if (!source || ('principal' in source && source.principal?.kind!=='owner')) return
    if (activityNotice(message) || isHostReminder(source) || source.kind==='ptc-mode') continue
    if (source.kind==='user') {
      const platform=channelLabel(source)
      if (!current) {
        current=true
        channel=platform
        continue
      }
      if (platform!==channel || ++turns>6) return
      if (state && (!origin || message.id===origin))
        return '同伴任务近况 · '+state+'。这是此前那次委托的结果，优先于接手时的承诺。不能推断对方已经收到，不能把已结束的事说成还在进行。只接当前的话，不自行重做或补发。'
      if (!state && (immediate || turns>=3)) return
      answered=false
    } else if (source.kind==='plugin:@lemoncat7/dsh-companions' && source.form==='notice') {
      if (!current || state || 'principal' in source || source.qqPrivate || 'rpcId' in source ||
          message.content.length!==1 || message.content[0]?.type!=='text') return
      origin=source.taskOrigin
      if ('taskOrigin' in source && (!origin || typeof origin!=='string' || !answered)) return
      state=taskState(source.summary,message.content[0].text,!!origin)
      if (!state) return
    }
  }
}

export function appreciation(input:string) {
  return input.length<=32 && /^(?:6{3,}|[太真好]?厉害了?|好看|真棒|太棒了|牛[啊哇]?|真不错|好耶|喜欢|赞+|👍+)[啊哇呀哦啦呢~!,.，。…\s]*$/u.test(input.normalize('NFKC').trim())
}

// Carry only complete spoken exchanges in this same channel. No tool history,
// private notices, other speakers, file references or provider replay bytes.
export function spokenHistory(messages:GenerateOptions['messages'],input:string,times?:ReadonlyMap<string,number>) {
  const pairs:{prompt:string;reply:string;at?:number}[]=[]
  const history:GenerateOptions['messages']=[]
  let current=false,channel:ReturnType<typeof channelLabel>
  let answer:Extract<GenerateOptions['messages'][number],{role:'assistant'}>|undefined
  for (let i=messages.length-1;i>=Math.max(0,messages.length-24) && pairs.length<6;i--) {
    const m=messages[i]!
    if(m.role==='system' || registryUpdate(m)) continue
    if(m.role==='user' && (isHostReminder(m.source) ||
        (m.source?.kind==='ptc-mode' && !('principal' in m.source))))continue
    if (answer && m.role==='tool') {
      const prior=messages[i-1]
      if (prior?.role!=='assistant' || prior.source?.kind!=='model')break
      const parts=prior.content.filter(b=>b.type!=='reasoning')
      if (parts.length!==1 || parts[0]?.type!=='tool-call' || parts[0].name!==toolNames.reflect ||
          !m.toolCallId || parts[0].id!==m.toolCallId)break
      i--
      continue
    }
    if(m.role==='assistant' && current && !answer && m.source?.kind==='model' &&
       m.content.every(b=>b.type==='text' || b.type==='reasoning')) {
      answer=m
      continue
    }
    if(m.role!=='user'||m.source?.kind!=='user'||('principal' in m.source && m.source.principal?.kind!=='owner')||
        m.content.length!==1||m.content[0]?.type!=='text')break
    const prompt=m.content[0].text.trim()
    if(!current) {
      if(prompt!==input) break
      current=true
      channel=channelLabel(m.source)
      continue
    }
    if(!answer || channelLabel(m.source)!==channel)break
    const reply=answer.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim()
    if(![prompt,reply].every(t=>t.length<=600 && canStoreExchange(t) && !hidden.test(t)))break
    const {provider,model}=answer.source
    const at=times?.get(answer.id)
    pairs.unshift({prompt,reply,...(at!==undefined && {at})})
    history.unshift({role:'user',content:[{type:'text',text:prompt}]},
      {role:'assistant',id:answer.id,source:{kind:'model',provider,model},content:[{type:'text',text:reply}]})
    answer=undefined
  }
  return {history,pairs}
}
const hidden=/\[CQ:|ATTACHMENT:|!\[|\]\((?:<|file:|sandbox:)|\/(?:data|generated|volume\d+|tmp)\/|\.companion-references-|【DSH 状态】|companions_(?:reply|reflect|use_dsh)|(?:^|[\s,{])["']?(?:reply|assistant_reply|source_quote|intent|intensity|mood|appraisal|attunement)["']?\s*[:：=]/imu

type Messages=GenerateOptions['messages']
function registryUpdate(message:Messages[number]) {
  return message.role==='developer' && message.source.kind==='tool-registry' &&
    message.content.every(b=>b.type==='tool-addition' || b.type==='tool-removal')
}


// The fast path can only handle one newly admitted owner message. It must
// never consume a skill, a tool result, an attachment or an assistant step.
export function firstText(messages:Messages,input:string) {
  for (let i=messages.length-1;i>=0;i--) {
    const m=messages[i]!
    if (m.role==='system' || registryUpdate(m)) continue
    if (m.role!=='user') return false
    const source=m.source
    if (isHostReminder(source) || (source?.kind==='ptc-mode' && !('principal' in source))) continue
    return source?.kind==='user' && (!('principal' in source) || !!source.principal && typeof source.principal==='object' && 'kind' in source.principal && source.principal.kind==='owner') &&
      m.content.length===1 && m.content[0]?.type==='text' && m.content[0].text.trim()===input
  }
  return false
}

// Obvious tool requests go straight to DSH. An ambiguous message can still
// be handed back by the model, without creating a second user turn.
export function conversational(input:string) {
  if (!input || input.length>160 || hidden.test(input) || expectsConcern(input) || memoryRequest(input) || resendRequest(input)) return false
  const text=input.normalize('NFKC').replace(/[ \t]/gu,'')
  return !/[/@#`\\\n\r]|记住|记下|记忆|忘掉|撤回|帮我|查一下|查查|搜索|搜一下|天气|几点|闹钟|提醒|日程|定时|任务|工具|文件|附件|文档|代码|执行|运行|部署|生成|画[个一张幅完好下出]|给我画|图片|照片|合照|合影|自拍|视频|发给我|发我|重发|再发|继续|再来|再试|重试|下载|上传|链接|打开|关闭|删除|保存|上次那|刚才那|进度|做完|做好|完成了/u.test(text) &&
    !/\b(?:draw|generate|send|search|run|check|fetch|remind|schedule|remember|forget|retry|continue|deploy|create|file|image)\b/iu.test(input)
}

type System=Extract<Messages[number],{role:'system'}>
type Section={name:string;state:string;contentIndex?:number;noticeIndex?:readonly number[]}

// PTC's generated SDK and its run_code-only contract describe an executable
// registry. This one-shot request exposes only response forms. Preserve every
// other host instruction, including custom sections and complete overrides.
function conversationSystem(message:System) {
  const {source,content}=message
  const {sections,complete}=source as {sections?:readonly Section[];complete?:boolean}
  if (source.kind!=='system-prompt' || complete || !Array.isArray(sections)) return content
  const unused=new Set<number>()
  const used=new Set<number>()
  for (const section of sections as readonly Section[]) {
    if (!section || !['active','retired'].includes(section.state)) return content
    for (const i of section.noticeIndex??[]) used.add(i)
    if (section.state!=='active') continue
    const i=section.contentIndex
    if (i===undefined || !Number.isInteger(i) || content[i]?.type!=='text') return content
    if (section.name==='tools:sdk' || section.name==='tools:ptc-only') unused.add(i)
    else used.add(i)
  }
  return content.filter((_,i)=>!unused.has(i)||used.has(i))
}

type Reaction={emotion:boolean; valid?:()=>boolean; stage:(data:Record<string,unknown>)=>void}
type Native=()=>AsyncIterable<StreamChunk>
export async function* smallTalk(llm:LlmRuntime,options:GenerateOptions,persona:string,input:string,
    state?:string,reaction?:Reaction,native?:Native,history=spokenHistory(options.messages,input).history,
    actions?:string):AsyncGenerator<StreamChunk> {
  const {provider,model,reasoningEffort,signal}=options
  const messages:Messages=[]
  const host=[options.system]
  for (const m of options.messages) {
    if (m.role!=='system') continue
    const blocks=conversationSystem(m)
    if (blocks.every(b=>b.type==='text')) host.push(blocks.map(b=>b.text).join('\n'))
    else messages.push(m)
  }
  messages.push(...history,{role:'user',content:[{type:'text',text:input}]})
  const name='companions_reply'
  const route='companions_use_dsh'
  const tools:NonNullable<GenerateOptions['tools']>=[]
  const forms=new Map<string,(data:Record<string,unknown>)=>string>()
  let data:Record<string,unknown>|undefined,needsHost=false
  if (reaction) {
    tools.push({
      name,description:'只在 reply 里写实际要说的话。intent 是本轮的交流意图。'+(reaction.emotion?'mood 是角色自己的反应，普通交流强度可为零。':''),
      parameters:{type:'object',additionalProperties:false,
        required:reaction.emotion?['reply','intent','mood','intensity']:['reply','intent'],
        properties:{reply:{type:'string',maxLength:2000},intent:nativeParameters.intent,
          ...(reaction.emotion && {mood:{type:'string',enum:Object.keys(moodLabels)},intensity:nativeParameters.intensity})}},
    })
    forms.set(name,value=>{
      data=value
      return typeof value.reply==='string'?value.reply.trim():''
    })
  }
  if (native) {
    tools.push({name:route,description:'这句话需要实际操作、查证或查阅完整任务记录时，交给原会话处理。无需复述请求。',
      parameters:{type:'object',properties:{},additionalProperties:false}})
    forms.set(route,value=>{
      if (Object.keys(value).length) throw Error('请求转交时不能替换用户原话。')
      needsHost=true
      return ''
    })
  }
  let usage:TokenUsage|undefined
  const text=await modelText(llm,{
    provider,model,...(reasoningEffort!==undefined && {reasoningEffort}),messages,tools,maxTokens:1200,
    system:[...host,persona,state,
      '现在是日常交流。按你们的关系直接接眼前这句话。对方已经拒绝或转移话题时，放下之前的提议或玩笑。你自己说过的玩笑不构成新的性格设定。',
      native && '要采取行动、查证、更新资料或需要完整任务上下文时，只选 companions_use_dsh。这里不能执行操作或承诺已经执行。',
      native && actions && '本轮可交给原会话检查和处理的请求包括'+actions+'。需要这些操作时选择 companions_use_dsh，单纯聊起相关话题仍直接接话。',
      reaction && '聊天用 companions_reply 一次返回。若不支持这种返回方式，只输出说给对方的话。'
    ].filter(Boolean).join('\n'),
  },signal!,2000,u=>{usage=u},forms).catch(error=>{
    if (error instanceof ConversationFailure) return error.finish
    throw error
  })
  signal!.throwIfAborted()
  if (typeof text!=='string') {
    yield text
    return
  }
  if (reaction?.valid && !reaction.valid()) throw Error('会话或角色设定已变更。')
  if (needsHost && native) {
    // A routing decision never supplies input or authorizes work. The real
    // host loop retains its original tool registry, policy and user message.
    let counted=false
    for await (const part of native()) {
      if (usage && part.type==='usage') {
        counted=true
        yield {type:'usage',usage:combine([usage,part.usage])}
      } else {
        if (usage && !counted && part.type==='finish') yield {type:'usage',usage}
        yield part
      }
    }
    return
  }
  if (!text || text.length>2000 || hidden.test(text) || /^(?:```|\{|\[\s*\{)/u.test(text))
    throw Error('未获得独立的对话正文。')
  if(data && reaction) {
    const {intent,mood,intensity}=data
    reaction.stage({intent,...(reaction.emotion && Number.isInteger(intensity) && {mood,intensity})})
  }
  yield* confirmation(Promise.resolve(text),()=>usage)
}
