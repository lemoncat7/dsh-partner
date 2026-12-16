import { canStoreExchange } from './memory.js'

// The legacy QQ channel discovers the full catalog over fetch_sys_faces.
// Keep the stable classic subset here so a conversation needs no lookup,
// saved stickers, previews or account-specific data.
const names: Readonly<Record<string,string>> = {
  0:'惊讶',1:'撇嘴',3:'发呆',4:'得意',5:'流泪',6:'害羞',7:'闭嘴',8:'睡',9:'大哭',
  10:'尴尬',11:'发怒',12:'调皮',13:'呲牙',14:'微笑',15:'难过',16:'酷',18:'抓狂',
  19:'吐',20:'偷笑',21:'可爱',22:'白眼',23:'傲慢',25:'困',26:'惊恐',27:'流汗',
  28:'憨笑',29:'悠闲',30:'奋斗',32:'疑问',33:'嘘',34:'晕',38:'敲打',39:'再见',
  49:'拥抱',53:'蛋糕',60:'咖啡',63:'玫瑰',66:'爱心',67:'心碎',74:'太阳',75:'月亮',
  76:'强',78:'握手',79:'胜利',89:'西瓜',96:'冷汗',97:'擦汗',98:'抠鼻',99:'鼓掌',
  101:'坏笑',102:'左哼哼',103:'右哼哼',104:'哈欠',105:'鄙视',106:'委屈',107:'快哭了',
  108:'阴险',109:'亲亲',111:'可怜',118:'抱拳',119:'勾引',120:'拳头',124:'OK',
}
const ids=new Map(Object.entries(names).map(([id,name])=>[name,id]))

// Never interpolate a sender-supplied label, caption, URL or CQ code.
export function qqFaceLabel(value:unknown) {
  if (typeof value!=='string' && typeof value!=='number') return
  const id=String(value)
  if (/^\d{1,6}$/.test(id)) return '[QQ 表情 '+(names[id]??id)+']'
}

const text=(text:string)=>({type:'text' as const,data:{text}})
type Part=ReturnType<typeof text>|{type:'face';data:{id:string}}

// Only the spacing of the QQ marker is flexible. Match the name or ID
// exactly against the catalog, without changing any surrounding text.
const marker=/^QQ[\t\p{Zs}]*表情[\t\p{Zs}]*(?:[:：][\t\p{Zs}]*)?([\p{Script=Han}A-Za-z\d]{1,8})$/u
const quotes=new Map([['"','"'],['“','”'],['‘','’'],['「','」'],['『','』']])

export function qqFaceMessage(reply:string,enabled:boolean):Part[] {
  const plain=[text(reply)]
  if (!enabled || !reply.includes('[') || reply.length>600 || !canStoreExchange(reply) ||
      /[`<>{}\\=|]|\]\(|\[CQ:/iu.test(reply)) return plain
  const parts:Part[]=[]
  const closing:string[]=[]
  let offset=0,count=0
  for (const {0:token,index} of reply.matchAll(/["“”‘’「」『』]|\[[^\[\]\r\n]*\]|[\[\]]/gu)) {
    if (token===closing.at(-1)) { closing.pop(); continue }
    const end=quotes.get(token)
    if (end) { closing.push(end); continue }
    if (closing.length) continue
    // Keep nested brackets and ambiguous, unbalanced quotations literal.
    if (token.length===1) return plain
    if (reply[index-1]==='/' || reply[index+token.length]==='/') continue
    const label=token.slice(1,-1).trim()
    const code=marker.exec(label)?.[1]??/^qq-face-(\d{1,6})$/u.exec(label)?.[1]
    if (!code) continue
    const id=ids.get(code)??(Object.hasOwn(names,code)?code:undefined)
    if (!id) continue
    if (++count>2) return plain
    const before=reply.slice(offset,index)
    if (before) parts.push(text(before))
    parts.push({type:'face',data:{id}})
    offset=index+token.length
  }
  if (!count || closing.length) return plain
  const tail=reply.slice(offset)
  if (tail) parts.push(text(tail))
  return parts
}
