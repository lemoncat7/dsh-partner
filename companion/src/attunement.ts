// Only add a cue when the speaker and the request are unambiguous. The host
// model sees the original message and persona, and chooses the actual words.
// No cue is a durable description of the user or a change in relationship.
export const distress = /^(?:(?:今天|最近|现在)我|我?(?:今天|最近|现在)?)(?:真的)?(?:有点|好|很|特别|非常|太)?(?:累|疲惫|难过|害怕|伤心|委屈|孤单|焦虑|紧张|难受|沮丧|不开心|压力很大|撑不住)(?:了|啊|呀)?(?:(?:只想|想)(?:让你|你|有人)?陪陪?我)?$/
const quotation = /[`“”「」『』"《》‘’']/u
const example = /假设|如果|假如|模拟|扮演|台词|举个例子|原文|转述|举例|引用|翻译|改写|虚构/u
const speech = /(?:他|她|别人|同事|朋友)[^，,。！!？?；;\r\n、:：]{0,12}?(?:说|问|告诉我)/u
const otherFeeling = /(?:^|[，,。！!？?；;\n、])(?:他|她|朋友|我朋友|同事|我同事|别人).{0,12}(?:难过|累|伤心|撑不住|害怕|紧张|焦虑|委屈|难受|不开心|沮丧|孤单|疲惫|压力很大)/u
const boundary = /(?<![区差分告])(?:别|不要|不用|不需要|不想|不许|先别|别再)(?:你的?|再|跟我|对我|给我|来|听|继续|总|一直|总是|跟我说|给|什么|任何|我|提|了){0,3}(问|追问|反问|逗|闹|开玩笑|调侃|笑我|安慰|建议|给建议|提建议|劝|分析|讲道理|说教|支招|解释|打断|叫我|喊我|称呼我)/u
const opinion = /^(?:我)?(?:现在|还是|只|就|也|更){0,2}想听听?(?:你的?)?(?:意见|看法|建议|想法|怎么想|怎么看)/u
const listening = /^(?:我)?(?:现在|今天|这会儿|想|只是|只想|想让你|你|请|就|先|好好|静静|安静|默默|过来|只要|能不能|能|可以|说完){0,5}(?:听我说(?:完)?|听我讲(?:完)?|陪陪我|陪我(?:坐坐|坐一会儿?|一会儿?|待一会儿?|待着|聊聊)?|陪着我|安静一会儿?)(?:就好|就行|吧|吗|好吗|好不好|一下|了|呀|嘛|啊|就够了)*$/u
const help = /^(?:那|你|还是|就|现在|直接|请|想请你|能不能|可以|先|麻烦你?|能|只要|但|但是|我想让你|只需){0,4}(?:帮我|替我|给我(?:点|个|一些|些|一个)?(?:建议|方案|办法)|告诉我怎么|给个(?:建议|方案|办法)|该怎么办|我该怎么办|说说怎么|想想办法|把.{1,24}(?:写|改|查|修|整理|做完|处理))/u
const repair = /^(?:你|刚才|你刚才)?(?:误会了|听错了|听岔了|理解错了|搞错了|说错了|记错了|答非所问|没听懂)|^(?:不是(?:这个意思|说这个|让你|要你|问这个)|我(?:的)?意思是|我是说|你说反了)/u

export interface Cue {
  guidance: string
  // Transient requests should not be learned via a short quote from the turn.
  temporary: boolean
  comfort: boolean
  banter: boolean
}
const neutral: Cue = { guidance: '', temporary: false, comfort: false, banter: false }

// A quoted object can be part of a direct task. Mask its contents before
// splitting so that punctuation and requests inside the quote never count.
// Memory and reflection still have to pass the original, whole-input gate.
function ownClauses(text: string) {
  const masked = text.replace(/“[^“”]*”|「[^「」]*」|『[^『』]*』|《[^《》]*》|"[^"]*"|‘[^‘’]*’|'[^']*'|`[^`]*`/gu, '□')
  if (quotation.test(masked) || example.test(masked)) return []
  const result: string[] = []
  let reported = false
  for (const part of masked.match(/[^,。!?;\r\n、]+\??/gu) ?? []) {
    const attribution = speech.exec(part)
    if (attribution || otherFeeling.test(part)) {
      // “他跟我说，我很累” leaves the following speaker ambiguous.
      // “他说我笨，我好难过” contains a complete report followed by a
      // clearly first-person response. Don't resume on a bare “陪陪我”.
      if (attribution) {
        const rest = part.slice(attribution.index + attribution[0].length).replace(/^[过了]/u, '')
        if (/^(?:我|他|她)?$|^:(?!□)/u.test(rest)) break
      }
      reported = true
      continue
    }
    if (reported) {
      if (!/^(?:但是?|可是|而|不过)?我/u.test(part)) continue
      reported = false
    }
    result.push(part.replace(/^(?:但是?|可是|而|不过)(?=我)/u, '').replace(/^我也/u, '我'))
  }
  return result
}

