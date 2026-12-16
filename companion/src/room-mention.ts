export const nameCallHint='群友喊了你的名字或外号，叫的是你。称呼本身不代表私人关系。'

// Restrict addresses, never display names. Literal display text cannot select a
// different recipient by case, prefix, punctuation or a reserved broadcast name.
export function validMentionName(name:string) {
  return /^[\p{Script=Han}a-zA-Z0-9_-]{1,16}$/u.test(name) &&
    !['all','everyone','here','全体','全体成员','所有人','大家'].includes(name.toLowerCase())
}

// The settings form and the server share these validation and deduplication rules.
export function normalizeWakeAliases(input:unknown): string[] {
  if (!Array.isArray(input)) throw new Error('唤醒外号应为名称列表。')
  const aliases=new Map<string,string>()
  for (const item of input) {
    const name=typeof item==='string'?item.normalize('NFKC').trim():''
    if (!validMentionName(name))
      throw new Error('每个外号限 1 至 16 个汉字、字母、数字、短横线或下划线，不能使用群体称呼。')
    const key=name.toLowerCase()
    if (!aliases.has(key)) aliases.set(key,name)
    if (aliases.size>8) throw new Error('最多设置 8 个唤醒外号。')
  }
  return [...aliases.values()]
}

export function parseRelay(reply:string,names:readonly string[]) {
  const match=/^([^@＠]+)[@＠]([\p{Script=Han}a-zA-Z0-9_-]{1,16})[。！？.!?]?\s*$/u.exec(reply)
  if (!match || !match[1]!.trim() || /[a-zA-Z0-9_%+.-]$/u.test(match[1]!)) return
  const target=match[2]!.toLowerCase()
  const hits=names.filter(name=>validMentionName(name) && name.toLowerCase()===target)
  if (hits.length===1) return {name:hits[0]!,text:match[1]!.trim()}
}
