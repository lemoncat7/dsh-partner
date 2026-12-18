// Adapted from Anima Brain's emotion.py. See THIRD_PARTY_NOTICES.md.
// Pure state transitions. The caller owns session isolation and completed-turn deduplication.
import { currentCue, distress } from './attunement.js'
export type Mood = 'calm' | 'warm' | 'happy' | 'curious' | 'hurt' | 'sad' | 'guarded' |
  'playful' | 'tender' | 'flustered' | 'annoyed' | 'anxious'

export const moodLabels: Record<Mood, string> = {
  calm: '平静', warm: '温暖', happy: '开心', curious: '好奇', hurt: '受伤', sad: '低落',
  guarded: '谨慎', playful: '俏皮', tender: '温柔', flustered: '慌乱', annoyed: '烦躁', anxious: '不安',
}

const expression: Record<Mood, string> = {
  calm: '按平常的节奏交流', warm: '回应可以多一点暖意', happy: '语气可以轻快一些',
  curious: '留意对方想展开的细节，避免追问', hurt: '保持克制，必要时平和说明边界',
  sad: '语气轻缓，不要求对方安慰', guarded: '留些空间，尊重对方的选择',
  playful: '气氛合适时可以接个玩笑', tender: '先倾听，给对方表达的空间',
  flustered: '放缓节奏，先听清对方的意思', annoyed: '避免迁怒，平和回应',
  anxious: '慢下来，避免把担忧传给对方',
}

// Match entire, direct statements. Mixed instructions, reported speech, negated
// praise, questions and quoted or pasted text must not be used as evidence.
const signals = {
  comfort: {
    match: distress,
    mood: 'tender', reason: '听到一段不容易的心情，想多留一点倾听的空间。',
  },
  milestone: {
    match: /^我(?:今天|刚刚)?(?:终于)?(?:考上了|成功了|做到了|通过了考试|拿到录取通知了|拿到offer了|毕业了)$/,
    mood: 'happy', reason: '听到了好消息，想一起分享这份喜悦。',
  },
  trust: {
    match: /^我(?:一直都?|真的|打心底|越来越)?(?:很|非常|特别)?(?:信任你|相信你|愿意信任你)(?:了|呀|啊)?$/,
    mood: 'warm', reason: '这次直接表达了信任，交流更自在了。',
  },
  thanks: {
    match: /^(?:真的|很|非常)?(?:谢谢你|感谢你|多谢你)(?:一直|愿意|今天|刚才|又)?(?:陪着?我|陪我聊天|听我说|听我倾诉|支持我|理解我|记得我|关心我|在我身边)(?:呀|啊|啦|了)?$/,
    mood: 'warm', reason: '陪伴得到了回应，心里多了一点暖意。',
  },
  care: {
    match: /^(?:你(?:也)?辛苦了|你也要照顾好自己|我很珍惜我们的友谊|有你在真好|有你真好|和你聊天很开心)(?:呀|啊|啦)?$/,
    mood: 'happy', reason: '收到了直接的关心和肯定。',
  },
  repair: {
    match: /^(?:对不起|抱歉)?(?:我)?(?:刚才|之前|刚刚)?(?:误会你了|错怪你了|说话太重了|不该骂你)$/,
    mood: 'calm', reason: '误会得到澄清，交流可以放松一些。',
  },
  insult: {
    match: /^你(?:(?:就|真)?是一?个|这个)(?:废物|垃圾|蠢货|混蛋)$/,
    mood: 'hurt', reason: '遇到了直接的人身攻击，暂时更需要平静的交流。',
  },
} as const

type Signal = keyof typeof signals
const signalNames = Object.keys(signals) as Signal[]
const hour = 3_600_000
const day = 24 * hour

