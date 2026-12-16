import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { reportedInput } from './attunement.js'
import type { Roster } from './roster.js'
import { isPartnerId, type Entry } from './shared-state.js'
import { prepareVisualReferences, type VisualReferences, type VisualSubjects } from './visual-references.js'

// Only the original speaker can select their own likeness. Neither an image
// prompt nor the child's assignment grants access to a private photo.
function subjects(input:string,name:string,allowOwner:boolean):VisualSubjects {
  const text=input.normalize('NFKC').trim()
  if (!text || reportedInput(text)) return {}
  const compact=text.replace(/\s+/gu,'')
  if (/纯文生图|纯文字生图|(?:不(?:要|必|用|需要)|别|禁止)(?:再)?(?:用|带|加|使用)?(?:任何)?(?:参考(?:图|照)?|照片|图片)|without(?:any)?references?/iu.test(compact)) return {}
  const label=name.normalize('NFKC').replace(/\s+/gu,'')
  const who=label && !/[我你]/u.test(label)?compact.replaceAll(label,'你'):compact
  // Require a subject boundary. 给我画一张猫、画我的猫、我和你说 do
  // not select the speaker. Keep opt-outs separate for the two people.
  const scene='(?:在|穿|戴|站|坐|躺|骑|看|抱|牵|去|走|跑|吃|喝|逛|打伞|旅行|一起|并肩|变成|变身|出门|吹风|跳舞|笑)'
  const likeness='(?:自拍(?:照)?|照片|相片|肖像(?:画)?|形象|头像|立绘|样子|样貌|写真|近照|参考(?:图|照)|卡面|模样)'
  const end='(?:[吧呀啊哦嘛吗呢~!?,。;、]|$)'
  const action='(?:画|绘制|生成|做|来|拍)(?:出|个|一下|一幅|幅|一?张|一组|一个|一份|一?副)?'
  const joint='(?:我(?:和|跟|与)你|你(?:和|跟|与)我|(?:咱|我)(?:们)?(?:两个人|两人|两个|俩))'
  const together=new RegExp(joint+'(?:的?(?:合影|合照|同框|照片|自拍|画像|相片)|'+scene+'|'+end+')|(?:我们|咱们)的?(?:合影|合照|同框)|(?:^|你)(?:和|跟|与)我(?:来|拍|照)?一?张?(?:合影|合照|同框)','u').test(who) ||
    /\b(?:us (?:both|together)|(?:you and me|me and you)|(?:photo|portrait|picture|selfie) of us)\b/iu.test(text)
  const portrait=(person:'你'|'我')=>new RegExp(
    action+person+'(?:自己|本人)?(?:的?'+likeness+'|'+scene+'|'+end+')|'+
    '把'+person+'(?:自己|本人)?(?:画|绘制|放|加|变|改)成?', 'u').test(who)
  const decline='(?:别|不(?:要|用|必|想|需要|准|许|允许|能|可以)|禁止)'
  if (new RegExp(decline+'[^,。;!?]{0,7}(?:'+joint+'|(?:我们|咱们)的?(?:合影|合照|同框))','u').test(who)) return {}
  const optOut=(person:'你'|'我')=>new RegExp(decline+'[^,。;!?]{0,7}'+person+'(?:的|本人|自己|'+scene+'|'+end+')|'+person+'的?'+likeness+'(?:先|请)?'+decline,'u').test(who)
  const card=!optOut('你') && (together || portrait('你') ||
    new RegExp('你(?:自己|本人)?的'+likeness,'u').test(who) ||
    new RegExp('(?:看|看看|想看|欣赏)(?:一下|看)?你(?:自己|本人)?'+scene+'[^,。;!?]{1,32}的'+likeness+end,'u').test(who) ||
    /^(?:请|那|那就)?你自己(?:画|拍|生成)(?:一个|一?张|个|一下)(?:给我看看?)?[吧呀啊哦嘛吗呢~!?,。]*$/u.test(who) ||
    /(?:画|拍|生成)(?:个|一个|一?张|一下)?自己(?:的(?:照片|样子|形象|立绘|头像|肖像|自拍|近照)|[吧呀啊哦嘛吗呢~!?,。;、]|$)/u.test(who) ||
    /(?:来|看|发|拍|生成|画)(?:给我)?一?[张个]?自拍|^你(?:自己)?在[^,。!?]{1,25}$|(?:看|画|拍|生成).{0,32}的你(?:[吧呀啊哦嘛吗呢~!?,。;、]|$)|你(?:自己)?自拍/u.test(who) ||
    /\b(?:draw|paint|of) (?:yourself|you)\b|\b(?:your portrait|your selfie|a selfie)\b/iu.test(text))
  const indirect=/(?:他|她|别人|朋友|同事)(?:也|都)?(?:要|想|希望|让|请|要求)|\b(?:without|no|never|avoid|do not|don.t|asked|said)\b/iu.test(text)
  const owner=allowOwner && !indirect && !optOut('我') &&
    (together || portrait('我') ||
    new RegExp('(?:^|用|参考|按|根据|照着|基于|画|生成|来|拍)(?:一下|一?张)?我(?:自己|本人)?的'+likeness+end,'u').test(who) ||
    /(?:用|参考|按|根据|照着|基于)我(?:自己|本人)?的(?:照片|参考照|形象|样子)/u.test(who) ||
    /\b(?:draw|paint) me(?=$|[.!?,]|\s+(?:in|as|wearing|with)\b)|\b(?:portrait|photo|picture) of me\b|\buse my (?:portrait|photo|likeness)\b/iu.test(text))
  return {card,owner}
}

