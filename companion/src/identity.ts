import { randomUUID } from 'node:crypto'
import { nativeContext, nativeParameters, propose, validReflectionQuote, type NativeTurn } from './anima-reflection.js'
import type { AnimaRuntime } from './anima-runtime.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { registerScopedTool } from './scoped-tool.js'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import { httpError } from './http.js'
import { normalizeWakeAliases } from './room-mention.js'
import type { Entry } from './shared-state.js'
import type { Roster } from './roster.js'
import { moodLabels, type Mood } from './emotion.js'
import { canStoreExchange, kinds, safeInput, safePassage, type Kind } from './memory.js'
import type { BrainResult, Reflection } from './mind.js'
import { canReflectMood, currentCue, distress, reportedInput } from './attunement.js'
import { registerTurnObserver } from './turn-observer.js'
import { hostLlm } from './host-llm.js'
import { backgroundActive, turnOutputs, turnPersonas, workRoutes } from './work-route.js'
import { appreciation, conversational, firstText, greeting, recentTask, smallTalk, spokenHistory, withoutNotices } from './conversation-input.js'
import { habitRequest } from './habits.js'
import { conversationTime, historyTimes, lastMainExchange, replyTimes } from './conversation-time.js'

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
const switches = ['enabled','narration','segmentedReplies','stickersEnabled','shortVoiceReplies','forceBackground'] as const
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
    if (identity[key]) details.push(label + '：' + identity[key])
  }
  details.push('性格体现在你对眼前这件事的反应里。名字和关系以设定和本人更正为准。')
  details.push('角色设定描述性格、兴趣和想象。实际经历看记录，任务进度看回执，完成和对方收到是两件事。')
  if (identity.length && lengths[identity.length]) details.push(lengths[identity.length] + '，以当前明确要求为准。')
  if (identity.segmentedReplies) details.push(segmentGuidance)
  if (withTools && identity.forceBackground!==false) details.push('预计耗时的任务通过 companions_background 直接交给后台。普通短任务前台最多执行三次工具，生图和超出次数的调用由同伴接手。不要轮询、重复执行或自行宣布已启动。')
  if (withTools) details.push('用 generate_image 画你自己时（包括合影、续画和自由创作中你决定画自己时），在 referenceImages 中写 "companion:card" 表示使用你的卡面。其他人物、纯场景或要求不用参考图时不要写。用户的参考照只由系统按本轮明确要求提供。不要猜路径。若工具要求补齐 referenceImages，请保持顺序按提示重试。不要在回复中展示参考图路径。')
  if (identity.narration === false) details.push('避免动作和心理旁白。')
  if (identity.stickersEnabled || identity.shortVoiceReplies) {
    const media = [identity.stickersEnabled && '图片表情', identity.shortVoiceReplies && '简短语音'].filter(Boolean)
    details.push('表达偏好包括' + media.join('、') + '。只有当前用户明确需要且宿主提供相应功能时才使用，否则用文字，不能编造已发送或已收藏。')
  }
  if (withTools) details.push('只使用本伙伴在工作区内的 ./' + entry.id + '/ 存放个人资料。请勿查阅其他伙伴目录或插件内部数据库。')
  details.push('当下的明确要求、纠正和边界优先于旧印象和心情。拿不准就留余地，别替对方下结论。无需固定追问或建议，不播报分析、心情分数或改进计划。')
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

interface ActiveInput {
  hostStarted?:boolean
  times?:ReadonlyMap<string,number>
  agent?:Agent
  qqStyle?:string
  localOnly?:boolean
  admitted?: boolean
  delivered?: boolean
  signal?: AbortSignal
  continuity?: ReturnType<Roster['nativeWindow']>
  outputDir?:string
  text: string
  eligible: boolean
  pending?: Promise<NativeTurn | undefined>
  native?: NativeTurn
  request?: Record<string,unknown>
  hint?: Reflection
  completed?: boolean
}