export interface EmotionState {
  engineAxes?: boolean
  at: number
  // An axis-only receipt must not restart the lifetime of the previous mood.
  moodAt?: number
  mood: Mood
  score: number
  trust: number
  warmth: number
  familiarity: number
  tension: number
  source: 'initial' | 'manual' | 'reflection' | Signal
  // Last event per category only. Never retain user text or a transcript hash.
  seen: Partial<Record<Signal, number>>
  dailyMovement: number
}

const bounded = (n: number, min = 0) => Math.max(min, Math.min(100, n))
const elapsed = (since: number, at: number) =>
  Number.isFinite(at) ? Math.max(0, at - since) / hour : 0

export function initialEmotion(at: number, score = 0): EmotionState {
  const initial = Number.isFinite(score) ? bounded(Math.round(score), -100) : 0
  const axis = Math.max(0, initial)
  return {
    at: Number.isFinite(at) ? at : 0, mood: 'calm', source: 'initial', score: initial,
    trust: axis, warmth: axis, familiarity: axis, tension: 0, seen: {}, dailyMovement: 0,
  }
}

function signalFor(input: string): Signal | undefined {
  if (!input || input.length > 96 || /[\r\n]/.test(input)) return
  const text = input.normalize('NFKC').replace(/[\s~、…]+/gu, '')
  const match = (phrase: string) => signalNames.find(key => signals[key].match.test(phrase))
  const single = match(text.replace(/[,。!]/g, ''))
  if (single) return single
  // Accept two independent, unambiguous statements at most, without stacking
  // rewards. A need for comfort takes precedence over a positive remark.
  const phrases = text.split(/[,。!]+/).filter(Boolean)
  if (phrases.length !== 2) return
  const [first, second] = phrases.map(match)
  if (!first || !second || first === second || first === 'insult' || second === 'insult') return
  if (first === 'comfort' || second === 'comfort') return 'comfort'
  return first
}

export function immediateTone(input: string) {
  const guide = currentCue(input).guidance
  if (guide) return guide
  const cue = signalFor(input)
  if (cue === 'comfort') return '先听听，按自己的性格给对方留些空间。'
  if (cue === 'milestone') return '对方刚分享好消息，可以一起高兴。'
  if (cue === 'repair') return '对方刚在澄清误会。自然接住，不追究也不要求补偿。'
  if (cue === 'thanks' || cue === 'trust' || cue === 'care') return '接住对方表达的善意。按自己的性格回应，不索取更多肯定。'
  return ''
}

function advance(state: EmotionState, at: number, mood: Mood, source: EmotionState['source']): EmotionState {
  const hours = elapsed(state.at, at)
  const {moodAt: _previous, ...base} = state
  return {
    ...base, at, mood, source,
    tension: state.tension * 2 ** (-hours / 72),
    dailyMovement: Math.floor(state.at / day) === Math.floor(at / day) ? state.dailyMovement : 0,
  }
}

export function setMood(state: EmotionState, mood: Mood, at: number): EmotionState {
  if (!Number.isFinite(at) || at < state.at || !Object.hasOwn(moodLabels, mood)) return state
  return advance(state, at, mood, 'manual')
}

export function respond(state: EmotionState, input: string, at: number): EmotionState {
  if (!Number.isFinite(at) || at < state.at) return state
  const key = signalFor(input) ?? (currentCue(input).comfort ? 'comfort' : undefined)
  if (!key) return state
  const last = state.seen[key]
  // Repeat support after a change of mood, but never reward repeated cues.
  if (last !== undefined && at - last < day &&
      !((key === 'comfort' || key === 'milestone') && state.mood !== signals[key].mood)) return state
  const next = advance(state, at, signals[key].mood, key)
  next.seen = { ...state.seen, [key]: at }
  // Distress or good news can change our tone without buying or costing closeness.
  if (key === 'comfort' || key === 'milestone') return next
  if (next.engineAxes) delete next.engineAxes
  if (key === 'repair') next.tension *= 0.5
  if (key === 'insult') next.tension = bounded(next.tension + 12)
  const remaining = 4 - next.dailyMovement
  if (remaining <= 0) return next
  const change = key === 'insult' ? -1 : key === 'trust' && !next.dailyMovement ? 2 : 1
  const delta = Math.min(change, remaining)
  next.dailyMovement += Math.abs(delta)
  next.score = bounded(state.score + delta, -100)
  if (key === 'trust' || key === 'repair') next.trust = bounded(state.trust + delta)
  if (key === 'insult') next.trust = bounded(state.trust - 1)
  if (delta > 0) {
    next.warmth = bounded(state.warmth + delta)
    next.familiarity = bounded(state.familiarity + 1)
  }
  return next
}