// A follow-up can continue the immediately preceding picture request. Do not
// scan past a topic change, a refusal or a request to draw someone else.
export function imageFollowup(input:string) {
  if (!input || input.length>96) return false
  const text=input.normalize('NFKC').replace(/\s+/gu,'')
  if (/^\?+$/u.test(text)) return true
  const request=text.replace(/[吧呀啊哦嘛吗呢~!?,。…]+$/u,'')
  return /^(?:请|麻烦|那就?|帮我|给我)?(?:再|重|重新|继续)(?:给我|帮我)?(?:来|要|换|画|出|拍|做|发|发送|生成|试试?)(?:个|一个|一下|一?[张幅组遍次])?(?:图|图片|照片)?$/u.test(request) ||
    /^(?:继续|换一?张|再一?张|上一?张|刚才那张|图|图片|照片|发给我|发出来|画好了|生成好了|换一?个?(?:姿势|角度|表情|背景))$/u.test(request) ||
    /^(?:我|怎么|刚才)?(?:图|图片|照片)?(?:还)?没(?:有)?(?:看到|收到|显示|出来|发出来|发过来)(?:图|图片|照片)?$/u.test(request) ||
    /^(?:again|retry|one more|another one|try again)$/iu.test(input.trim().replace(/[.!?]+$/u,''))
}

const cardMarker='companion:card'
type Recent=()=>readonly string[]
type Selection=VisualSubjects & { unspecified?:'new'|'repeat' }
function freeChoice(input:string) {
  const text=input.normalize('NFKC').replace(/\s+/gu,'')
  return /^(?:请你?|你|那就?|帮我|给我|随便|随手|随意){0,4}(?:画|拍|生成|做)(?:一?[个张幅]|一下)(?:图|图片|照片|画)?(?:给我看看?)?[吧呀啊哦嘛吗呢~!?,。]*$/u.test(text)
}
function turnSubjects(input:string,name:string,allowOwner:boolean,recent?:Recent):Selection {
  const direct=subjects(input,name,allowOwner)
  if (direct.card || direct.owner) return direct
  if (freeChoice(input)) return {unspecified:'new'}
  if (!recent || !imageFollowup(input)) return {}
  let history
  try {history=recent()} catch {throw Error('暂时无法确定上一张图片的内容，请说明这次要画谁。')}
  for (let i=history.length-1;i>=0;i--) {
    const previous=history[i]!
    if (imageFollowup(previous)) continue
    if (/^(?:真的?|挺|很|还|太|特别|非常)?(?:不错|好看|好棒|漂亮|喜欢|满意|赞)[呀啊哦呢了的~!！。]*$/u.test(previous.trim())) continue
    if (freeChoice(previous)) return {unspecified:'repeat'}
    // Only a card may carry over. A private photo requires a fresh, explicit
    // request from the current owner, even when the last picture was joint.
    return {card:subjects(previous,name,false).card===true}
  }
  return {}
}

// An open-ended drawing is not necessarily a self-portrait. A marker can
// disambiguate the companion only. A shared age, gender or garment cannot.
function companionChoice(entry:Entry,choice:Selection,prompt:string,marked:boolean) {
  if (!choice.unspecified) return false
  const name=entry.name.normalize('NFKC').toLowerCase()
  const text=prompt.normalize('NFKC').toLowerCase()
  const named=name.length>=2 && (/\p{Script=Han}/u.test(name)?text.includes(name):text.split(/[^\p{L}\p{N}]+/u).includes(name))
  if (!marked && !(choice.unspecified==='repeat' && named)) return false
  if (!named && /\b(?:named|called|known as)\b|名叫|名为|名字叫/u.test(text)) return false
  if (/\b(?:boys|girls|children|men|women|couple|crowd|group of|pair of|two people)\b|合照|合影|群像|双人|多人|两人|两个(?:男|女|孩)/u.test(text)) return false
  const boy=/\bboy\b|男童|男孩/u.test(text), girl=/\bgirl\b|女童|女孩/u.test(text)
  const man=/\bman\b|男子|男人/u.test(text), woman=/\bwoman\b|女子|女人/u.test(text)
  if (Number(boy)+Number(girl)+Number(man)+Number(woman)>1) return false
  if (boy || girl) return entry.group==='child' || entry.group===(boy?'boy':'girl')
  if (man || woman) return entry.group===(man?'male':'female')
  return true
}

const invalid='请仅使用本轮明确指定的参考图，不要读取其他伙伴或历史任务的资料。'
const changed='伙伴资料已变更或任务已结束，请重新生成。'

