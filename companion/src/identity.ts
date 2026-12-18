import { randomUUID } from 'node:crypto'
import { nativeContext, relationshipGuidance, type NativeTurn } from './anima-reflection.js'
import type { AnimaRuntime } from './anima-runtime.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { SessionTools } from './scoped-tool.js'
import { reflectionTool, type ReflectionInput } from './tools/reflection.js'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { httpError } from './http.js'
import { normalizeWakeAliases } from './room-mention.js'
import type { Entry } from './shared-state.js'
import type { Roster } from './roster.js'
import { canStoreExchange, safeInput } from './memory.js'
import type { BrainResult } from './mind.js'
import { currentCue, reportedInput } from './attunement.js'
import { registerTurnObserver } from './turn-observer.js'
import { stickerStream } from './qq-expression.js'
import { hostLlm } from './host-llm.js'
import { currentToolCatalog } from './model-system.js'
import { deliveryPersonas, turnOutputs, turnPersonas, workRoutes } from './work-route.js'
import { taskContext, spokenHistory } from './conversation-input.js'
import { habitRequest } from './habits.js'
import { localReplyStyle } from './reply-style.js'
import { conversationTime, lastMainExchange, messageTimes } from './conversation-time.js'

const fields = [
  ['roleText', '人物设定', 48000],
  ['drive', '角色动机', 3000],
  ['voice', '说话方式', 1500],
  ['address', '如何称呼用户', 40],
  ['initialRelation', '与当前用户的关系', 12000],
  ['chatStyle', '聊天偏好', 2000],
  ['boundary', '相处约定', 1000],
  ['instructions', '行为准则', 12000],
] as const
// Preserve old greetings for round trips, but never inject them. A group
// description is opt-in and must not override a private persona either.
const storedFields = [...fields, ['greeting','旧问候',1000], ['groupPersona','群聊人设',400]] as const
const switches = ['enabled','narration','segmentedReplies','stickersEnabled','shortVoiceReplies','forceBackground','chatStyleEnabled'] as const
const lengths = { adaptive: '', short: '日常对话优先短句', balanced: '日常对话自然简洁', rich: '适合时展开细节' }
export interface Lore { title: string; keywords: string[]; content: string; enabled: boolean }
type Identity = Partial<Record<(typeof storedFields)[number][0], string> & Record<typeof switches[number], boolean>> &
  { length?: keyof typeof lengths; lore?: Lore[]; wakeAliases?: string[] }

function field(value: unknown, label: string, limit: number) {
  if (typeof value !== 'string' || value.length > limit) throw httpError(400, label + '应为不超过 ' + limit + ' 字的文本。')
  return value.trim()
}
export function identityFields(input: Record<string, unknown>): Identity {
  const result: Identity = {}
  for (const key of switches) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw httpError(400, '角色设定开关无效。')
    result[key] = value
  }
  for (const [key, label, limit] of storedFields) {
    if (input[key] !== undefined) result[key] = field(input[key], label, limit)
  }
  if (input.wakeAliases !== undefined) {
    try { result.wakeAliases = normalizeWakeAliases(input.wakeAliases) }
    catch (error) { throw httpError(400, error instanceof Error ? error.message : '唤醒外号无效。') }
  }
  if (input.length !== undefined) {
    if (typeof input.length !== 'string' || !Object.hasOwn(lengths, input.length)) throw httpError(400, '回复长度无效。')
    result.length = input.length as keyof typeof lengths
  }
  if (input.lore !== undefined) {
    if (!Array.isArray(input.lore) || input.lore.length > 40) throw httpError(400, '最多 40 条背景设定。')
    result.lore = input.lore.map(item => {
      if (!item || !Array.isArray(item.keywords) || item.keywords.length > 8 ||
          (item.enabled !== undefined && typeof item.enabled !== 'boolean')) throw httpError(400, '背景设定需要 1 至 8 个关键词。')
      const title = field(item.title, '标题', 100)
      const content = field(item.content, '背景设定', 2000)
      const keywords = [...new Set<string>(item.keywords.map((v: unknown) => field(v, '关键词', 80)).filter(Boolean))]
      if (!title || !content || !keywords.length) throw httpError(400, '请补全背景设定的标题、关键词和内容。')
      return {title, keywords, content, enabled: item.enabled !== false}
    })
  }
  // Read the previously effective text once. Keep one source of truth so
  // clearing the field cannot silently restore another version later.
  const legacy = input.corePersona === undefined ? '' : field(input.corePersona, '人物设定', 2000)
  if (legacy) {
    result.roleText = legacy
    delete result.chatStyle
  }
  if (legacy || (input.documentFirst === true && result.roleText)) {
    delete result.drive
    delete result.voice
  }
  return result
}

