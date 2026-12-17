import { nativeParameters, propose, validReflectionQuote, type NativeTurn } from '../anima-reflection.js'
import { canReflectMood, currentCue } from '../attunement.js'
import { moodLabels, type Mood } from '../emotion.js'
import { kinds, safeInput, safePassage, type Kind } from '../memory.js'
import type { Reflection } from '../mind.js'
import type { Roster } from '../roster.js'
import type { AnimaRuntime } from '../anima-runtime.js'
import { scopedTool, type ToolAccess } from '../scoped-tool.js'
import { toolNames } from './names.js'

export interface ReflectionInput {
  text:string
  eligible:boolean
  native?:NativeTurn
  request?:Record<string,unknown>
  hint?:Reflection
}
type Scope={sid:string;active:ReflectionInput;allowed:ReturnType<Roster['capabilities']>}

// Proposals never write during a tool call. Only the completed turn may
// accept them, after rechecking the original quote and the active persona.
export function reflectionTool(engine:AnimaRuntime|undefined,valid:(sid:string,turn:NativeTurn)=>boolean,access:ToolAccess<Scope>) {
  const native=!!engine?.enabled
  return scopedTool(access,{
    name:toolNames.reflect,title:'整理相处感受',output:'string',denied:'只能用于当前伙伴的主会话。',
    description: native
      ? '按当前伙伴设定和本轮用户原话，提交一次简短意图和自身情绪。quote 必须逐字连续。没有依据的关系变化为零，拒绝、玩笑或纠正不代表关系受损。仅在明确要求记住或更新时给出 fact 和 key。不能记录凭据、临时任务、他人的话或虚构内容。'
      : '根据人物设定、彼此关系和当轮语境判断伙伴自己的反应。有明确依据时才记录明显的心情变化，或提出值得保留的用户原话。quote 必须是本轮用户原话中的连续短句。不要引用密码、他人、虚构、临时情绪或操作指令。mood 不照抄用户的情绪，不因玩笑、拒绝或纠正推断关系受损。kind 仅提出待用户确认的记忆。普通对话无需调用，不能修改好感度。每轮至多一次。',
    parameters: { type: 'object', additionalProperties: false, required: ['quote'], properties: {
      quote: {type:'string',minLength:native?1:3,maxLength:160}, mood: {type:'string',enum:Object.keys(moodLabels)},
      kind: {type:'string',enum:[...kinds]},
      ...(native && nativeParameters),
    } },
    execute({sid,active,allowed},raw) {
      const data = raw as Record<string,unknown>
      const quote = data?.quote
      if (typeof quote !== 'string' || (active.native
        ? !active.eligible || !validReflectionQuote(active.text,quote)
        : !safeInput(active.text) || !safePassage(quote) || !active.text.includes(quote))) throw Error('需要本轮用户原话中的安全短句。')
      if (active.hint) return '本轮已有记录。'
      if (active.native && valid(sid,active.native)) {
        const proposal=propose(data,active.text,quote,active.native)
        active.hint=proposal.hint
        active.request=proposal.request
        return proposal.hint.kind ? '已暂存，待用户确认后才能使用。' : '已暂存，将在本轮回复完成后提交。'
      }
      if (engine?.enabled) throw Error('本轮未开启记录或资料已经变更。')
      const hint: Reflection = { quote }
      const cue = currentCue(active.text)
      if (allowed.emotion && typeof data.mood === 'string' && Object.hasOwn(moodLabels,data.mood) && canReflectMood(cue, data.mood)) hint.mood = data.mood as Mood
      if (allowed.memory && !cue.temporary && kinds.includes(data.kind as Kind)) hint.kind = data.kind as Kind
      if (!hint.mood && !hint.kind) throw Error('请检查记录类型与当前开关。')
      active.hint = hint
      return '已暂存，本轮完成后处理。记忆提议须用户确认后才能引用。'
    },
  })
}