export function currentCue(input: string): Cue {
  if (!input || input.length > 500 || /^(?:请)?(?:记住|帮我记住|帮我记一下|帮我记下来)/u.test(input.trim())) return neutral
  const text = input.normalize('NFKC').replace(/[ \t~…]+/gu,'')
  const phrases = ownClauses(text)
  const instructions = new Set<string>()
  let focus: 'listen' | 'help' | 'opinion' | 'correct' | undefined
  let feeling: 'strained' | 'recovered' | undefined
  let declinedAdvice = false
  let declinedComfort = false
  for (const part of phrases) {
    if (/^(?:请你?|你|现在|暂时|今天|这次|这回|以后|今后|先){0,3}(?:(?:说|写|回|答|回复)得?(?:简短|短|简洁)(?:一?点|些)|简短点|说重点)[呀啊吧哦]?$/u.test(part))
      instructions.add('这次回答简短一些，先说重点。')
    // The question mark stays on its own clause. “我好累，能陪我吗？”
    // includes a direct statement, whereas “我好累？” does not.
    if (distress.test(part)) feeling = 'strained'
    else if (/^我?(?:现在|已经|其实){0,2}(?:没事了|不难过了|好多了|缓过来了)[啊呀啦]?$/u.test(part)) feeling = 'recovered'
    const limit = boundary.exec(part)
    const stop = limit && !/(?:不是|并非|没有?)(?:说|让你|要你|叫你)?$/u.test(part.slice(0, limit.index)) && limit[1]
    if (stop) {
      if (/问/u.test(stop)) instructions.add('不追问，不用问题收尾。')
      else if (/逗|闹|玩笑|调侃|笑我/u.test(stop)) instructions.add('收起玩笑。')
      else if (stop === '安慰') {
        declinedComfort = true
        instructions.add('省去安慰。')
      } else if (stop === '解释') instructions.add('省去解释。')
      else if (stop === '打断') instructions.add('给对方说完的空间。')
      else if (/叫我|喊我|称呼我/u.test(stop)) instructions.add('尊重对方对称呼的要求，避开刚拒绝的叫法。')
      else {
        declinedAdvice = true
        if (focus === 'help' || focus === 'opinion') focus = undefined
      }
    }
    if (repair.test(part)) focus = 'correct'
    if (listening.test(part.replace(/[?]+$/u,''))) focus = 'listen'
    if (!stop && help.test(part)) focus = 'help'
    if (!stop && opinion.test(part)) focus = 'opinion'
    if (focus === 'help' || focus === 'opinion') declinedAdvice = false
  }
  if (declinedAdvice) instructions.add('不主动分析、劝说或给方案。')
  if (focus === 'help') {
    instructions.add('对方在要实际帮助，先处理明确的事，保留角色口吻，别把任务变成情绪分析。')
  } else if (focus === 'opinion') {
    instructions.add('对方想听你的看法，按自己的性格直接说出想法和理由。')
  } else if (focus === 'correct') {
    instructions.add('按刚纠正的意思接下去，直接改对，不替自己辩解。')
  } else if (focus === 'listen') {
    instructions.add('对方想让你陪着听，按性格回应，给对方留空间。')
  } else if (feeling === 'recovered') {
    instructions.add('对方表示已经缓过来了，跟上现在的话题，不延续先前的安慰。')
  } else if (feeling === 'strained' && !declinedComfort && !declinedAdvice) {
    instructions.add('对方表达了疲惫或难受。先听听，收起玩笑，不急着给方案。')
  }
  const persistent = /^(?:请)?(?:以后|今后|从今往后|记一下|记下来|别再)/u.test(text)
  return {
    guidance: [...instructions].join(''),
    temporary: !persistent && instructions.size > 0,
    comfort: feeling === 'strained' && (!focus || focus === 'listen') && !declinedComfort,
    banter: phrases.some(part => /哈哈|嘻嘻|逗你|开玩笑|😂|🤣/u.test(part)),
  }
}

export function reportedInput(input: string) {
  return quotation.test(input) || example.test(input) || speech.test(input) || otherFeeling.test(input)
}

// A quiet character may grow worried while another offers warmth. Let the
// in-turn model propose that nuance without allowing a temporary request
// to become a memory, a grudge or a change to the relationship score.
export function canReflectMood(cue: Cue, mood: string) {
  if (cue.comfort) return ['calm','warm','tender','anxious','sad'].includes(mood)
  if (cue.banter && !['playful','warm','happy','calm'].includes(mood)) return false
  return !cue.temporary && !cue.guidance
}