const groups = { male: '男性', female: '女性', child: '儿童', boy: '男童', girl: '女童' }
export const segmentGuidance='分段回复仅影响渠道发送。按本意表达，一句话也可以。'
export function roleDescription(entry: Entry, identity: Identity = {}, withTools=true): string {
  if (identity.enabled === false) return ''
  const details = [
    '你是数字伙伴' + entry.name + '（' + groups[entry.group] + '）。遵循宿主规则和工具权限。关系仅限当前主会话，不授予权限。',
  ]
  if (!identity.roleText && entry.role && entry.role !== entry.name && entry.role !== '新伙伴') details.push('身份：' + entry.role)
  if (!identity.roleText && entry.bio) details.push('简介：' + entry.bio)
  for (const [key, label] of fields) {
    // The SDK applies the private preference once, independently of persona.
    if (key==='chatStyle') continue
    if (identity[key]) details.push(label + '：' + identity[key])
  }
  details.push('按人物的年纪、性格和习惯说话。关系设定只说明彼此的身份。实际经历看记录，任务进度看回执，完成和对方收到是两件事。')
  if (identity.length && lengths[identity.length]) details.push(lengths[identity.length] + '，以当前明确要求为准。')
  if (identity.segmentedReplies) details.push(segmentGuidance)
  if (withTools && identity.forceBackground!==false) details.push('生图直接调用 generate_image。前两次短工具调用在前台，第 3 次起和生图自动转后台。不要轮询、重复执行或自行宣布已启动。')
  if (withTools) details.push('用 generate_image 画你自己时（包括合影、续画和自由创作中你决定画自己时），在 referenceImages 中写 "companion:card" 表示使用你的卡面。其他人物、纯场景或要求不用参考图时不要写。用户的参考照只由系统按本轮明确要求提供。不要猜路径。若工具要求补齐 referenceImages，请保持顺序按提示重试。不要在回复中展示参考图路径。')
  if (identity.narration === false) details.push('避免动作和心理旁白。')
  if (identity.stickersEnabled || identity.shortVoiceReplies) {
    const media = [identity.stickersEnabled && '图片表情', identity.shortVoiceReplies && '简短语音'].filter(Boolean)
    details.push('表达偏好包括' + media.join('、') + '。只有当前用户明确需要且宿主提供相应功能时才使用，否则用文字，不能编造已发送或已收藏。')
  }
  if (withTools) details.push('只使用本伙伴在工作区内的 ./' + entry.id + '/ 存放个人资料。请勿查阅其他伙伴目录或插件内部数据库。')
  details.push('尊重对方当下的表达、更正和边界，不披露内部记录或分数。')
  return details.join('\n')
}

export function world(lore: Lore[], input: string) {
  if (!input || !lore.length) return ''
  const query = input.normalize('NFKC').toLowerCase()
  const lines: string[] = []
  let size = 0
  for (const entry of lore) {
    if (!entry.enabled || !entry.keywords.some(k => query.includes(k.normalize('NFKC').toLowerCase()))) continue
    if (size + entry.content.length > 4000) continue
    lines.push('角色背景 · ' + entry.title + '\n' + entry.content)
    size += entry.content.length
    if (lines.length === 4) break
  }
  return lines.join('\n')
}

type LiveFrame={spoken:ReturnType<typeof spokenHistory>;pending:boolean}
interface ActiveInput extends ReflectionInput {
  hostStarted?:boolean
  times?:ReadonlyMap<string,number>
  agent?:Agent
  qqStyle?:string
  localOnly?:boolean
  admitted?: boolean
  messageId?: string
  delivered?: boolean
  signal?: AbortSignal
  continuity?: ReturnType<Roster['nativeWindow']>
  outputDir?:string
  pending?: Promise<NativeTurn | undefined>
  completed?: boolean
}

