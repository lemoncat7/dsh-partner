import type { BrainContext } from './anima-runtime.js'
import { current, safeInput, suggest, type Note } from './memory.js'

// Only a complete, direct request counts. The SDK can label feedback on the
// previous reply even in a quotation. A label by itself is never a preference.
const patterns = {
  advice: [/^(?:不要|别|不用)(?:主动|老是|总是|再)?(?:给我|给|提|给我提)?建议$/u, '听我倾诉时，先听我说。等我主动问，再给建议。'],
  analysis: [/^(?:不要|别)(?:老是|总是|再)?分析我$/u, '聊心事时，少分析我的心理和动机。'],
  questions: [/^(?:(?:别|不要)(?:老是?|总是|一直|再)?(?:追问|问我|问|反问)|少追问)$/u, '少连续追问，不用每次都以问题收尾。'],
  brevity: [/^(?:(?:说|写|回|答|回复)(?:得)?(?:简短|短|简洁)(?:一?点|些)|简短点|说重点)$/u, '日常聊天时简短一些，先说重点。'],
  listen: [/^(?:先|好好|静静)?听我(?:说|讲)(?:完)?(?:就好|就行)?$/u, '我在倾诉时，先听我讲完，给我留点空间。'],
} as const

type Pattern = keyof typeof patterns
export type Signals = Partial<Record<Pattern, number[]>>
const keys = Object.keys(patterns) as Pattern[]
const windowMs = 30 * 86_400_000

export function habitRequest(input: string) {
  if (input.length > 48 || !safeInput(input)) return
  const request = input.normalize('NFKC').replace(/\s+/gu, '').replace(/[。!]+$/u, '')
    .replace(/^(?:请你?|麻烦你|你)/u, '').replace(/[啊呀吧哦]$/u, '')
  const prefix = request.match(/^(今天|这一次|这次|这回|这会儿|现在|暂时|以后|今后|往后)[,、]?(?:请你?|你)?/u)
  const phrase = request.slice(prefix?.[0].length ?? 0)
  const key = keys.find(k => patterns[k][0].test(phrase))
  if (key) return {key,scope:!prefix ? 'repeat' : /^(以后|今后|往后)/u.test(request) ? 'lasting' : 'once'}
}

export function trackHabit(signals: Signals | undefined, notes: Note[], input: string, turn: string,
  at: number, feedback?: BrainContext['reaction_feedback']) {
  const request = habitRequest(input)
  if (!request) return
  const {key,scope} = request
  if (scope === 'once' || feedback === 'acceptance' || feedback === 'correction') return { signals, notes }
  const text = patterns[key][1]
  // A counter is private to this partner. No quote, turn history or copy of
  // the conversation is stored until there is a proposal to review.
  if (notes.some(n => current(n,at) && n.text === text)) return { signals, notes }
  const times = (signals?.[key] ?? []).filter(t => at >= t && at-t < windowMs)
  const next = { ...signals }
  if (scope === 'repeat' && times.length < 2) {
    next[key] = [...times, at]
    return { signals: next, notes }
  }
  delete next[key]
  const proposed = suggest(notes,'boundary',text,turn,at)
  if (proposed !== notes) Object.assign(proposed[0]!, {style:true, repetitions:times.length+1, quote:input.trim()})
  return { signals: Object.keys(next).length ? next : undefined, notes: proposed }
}
