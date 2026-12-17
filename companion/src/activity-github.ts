// Only public metadata. Issue text, comment bodies, authors and URLs stay out
// of the watch, generated messages and model input.
type Page<T>={rows:T[];etag?:string}
type Repo={id:number;name:string}
type Change={id:number;number:number;created:number;updated:number}
type Issue=Change & {pr:boolean;state:'open'|'closed'|'merged';comments:number}
type Project=Repo & {issues:Page<Issue>[];comments:Page<Change>[];reviews:Page<Change>[]}
export type IssueState={subject:string;at:number;directory:Page<Repo>[];projects:Project[]}
type Watch={subject:string;github?:IssueState}
type Result={kind:'issues';github:IssueState;text:string;update?:string}

const host='https://api.github.com'
const slug=/^(?!\.{1,2}$)[a-z\d._-]{1,100}$/i
export function validIssueSubject(subject:string):boolean {
  if(typeof subject!=='string' || subject.length>140)return false
  const [owner,name,...rest]=subject.split('/')
  return !rest.length && !!owner && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner) &&
    !!name && slug.test(name.endsWith('*')?name.slice(0,-1):name)
}
const unavailable=()=>Error('GitHub 公开动态读取未完成。')
function requireValue(value:unknown):asserts value {if(!value)throw unavailable()}
const positive=(value:unknown):value is number=>Number.isSafeInteger(value) && (value as number)>0
function time(value:unknown) {
  requireValue(typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value))
  const at=Date.parse(value)
  requireValue(Number.isFinite(at) && new Date(at).toISOString()===value.slice(0,-1)+'.000Z')
  return at
}
type Row=Record<string,unknown>
function project(row:Row,owner:string):Repo {
  requireValue(positive(row.id) && row.private===false && typeof row.name==='string' && slug.test(row.name) &&
    typeof row.full_name==='string' && row.full_name.toLowerCase()===owner+'/'+row.name.toLowerCase())
  return {id:row.id,name:row.name.toLowerCase()}
}
function change(row:Row,number:unknown):Change {
  requireValue(positive(row.id) && positive(number))
  const created=time(row.created_at),updated=time(row.updated_at)
  requireValue(updated>=created)
  return {id:row.id,number,created,updated}
}
function issue(row:Row):Issue {
  const {state,comments,pull_request:pull}=row
  requireValue((state==='open'||state==='closed') && typeof comments==='number' && Number.isSafeInteger(comments) && comments>=0)
  requireValue(pull==null || (typeof pull==='object' && !Array.isArray(pull)))
  const merged=pull && 'merged_at' in pull && pull.merged_at!=null && time(pull.merged_at)
  return {...change(row,row.number),pr:!!pull,state:merged?'merged':state,comments}
}
function comment(row:Row,path:string,review:boolean) {
  const url=review?row.pull_request_url:row.issue_url
  const prefix=host+path+(review?'/pulls/':'/issues/')
  requireValue(typeof url==='string' && url.toLowerCase().startsWith(prefix) && /^[1-9]\d*$/.test(url.slice(prefix.length)))
  return change(row,Number(url.slice(prefix.length)))
}
async function jsonRows(response:Response,signal:AbortSignal) {
  const limit=3*1024*1024
  if(response.status!==200 || !response.body || Number(response.headers.get('content-length'))>limit) {
    await response.body?.cancel()
    throw unavailable()
  }
  const reader=response.body.getReader(), chunks:Uint8Array[]=[]
  let size=0
  try {
    for(;;) {
      const {done,value}=await reader.read()
      if(done)break
      if((size+=value.byteLength)>limit){await reader.cancel();throw unavailable()}
      chunks.push(value)
    }
  } finally {reader.releaseLock()}
  signal.throwIfAborted()
  const rows:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  requireValue(Array.isArray(rows) && rows.length<=100 &&
    rows.every(row=>row && typeof row==='object' && !Array.isArray(row)))
  return rows as Row[]
}
const flatten=<T>(pages:Page<T>[])=>pages.flatMap(page=>page.rows)
const tag=/^(?:W\/)?"[a-z\d._-]{1,160}"$/i

// A partial sweep must never replace the last complete comparison. Paginate
// at our own fixed origin and treat Link only as a "more pages" indicator.
function reader(signal:AbortSignal) {
  let remaining=26
  const started=Date.now()
  let serverTime:number|undefined
  async function read<T extends {id:number}>(query:string,previous:Page<T>[]|undefined,parse:(item:Row)=>T) {
    const pages:Page<T>[]=[],ids=new Set<number>()
    for(let index=0; ;index++){
      signal.throwIfAborted()
      requireValue(index<4 && remaining-- > 0)
      const old=previous?.[index]
      const etag=old?.etag && tag.test(old.etag)?old.etag:undefined
      const url=host+query+'&per_page=100'+(index?'&page='+(index+1):'')
      const response=await fetch(url,{credentials:'omit',redirect:'error',signal,
        headers:{accept:'application/vnd.github+json','user-agent':'dsh-companions',...(etag&&{'if-none-match':etag})}})
      signal.throwIfAborted()
      const date=Date.parse(response.headers.get('date')??'')
      if(serverTime===undefined && Number.isFinite(date))serverTime=date
      let page:Page<T>,more:boolean
      if(response.status===304) {
        requireValue(old && etag && previous)
        page=old
        more=index+1<previous.length
      } else {
        const rows=(await jsonRows(response,signal)).map(parse)
        const current=response.headers.get('etag')
        page={rows,...(current && tag.test(current) && {etag:current})}
        const link=response.headers.get('link')
        if(link)requireValue(/[;\s]rel="?(?:first|prev|next|last)"?(?=[\s,;]|$)/i.test(link))
        more=link?/[;\s]rel="?next"?(?=[\s,;]|$)/i.test(link):rows.length===100
      }
      for(const row of page.rows){
        requireValue(!ids.has(row.id))
        ids.add(row.id)
      }
      pages.push(page)
      if(!more)return pages
    }
  }
  return {read,at:()=>serverTime??started}
}