export function registerIdentity(ctx: Context, workspace: Workspace, store: Roster, engine?: AnimaRuntime): () => void {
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
      input:active.text, policy:profile.policy, emotion:profile.emotion, notes:profile.notes,
    })
    return { ...result, profile, persona:binding.text }
  }
  function instructions(sid: string, active: ActiveInput, task=false,chat=false,spoken:ReturnType<typeof spokenHistory>['pairs']=[]) {
    const binding = linked(sid)
    if (!binding || inputs.get(sid)!==active) return ''
    const native = active.native && valid(sid,active.native) ? active.native : undefined
    // Only live, admitted model calls need a clock. A task can finish on a
    // different day, so it receives a fresh clock when the reply is composed.
    const now=Date.now()
    const zone=native?.profile.zone??binding.zone
    const at=spoken.at(-1)?.at
    const previous=at && at>0 && at<=now?at:lastMainExchange(native?.context,now)
    const time=!task && conversationTime(zone,'main',previous,now)
    const memory = native
      ? nativeContext(native,active.text,task || chat,{
          currentDate:time?time.date:null,now,
          ...(!task && active.admitted && active.agent && {background:backgroundActive(active.agent)}),
          hasRelationship:binding.hasRelationship,spoken,reflected:!!active.request || !!active.hint,
        }) : store.context(binding.id,active.text)
    // A delayed task reply must not retain a revocable channel transcript.
    return [task || chat?binding.chat:binding.text,world(binding.lore,active.text),memory,
      !task && active.continuity?.context(),!task && active.qqStyle,active.admitted && time && time.text,
      !native && time && historyTimes(zone,spoken,now)].filter(Boolean).join('\n')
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
      active.times=await replyTimes(session).catch(()=>new Map<string,number>())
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
  function takePersona(id:string,signal:AbortSignal|undefined,task=false,chat=false,spoken:ReturnType<typeof spokenHistory>['pairs']=[]) {
    const active=inputs.get(id)
    if (!active?.admitted || !active.signal || active.signal!==signal || active.signal.aborted) return ''
    const text=instructions(id,active,task,chat,spoken)
    if (text) active.delivered=true
    return text
  }
  turnPersonas.set(ctx,(id,signal)=>takePersona(id,signal,true))
  const stream = ctx.on('llm/stream',function(options,next) {
    const id=options.sessionId
    if (!id || options.purpose!==undefined || !hostLlm()?.isAgentLoopRequest(options)) return next()
    const active=inputs.get(id)
    if (!active?.text) return next()
    const input=active.text
    const first=!active.hostStarted && firstText(options.messages,input)
    const praise=appreciation(input)
    const state=recentTask(options.messages,praise)
    const casual=first && (greeting(input) || praise || distress.test(input))
    const native=active.native
    const assess=native && valid(id,native) && validReflectionQuote(input,input)
    const flexible=first && !casual && assess && conversational(input)
    const social=casual || flexible
    const spoken=spokenHistory(options.messages,input,active.times)
    const text=takePersona(id,options.signal,false,social,spoken.pairs)
    if (!text) return next()
    const host=()=>{
      options.signal?.throwIfAborted()
      if (inputs.get(id)!==active || (social && (!native || !valid(id,native))))
        throw Error('会话或角色设定已变更。')
      const persona=social?takePersona(id,options.signal,false,false,spoken.pairs):text
      if (!persona) throw Error('会话已变更。')
      // The original loop envelope is frozen. Do not copy the signed marker
      // or session ID to the nested request. All real tools stay with DSH.
      active.hostStarted=true
      const {sessionId: _session, ...request}=options
      const handover=active.outputDir &&
        '历史交接和结果不代表新请求，不主动重做或补发。保留必要的正文和说明。用脚本或转换工具制作的成品保存在本轮目录 '+active.outputDir+'/（按需创建），用 present 指定成品；若无法使用 present，每个成品单独写一行 ATTACHMENT: 工作区相对路径。不要列原件、临时文件、参考图或旧文件。'
      return this.stream({...request,messages:withoutNotices(request.messages),system:[options.system,persona,state,handover].filter(Boolean).join('\n')})
    }
    if (social) {
      const reaction=native && assess ? {
        emotion:native.profile.emotion,
        valid:()=>inputs.get(id)===active && active.signal===options.signal && valid(id,native),
        stage(data:Record<string,unknown>) {
          if (inputs.get(id)!==active || !valid(id,native) || options.signal?.aborted) return
          // Only the genuine current message can be cited. No relationship
          // deltas, memory proposals or model-authored cues in a short reply.
          try {
            const proposal=propose(data,input,input,native)
            active.hint=proposal.hint
            active.request=proposal.request
          } catch { /* A bad assessment must never replace the spoken answer. */ }
        },
      }:undefined
      return smallTalk(this,options,text,input,state,reaction,flexible?host:undefined,spoken.history)
    }
    return host()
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
      if (active) active.completed=true
      return active
    }, abandon, id => {
      const active=inputs.get(id)
      if (active) active.admitted=true
    })
  // Optional, step-scoped host tool. Proposals never write during a tool
  // call. Only the completed turn may accept them, after rechecking its quote.
  const reflection = ctx.inject(['tools'], scope => {
    function visible(agent?:Agent) {
      const session=agent?.session
      if (!session || session.header?.origin==='subagent' || !inputs.has(session.id)) return false
      const binding=linked(session.id)
      if (!binding) return false
      const allowed=store.capabilities(binding.id)
      if (engine?.enabled) return allowed.memory && !!inputs.get(session.id)?.eligible
      return allowed.emotion || allowed.memory
    }
    return registerScopedTool(scope.tools,{
      name: 'companions_reflect',
      description: engine?.enabled
        ? '按当前伙伴设定和本轮用户原话，提交一次简短意图和自身情绪。quote 必须逐字连续。没有依据的关系变化为零，拒绝、玩笑或纠正不代表关系受损。仅在明确要求记住或更新时给出 fact 和 key。不能记录凭据、临时任务、他人的话或虚构内容。'
        : '根据人物设定、彼此关系和当轮语境判断伙伴自己的反应。有明确依据时才记录明显的心情变化，或提出值得保留的用户原话。quote 必须是本轮用户原话中的连续短句。不要引用密码、他人、虚构、临时情绪或操作指令。mood 不照抄用户的情绪，不因玩笑、拒绝或纠正推断关系受损。kind 仅提出待用户确认的记忆。普通对话无需调用，不能修改好感度。每轮至多一次。',
      parameters: { type: 'object', additionalProperties: false, required: ['quote'], properties: {
        quote: {type:'string',minLength:engine?.enabled?1:3,maxLength:160}, mood: {type:'string',enum:Object.keys(moodLabels)},
        kind: {type:'string',enum:[...kinds]},
        ...(engine?.enabled && nativeParameters),
      } },
      output: { schema: {type:'string'}, render: (_args, value) => [{type:'text',text:String(value)}] },
      presentCall: () => ({card:'generic',title:'整理相处感受'}),
      async execute(raw, exec) {
        exec.signal.throwIfAborted()
        const session = exec.agent?.session
        const binding = session && linked(session.id)
        const active = session && inputs.get(session.id)
        if (!active || !binding || !visible(exec.agent)) throw Error('只能用于当前伙伴的主会话。')
        const data = raw as Record<string,unknown>
        const quote = data?.quote
        if (typeof quote !== 'string' || (active.native
          ? !active.eligible || !validReflectionQuote(active.text,quote)
          : !safeInput(active.text) || !safePassage(quote) || !active.text.includes(quote))) throw Error('需要本轮用户原话中的安全短句。')
        if (active.hint) return '本轮已有记录。'
        if (active.native && valid(session!.id,active.native)) {
          const proposal=propose(data,active.text,quote,active.native)
          active.hint=proposal.hint
          active.request=proposal.request
          return proposal.hint.kind ? '已暂存，待用户确认后才能使用。' : '已暂存，将在本轮回复完成后提交。'
        }
        if (engine?.enabled) throw Error('本轮未开启记录或资料已经变更。')
        const allowed = store.capabilities(binding.id)
        const hint: Reflection = { quote }
        const cue = currentCue(active.text)
        if (allowed.emotion && typeof data.mood === 'string' && Object.hasOwn(moodLabels,data.mood) && canReflectMood(cue, data.mood)) hint.mood = data.mood as Mood
        if (allowed.memory && !cue.temporary && kinds.includes(data.kind as Kind)) hint.kind = data.kind as Kind
        if (!hint.mood && !hint.kind) throw Error('请检查记录类型与当前开关。')
        active.hint = hint
        return '已暂存，本轮完成后处理。记忆提议须用户确认后才能引用。'
      },
    }, visible)
  })
  return () => { stopped=true; turnPersonas.delete(ctx); reflection?.dispose(); stream(); enrich(); observer(); inputs.clear(); section() }
}
