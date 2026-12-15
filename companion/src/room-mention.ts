// Restrict addresses, never display names. Literal display text cannot select a
// different recipient by case, prefix, punctuation or a reserved broadcast name.
export function validMentionName(name:string) {
  return /^[\p{Script=Han}a-zA-Z0-9_-]{1,16}$/u.test(name) &&
    !['all','everyone','here','全体','全体成员','所有人','大家'].includes(name.toLowerCase())
}

export function parseRelay(reply:string,names:readonly string[]) {
  const match=/^([^@＠]+)[@＠]([\p{Script=Han}a-zA-Z0-9_-]{1,16})[。！？.!?]?\s*$/u.exec(reply)
  if (!match || !match[1]!.trim() || /[a-zA-Z0-9_%+.-]$/u.test(match[1]!)) return
  const target=match[2]!.toLowerCase()
  const hits=names.filter(name=>validMentionName(name) && name.toLowerCase()===target)
  if (hits.length===1) return {name:hits[0]!,text:match[1]!.trim()}
}