export function registerIdentity(ctx: Context, workspace: Workspace, store: Roster, engine?: AnimaRuntime, shared?:SessionTools): () => void {
  const tools=shared??new SessionTools()
  const inputs = new Map<string, ActiveInput>()
  const linked = (id: string) => {
    const binding = store.binding(id)
    if (!binding || ctx.workspaceRegistry.archivedSessionIds.includes(id as SessionId)) return
    return ctx.workspaceRegistry.get(workspace.id)?.sessionIds.includes(id as SessionId) ? binding : undefined
  }
  const section = ctx.systemPrompt.section({
    name: 'companions-identity', order: -10, interpolate: false, text: '',
  })
  const saving = new Map<string,Promise<void>>()
  let stopped = false
  function valid(sid:string, turn:NativeTurn) {
    const binding = linked(sid)
    return !stopped && binding?.id===turn.id && binding.text===turn.persona &&
      binding.replyInstructions===turn.replyInstructions &&
      store.mindVersion(turn.id)===turn.profile.version
  }
  async function prepare(sid:string, active:ActiveInput) {
    // A following turn must see the previous receipt before reconciling notes.
    await saving.get(sid)
    const binding = linked(sid)
    if (inputs.get(sid)!==active || !engine?.enabled || !binding) return
    const profile = store.brainProfile(binding.id,active.text)
    if (!profile) return
    const result = await engine.prepare(binding.id, {
      request:randomUUID(), name:binding.name, persona:binding.chat.slice(0,16000),
      replyInstructions:binding.replyInstructions,
      input:active.text, policy:profile.policy, emotion:profile.emotion, notes:profile.notes,
    })
    return { ...result, profile, persona:binding.text,replyInstructions:binding.replyInstructions }
  }
  function instructions(sid: string, active: ActiveInput, task=false,frame?:LiveFrame) {
    const binding = linked(sid)
    if (!binding || inputs.get(sid)!==active) return ''
    const native = active.native && valid(sid,active.native) ? active.native : undefined
    // Only live, admitted model calls need a clock. A task can finish on a
    // different day, so it receives a fresh clock when the reply is composed.
    const now=Date.now()
    const zone=native?.profile.zone??binding.zone
    const at=frame?.spoken.pairs.at(-1)?.at
    const archived=native?.lastMainAt
    const previous=Math.max(at && at>0 && at<=now?at:0,lastMainExchange(native?.context,now)??0,
      archived && archived<=now?archived:0)
    const time=!task && conversationTime(zone,'main',previous,now)
    const attunement=active.request?.attunement as {intent?:string}|undefined
    const memory = native
      ? nativeContext(native,active.text,task,{
          currentDate:time?time.date:null,now,
          task,reaction:{mood:active.hint?.mood,intent:attunement?.intent},
          ...(frame && {background:frame.pending,history:frame.spoken.aligned}),
          reflected:!!active.request || !!active.hint,
        }) : store.context(binding.id,active.text)
    // A delayed task reply must not retain a revocable channel transcript.
    return [task?binding.chat:binding.text,!native?.guidance && localReplyStyle(binding.replyInstructions),
      world(binding.lore,active.text),memory,
      !task && active.continuity?.context(),!task && active.qqStyle,active.admitted && time && time.text].filter(Boolean).join('\n')
  }
  const enrich = ctx.on('system-prompt/assemble', async (_, context, next) => {
    const view = await next()
    const session = context.agent?.session
    if (!session || session.header?.origin==='subagent') return view
    const id = session.id
    const active = inputs.get(id)
    if (!active) return view
    // Only a local DSH owner turn may bridge a separately consented private window.
    const route=context.agent && workRoutes.get(context.agent)
    if (route) active.continuity=undefined
    if (route?.qqStyle && !route.group && !route.signal.aborted) active.qqStyle=route.qqStyle
    else delete active.qqStyle
    const outputDir=context.agent && turnOutputs.get(context.agent)?.outputDir
    if (outputDir) active.outputDir=outputDir
    const durable = 'session' in context && context.session !== undefined
    if (durable) {
      delete active.signal
      active.delivered=false
    }
    const block = view.sections.find(s=>s.name==='companions-identity')
    if (!block || view.sections.some(s=>'complete' in s && s.complete) || !linked(id)) {
      active.delivered=false
      return view
    }
    if (durable && context.session===session && context.agent && !active.times) {
      active.agent=context.agent
      active.times=await messageTimes(session).catch(()=>new Map<string,number>())
    }
    if (active.eligible && engine?.enabled) {
      active.pending ??= prepare(id, active).catch(()=>undefined)
      const native = await active.pending
      if (native && valid(id,native)) active.native=native
    }
    // In 0.3 an assembly with a Session appends changed sections permanently.
    // Keep the section empty there, including on the first step. The earlier
    // SDK and registry-only previews do not write the assembly to the log.
    if (!durable) block.text=instructions(id,active)
    else if (context.session===session && context.signal) active.signal=context.signal
    return view
  })
  function takePersona(id:string,signal:AbortSignal|undefined,task=false,frame?:LiveFrame) {
    const active=inputs.get(id)
    if (!active?.admitted || !active.signal || active.signal!==signal || active.signal.aborted) return ''
    const text=instructions(id,active,task,frame)
    if (text) active.delivered=true
    return text
  }
  turnPersonas.set(ctx,(id,signal)=>takePersona(id,signal,true))
  // This hook runs only inside the signed result turn. The preceding
  // exchange can still be committing after DSH releases its foreground slot.
  deliveryPersonas.set(ctx,async(sid,partner,input,signal)=>{
    await saving.get(sid)
    signal.throwIfAborted()
    const binding=linked(sid)
    if (stopped || binding?.id!==partner) return ''
    const profile=engine?.enabled && store.brainProfile(partner)
    const snapshot=profile && await engine?.deliveryContext?.(partner,binding.replyInstructions).catch(()=>undefined)
    signal.throwIfAborted()
    const current=linked(sid)
    if (stopped || current?.id!==partner || current.text!==binding.text ||
        current.replyInstructions!==binding.replyInstructions) return ''
    // Confirmed facts and habits come from the current, revocable projection.
    // An edit during the worker read invalidates only that read.
    const native=profile && snapshot && store.mindVersion(partner)===profile.version ? snapshot : undefined
    const state=native?.context
    const tone=profile && profile.emotion && state?.relationship_note
      ? ['Anima Brain · 当前状态，仅供把握语气，不披露内部字段和分数。',JSON.stringify(state),
         relationshipGuidance,profile.mood].filter(Boolean).join('\n') : undefined
    return [current.chat,native?.guidance || localReplyStyle(current.replyInstructions),
      world(current.lore,input),store.context(partner,input,tone)].filter(Boolean).join('\n')
  })
  const stream = ctx.on('llm/stream',function(options,next) {
    const id=options.sessionId
    if (!id || options.purpose!==undefined || !hostLlm()?.isAgentLoopRequest(options)) return next()
    const active=inputs.get(id)
    if (!active?.text) return next()
    const input=active.text
    const continuing=active.hostStarted?active.messageId:undefined
    const native=active.native && valid(id,active.native)?active.native:undefined
    const spoken=spokenHistory(options.messages,input,active.times,native?.context.recent,native?.profile.zone??linked(id)?.zone,Date.now(),continuing)
    const {pending,text:state}=taskContext(active.agent,options.messages,continuing)
    const persona=takePersona(id,options.signal,false,{spoken,pending})
    if (!persona) return next()
    // Preserve DSH's full tool registry, program mode, skill and attachment
    // context on every step. Only the signed outer call owns the session.
    active.hostStarted=true
    const {sessionId: _session, ...request}=options
    const handover=active.outputDir &&
      '历史交接和结果不代表新请求，不主动重做或补发。保留必要的正文和说明。用脚本或转换工具制作的成品保存在本轮目录 '+active.outputDir+'/（按需创建），用 present 指定成品；若无法使用 present，每个成品单独写一行 ATTACHMENT: 工作区相对路径。不要列原件、临时文件、参考图或旧文件。'
    const guidance=active.agent && tools.guidance(active.agent)
    const route=active.agent && workRoutes.get(active.agent)
    const collection=route?.collection && !route.signal.aborted && options.messages.some(m=>
      m.role==='user' && m.id===active.messageId && m.source?.kind==='user' &&
      'rpcId' in m.source && m.source.rpcId===route.requestId) ? route.collection : undefined
    const output=this.stream({...request,messages:currentToolCatalog(spoken.full()),
      system:[options.system,persona,state,handover,guidance,collection?.prompt()].filter(Boolean).join('\n')})
    return collection?stickerStream(output,undefined,collection,true):output
  })
  function abandon(active:ActiveInput) {
    void active.pending?.then(turn=>turn && engine?.finish(turn)).catch(()=>{})
  }
  const observer = registerTurnObserver<ActiveInput>(ctx, id => Boolean(linked(id)),
    (turn, active) => {
      const sid=turn.sessionId
      // A complete host prompt, or a missing signed model call, must not feed
      // an unrelated response back into the partner or an external window.
      if (active && (active.delivered===false || turn.reply.startsWith('【DSH 状态】'))) return abandon(active)
      if (!turn.channel && active?.continuity && active.text===turn.prompt && linked(sid))
        active.continuity.complete(turn.prompt,turn.reply)
      if (!engine?.enabled && !active?.pending) return store.complete(turn, active?.hint)
      if (!engine || !active?.pending) return
      const finish = async () => {
        const native = await active.pending
        if (!native) return
        if (!valid(sid,native) || active.text!==turn.prompt || !canStoreExchange(turn.reply)) {
          await engine.finish(native).catch(()=>{})
          return
        }
        // A rejected strategy or a transient instruction should not return as
        // evidence for future replies, even when the SDK retains the transcript.
        const privateOnly = active.localOnly || currentCue(turn.prompt).temporary || !!habitRequest(turn.prompt) ||
          !!native.context.reaction_feedback || reportedInput(turn.prompt)
        // An ordinary question can be part of the day's conversation even
        // though the SDK must not interpret it as a durable fact.
        const transient = privateOnly || !safeInput(turn.prompt)
        const journalAt = native.profile.policy==='automatic' && !privateOnly && Number.isSafeInteger(turn.at) && turn.at>0
          ? turn.at : undefined
        const receipt = await engine.finish(native,{reply:turn.reply,...active.request,transient,journalAt,
          ...(journalAt && turn.channel && {channel:turn.channel})}).catch(()=>undefined)
        if (valid(sid,native) && receipt && Array.isArray(receipt.facts)) {
          const result = {
            facts:receipt.facts, mood:receipt.mood, axes:receipt.axes, assessment:receipt.assessment,
            feedback:native.context.reaction_feedback,
          } as BrainResult
          store.complete(turn,active.hint,result)
        }
      }
      const task = finish().finally(()=>{ if (saving.get(sid)===task) saving.delete(sid) })
      saving.set(sid,task)
      return task
    },
    (id, prompt) => {
      store.interacting?.(id,Boolean(prompt))
      const prior = inputs.get(id)
      if (prior && !prior.completed) abandon(prior)
      if (prompt) {
        const permitted=canStoreExchange(prompt)
        const eligible = Boolean(engine?.enabled && permitted)
        const continuity=permitted?store.nativeWindow(id):undefined
        inputs.set(id,{continuity,text: !eligible && prompt.length>3000 ? '…'+prompt.slice(-3000) : prompt,eligible})
      } else inputs.delete(id)
    }, (id,shareable) => {
      const active = inputs.get(id)
      if (active && !shareable) {
        active.continuity=undefined
        active.localOnly=true
      }
      if (active) {
        active.completed=true
        // Confirmed speech was projected locally by the work router, so
        // there is no second model request to consume this assembly.
        if (active.agent && workRoutes.get(active.agent)?.voice?.transcript) active.delivered=true
      }
      return active
    }, abandon, (id,_prompt,messageId) => {
      const active=inputs.get(id)
      if (active) { active.admitted=true; active.messageId=messageId }
    })
  tools.add(reflectionTool(engine,valid,agent=>{
    const {session}=agent
    if (!session || session.header?.origin==='subagent') return
    const active=inputs.get(session.id)
    if (!active || (active.agent && active.agent!==agent)) return
    const binding=linked(session.id)
    if (!binding) return
    const allowed=store.capabilities(binding.id)
    if (engine?.enabled ? allowed.memory && active.eligible : allowed.emotion || allowed.memory)
      return {sid:session.id,active,allowed}
  }))
  const detach=shared?undefined:tools.mount(ctx)
  return () => { stopped=true; turnPersonas.delete(ctx); deliveryPersonas.delete(ctx); detach?.(); stream(); enrich(); observer(); inputs.clear(); section() }
}