// Extra files must be named by the user in this request. Managed references
// are accepted only by exact path and only for the lifetime of this turn.
async function approvedFile(workspace:string,id:string,path:string,input:string) {
  if (path.length>4096 || path.trim()!==path || /[\p{Cc}\p{Bidi_Control}]/u.test(path) ||
      path.split(/[\\/]/).includes('..') || !/\.(png|jpe?g|webp)$/i.test(path)) return false
  const root=await realpath(workspace)
  const full=resolve(root,path)
  const local=relative(root,full)
  const parts=local.split(sep)
  if (isAbsolute(local) || parts.some(p=>p.startsWith('.') || /^(?:companions-anima|node_modules)$/i.test(p) || (isPartnerId(p) && p!==id))) return false
  // A basename or suffix of a longer path is not an explicit selection.
  if (reportedInput(input) || ![full,local,'./'+local].some(candidate=>{
    const start=input.indexOf(candidate)
    return start>=0 && (start===0 || /[\s,，:：(<（]/u.test(input[start-1]!)) &&
      (start+candidate.length===input.length || /[\s,，。;；)>）]/u.test(input[start+candidate.length]!))
  })) return false
  const info=await lstat(full)
  return info.isFile() && info.nlink===1 && await realpath(full)===full
}

export function createImagePolicy(workspace:string,store:Roster,id:string,userText:string,allowOwner:boolean,signal:AbortSignal,recent?:Recent) {
  let preparing:Promise<VisualReferences>|undefined
  let choice:Selection|undefined
  let cardPath:string|undefined
  const markedPrompts=new Set<string>()
  let version:number|undefined
  let closed=false
  function current() {
    if (closed || signal.aborted) throw Error(changed)
    let profile
    try {profile=store.channelProfile(id)} catch {throw Error(changed)}
    if (profile.identity.enabled===false || profile.entry.id!==id || (version!==undefined && version!==profile.version)) throw Error(changed)
    return profile
  }
  async function load(selected:VisualSubjects) {
    if (selected.owner && !store.hasOwnerPhoto(id)) throw Error('请在「名字与卡面 → 我的参考照」上传本人的照片后再生成。')
    try {
      return await prepareVisualReferences(workspace,store,id,selected,signal)
    } catch {
      throw Error('未能读取当前伙伴的参考图，请检查卡面和工作区后再生成。')
    }
  }
  async function prepare(args:unknown):Promise<unknown> {
    if (!args || typeof args!=='object' || Array.isArray(args)) throw Error('请检查生图参数。')
    const supplied='referenceImages' in args?args.referenceImages??[]:[]
    if (!Array.isArray(supplied) || supplied.length>8 || supplied.some(p=>typeof p!=='string' || !p)) throw Error(invalid)
    const profile=current()
    version??=profile.version
    choice??=turnSubjects(userText,profile.entry.name,allowOwner,recent)
    // Cache files for the turn, but make the choice for each image. An
    // unmarked second subject must not inherit a previous free-choice card.
    const prompt='prompt' in args && typeof args.prompt==='string'?args.prompt:''
    // A path copied from the previous call is not a fresh choice when the
    // image prompt changes. The marker or the companion name can renew it.
    const marked=supplied.includes(cardMarker)
    const card=choice.card || companionChoice(profile.entry,choice,prompt,marked || markedPrompts.has(prompt))
    if (card && choice.unspecified && marked && prompt) markedPrompts.add(prompt)
    const refs=card || choice.owner ? await (preparing??=load({card,owner:!!choice.owner})) : undefined
    if (refs?.card) cardPath=refs.card
    const paths=[refs?.card,refs?.owner].filter((p):p is string=>!!p)
    for (const path of supplied) {
      if (path===cardMarker || path===cardPath || paths.includes(path)) continue
      if (!allowOwner || !await approvedFile(workspace,id,path,userText).catch(()=>false)) throw Error(invalid)
      paths.push(path)
    }
    if (paths.length>8) throw Error('包含人物参考照在内，一次最多使用 8 张参考图。')
    if (refs && !await refs.valid()) throw Error(changed)
    current()
    if (paths.length===supplied.length && paths.every((path,i)=>path===supplied[i])) return args
    const updated:Record<string,unknown>={...args}
    if (paths.length) updated.referenceImages=paths
    else delete updated.referenceImages
    return updated
  }
  async function check(args:unknown):Promise<string|undefined> {
    try {
      const ready=await prepare(args) as {referenceImages?:string[]}
      if (ready!==args) return ready.referenceImages
        ? '请保持人物顺序，使用 referenceImages='+JSON.stringify(ready.referenceImages)+' 重试 generate_image。不要在回复中展示路径。'
        : '当前题材不使用伙伴卡面，请省略 referenceImages 后重试 generate_image。'
    } catch (error) {
      return error instanceof Error?error.message:invalid
    }
  }
  async function dispose() {
    closed=true
    const refs=await preparing?.catch(()=>undefined)
    await refs?.dispose()
  }
  return {prepare,check,dispose}
}