type Event={at:number;text:string}
function compare(current:Project,old:Project|undefined,since:number,owner:string) {
  const events:Event[]=[]
  const issues=flatten(current.issues)
  const previous=new Map(flatten(old?.issues??[]).map(i=>[i.id,i]))
  const live=new Map(issues.map(i=>[i.number,i]))
  requireValue(live.size===issues.length)
  const notes=new Map<number,{at:number;labels:Set<string>}>()
  for(const kind of ['comments','reviews'] as const) {
    const history=new Map(flatten(old?.[kind]??[]).map(row=>[row.id,row]))
    for(const row of flatten(current[kind])){
      const target=live.get(row.number)
      requireValue(target && (kind==='comments' || target.pr))
      const prior=history.get(row.id)
      if(prior){
        requireValue(prior.updated<=row.updated && prior.number===row.number)
        if(prior.updated===row.updated)continue
      }else if(row.updated<since)continue
      const log=notes.get(row.number)??{at:0,labels:new Set<string>()}
      log.at=Math.max(log.at,row.updated)
      log.labels.add((prior || row.created<since?'编辑了':'新增')+(kind==='comments'?'评论':'行内评论'))
      notes.set(row.number,log)
    }
  }
  for(const row of issues) {
    const prior=previous.get(row.id),note=notes.get(row.number)
    const labels=note?.labels??new Set<string>()
    if(prior) {
      requireValue(prior.updated<=row.updated && prior.number===row.number)
      if(prior.state!==row.state)labels.add(row.state==='merged'?'已合并':row.state==='closed'?'已关闭':'已重新打开')
      if(prior.comments!==row.comments && !note)labels.add(row.comments>prior.comments?'新增评论':'评论减少')
      if(!labels.size && (row.updated>prior.updated || prior.pr!==row.pr))labels.add('有更新')
    } else if(row.updated>=since) {
      labels.add(row.created>=since?'新建':'有更新')
    }
    if(labels.size)events.push({at:Math.max(note?.at??0,row.updated),
      text:owner+'/'+current.name+' '+(row.pr?'PR':'Issue')+' #'+row.number+' '+[...labels].join('、')})
  }
  return events
}
function summarize(events:Event[]){
  events.sort((a,b)=>b.at-a.at || a.text.localeCompare(b.text))
  let summary='',n=0
  for(const event of events){
    const next=summary?summary+'；'+event.text:event.text
    if(next.length>296)break
    summary=next
    n++
  }
  return n<events.length?summary+'；另有 '+(events.length-n)+' 项变化。':summary+'。'
}

export async function inspectIssues(watch:Watch,signal:AbortSignal):Promise<Result> {
  try {
    signal.throwIfAborted()
    requireValue(validIssueSubject(watch.subject))
    const subject=watch.subject.toLowerCase()
    const old=watch.github?.subject===subject?watch.github:undefined
    if(old)requireValue(positive(old.at) && Array.isArray(old.projects) && Array.isArray(old.directory))
    const [owner,name]=subject.split('/') as [string,string]
    const {read,at}=reader(signal)
    const directory:Page<Repo>[]=[]
    if(name.endsWith('*')) {
      const pages=await read('/users/'+owner+'/repos?type=owner&sort=full_name&direction=asc',old?.directory,row=>project(row,owner))
      // Keep page boundaries and ETags without persisting unrelated repositories.
      for(const page of pages)directory.push({...page,rows:page.rows.filter(repo=>repo.name.startsWith(name.slice(0,-1)))})
    }
    const repos=directory.length?flatten(directory):[{id:0,name}]
    requireValue(new Set(repos.map(repo=>repo.name)).size===repos.length)
    const projects:Project[]=[],events:Event[]=[]
    let openIssues=0,openPRs=0
    for(const repo of repos) {
      requireValue(slug.test(repo.name))
      const previous=old?.projects.find(p=>p.id===repo.id && p.name===repo.name)
      const path='/repos/'+owner+'/'+repo.name
      const order='sort=updated&direction=desc'
      const issues=await read(path+'/issues?state=all&'+order,previous?.issues,issue)
      const rows=flatten(issues)
      // The issues endpoint includes PRs but counts only conversation comments.
      // Check edits even on a 304 of the parent. Skip empty feeds entirely.
      const comments=rows.some(i=>i.comments)?
        await read(path+'/issues/comments?'+order,previous?.comments,r=>comment(r,path,false)):[]
      const reviews=rows.some(i=>i.pr)?
        await read(path+'/pulls/comments?'+order,previous?.reviews,r=>comment(r,path,true)):[]
      const current={...repo,issues,comments,reviews}
      const updates=compare(current,previous,old?.at??Infinity,owner)
      if(old)events.push(...updates)
      projects.push(current)
      for(const i of rows)if(i.state==='open')i.pr?openPRs++:openIssues++
    }
    signal.throwIfAborted()
    const github:IssueState={subject,at:Math.max(old?.at??0,at()),directory,projects}
    const text=projects.length?projects.length+' 个公开仓库，未关闭的 Issue '+openIssues+' 个、PR '+openPRs+' 个。':'暂未找到匹配的公开仓库。'
    return {kind:'issues',github,text,...(events.length && {update:summarize(events)})}
  }catch{
    signal.throwIfAborted()
    throw unavailable()
  }
}