// The relationship receipt owns these four dimensions. The card score and
// its daily cap belong to DSH, including scores imported from older partners.
export function withEngineAxes(state: EmotionState, raw: unknown, at: number) {
  if (!raw || typeof raw !== 'object' || at < state.at) return state
  const {trust, warmth, familiarity, tension} = raw as Record<string, unknown>
  const axis = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1
  if (!axis(trust) || !axis(warmth) || !axis(familiarity) || !axis(tension)) return state
  const next = {trust:Math.round(trust*100), warmth:Math.round(warmth*100),
    familiarity:Math.round(familiarity*100), tension:Math.round(tension*100)}
  if (state.engineAxes && state.trust === next.trust && state.warmth === next.warmth &&
      state.familiarity === next.familiarity && state.tension === next.tension) return state
  const base = state.at === at ? state : {
    ...advance(state, at, state.mood, state.source), moodAt:state.moodAt ?? state.at,
  }
  return { ...base, ...next, engineAxes:true }
}

export function projectedMood(state: EmotionState, at: number) {
  // Project a discrete label from the remaining cue strength. The stored event
  // clock never advances during reads, so visiting a profile cannot change decay.
  const moodAt = state.moodAt ?? state.at
  const strength = 2 ** (-elapsed(moodAt, at) / 12)
  const settled = strength <= 0.25
  const mood = settled ? 'calm' : state.mood
  return {moodAt, strength, settled, mood}
}

// The private SDK context already carries its own relationship judgment.
// Keep the same mood vocabulary without a second set of familiarity bands.
export function moodExpression({moodAt,strength,mood}:ReturnType<typeof projectedMood>) {
  const tone = strength <= 0.5 && mood !== 'calm' ? '略显' : ''
  return moodAt ? `伙伴此刻${tone}${moodLabels[mood]}，${expression[mood]}。` : ''
}

export function summarizeEmotion(state: EmotionState, at: number) {
  const hours = elapsed(state.at, at)
  const {moodAt, strength, settled, mood} = projectedMood(state, at)
  const label = moodLabels[mood]
  const reason = state.source === 'initial' ? '心情从平静开始。'
    : settled ? '之前的心情已逐渐平复。'
    : state.source === 'manual' ? '由你手动设置了这次心情。'
    : state.source === 'reflection' ? '根据上一次交流调整了语气。'
    : signals[state.source].reason
  const { score, trust, warmth, familiarity } = state
  const tension = Math.round(state.tension * 2 ** (-hours / 72))
  const level = Math.min(5, 1 + Math.floor(Math.max(0, score) / 20))
  // Relationship axes shape the character's own delivery. They never imply
  // how the other person feels, or authorize extra familiarity or access.
  const relation = tension >= 8 ? '留些空间，避免施压。' : [
    familiarity >= 60 && '用熟悉的口吻。',
    warmth >= 60 && '可以自然流露关心。',
    trust >= 60 && '可以坦率说自己的想法。',
  ].filter(Boolean).join('')
  const feeling = moodExpression({moodAt,strength,settled,mood})
  const prompt = feeling || relation ? feeling + relation + '尊重用户当下的需求和边界，不索取安慰或亲近。' : ''
  return { mood, label, score, level, trust, warmth, familiarity, tension, engineAxes:!!state.engineAxes, at: state.at, reason, prompt }
}
