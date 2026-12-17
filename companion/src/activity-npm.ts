import { createHash } from 'node:crypto'

type Watch={subject:string;fingerprint?:string}
type Report={kind:'change';text:string;fingerprint:string}
type Result=Report|{kind:'failed'}
type Row=Record<string,unknown>
type Sample={name:string;days:Map<string,number>;end:string;releases:Set<string>;first:string}
type Range={scope:string;prefix:string}

const registry='https://registry.npmjs.org', downloads='https://api.npmjs.org/downloads/range/last-month/'
const limit=20, day=86_400_000
const exact=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
function parse(subject:string):Range|string[]|undefined {
  if(typeof subject!=='string' || !subject || subject.length>180 || /[^a-z0-9@./_*, -]/.test(subject))return
  const match=subject.match(/^(@[a-z0-9][a-z0-9._-]*)(?:\/([a-z0-9][a-z0-9._-]*)?\*)?$/)
  if(match)return {scope:match[1]!,prefix:match[2]??''}
  const names=subject.split(',').map(value=>value.trim())
  if(names.length<=limit && names.every(value=>exact.test(value)) && new Set(names).size===names.length)
    return names.sort()
}
export function validNpmSubject(subject:string):boolean {return !!parse(subject)}

function check(value:unknown):asserts value {
  if(!value)throw Error('npm 公开数据不完整。')
}
function object(value:unknown):value is Row {return !!value && typeof value==='object' && !Array.isArray(value)}
function date(value:unknown) {
  check(typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) && iso(Date.parse(value))===value)
  return value
}
const iso=(at:number)=>new Date(at).toISOString().slice(0,10)
const count=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0

// Never follow a registry-provided URL, run package code or forward credentials.
async function read(url:string,signal:AbortSignal) {
  signal.throwIfAborted()
  const active=AbortSignal.any([signal,AbortSignal.timeout(8_000)])
  const response=await fetch(url,{signal:active,credentials:'omit',redirect:'error',headers:{accept:'application/json'}})
  const sizeLimit=4*1024*1024
  if(response.status!==200 || !response.body || Number(response.headers.get('content-length'))>sizeLimit){
    await response.body?.cancel()
    throw Error('npm 公开接口暂不可用。')
  }
  const reader=response.body.getReader(),chunks:Uint8Array[]=[]
  let size=0
  try {
    for(;;) {
      active.throwIfAborted()
      const {value,done}=await reader.read()
      if(done)break
      if((size+=value.byteLength)>sizeLimit){await reader.cancel();check(false)}
      chunks.push(value)
    }
  } finally {reader.releaseLock()}
  active.throwIfAborted()
  const row:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  check(object(row))
  return row
}

// Search is fuzzy. Match the exact scope again and fail on a partial catalog.
async function discover({scope,prefix}:Range,signal:AbortSignal) {
  const names=new Set<string>()
  const page=await read(registry+'/-/v1/search?text='+encodeURIComponent(scope)+'&size=250',signal)
  check(Array.isArray(page.objects) && count(page.total) && page.total===page.objects.length && page.total<=250)
  for(const item of page.objects){
    check(object(item) && object(item.package) && typeof item.package.name==='string')
    const name=item.package.name
    if(!name.startsWith(scope+'/'+prefix))continue
    check(exact.test(name) && name.length<=214 && !names.has(name))
    names.add(name)
  }
  check(names.size && names.size<=limit)
  return [...names].sort()
}

async function sample(name:string,discovered:boolean,signal:AbortSignal):Promise<Sample|undefined> {
  const meta=await read(registry+'/'+name.replace('/','%2f'),signal)
  check(meta.name===name && meta.private!==true && object(meta.time))
  if(discovered && name.includes('/dsh-')) {
    // A model, UI library or platform runtime can share the same prefix.
    // Only packages that declare a DSH plugin enter a discovered DSH set.
    const tags=meta['dist-tags']
    check(object(tags) && typeof tags.latest==='string' && object(meta.versions))
    const latest=meta.versions[tags.latest]
    check(object(latest))
    if(!object(latest.dsh) || !(object(latest.dsh.bundle) || object(latest.dsh.client)))return
  }
  const releases=new Set<string>()
  let first=''
  for(const [key,time] of Object.entries(meta.time)){
    if(key==='modified' || key==='created')continue
    check(typeof time==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(time))
    const released=date(time.slice(0,10))
    check(iso(Date.parse(time))===released)
    if(!first || released<first)first=released
    releases.add(released)
  }
  check(first)
  // npm's rolling range ends on its last published day. An explicit query
  // for yesterday can return a provisional zero before that day is ready.
  const stats=await read(downloads+name,signal)
  check(stats.package===name && Array.isArray(stats.downloads) && stats.downloads.length<=31)
  const end=date(stats.end),start=Date.parse(date(stats.start))
  const days=new Map<string,number>()
  for(const item of stats.downloads) {
    check(object(item) && item.day===iso(start+days.size*day) && count(item.downloads))
    days.set(item.day,item.downloads)
  }
  check(days.has(end) && end===iso(start+(days.size-1)*day))
  return {name,end,days,releases,first}
}

function report(samples:Sample[],today:number):Report {
  check(samples.length)
  samples.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
  const at=iso(Math.min(today-day,...samples.map(p=>Date.parse(p.end))))
  const scope=samples[0]!.name.split('/')[0]+'/'
  const common=samples.every(p=>p.name.startsWith(scope))
  const groups=[{sum:0,items:[] as string[]},{sum:0,items:[] as string[]}]
  const records=samples.map(({name,days,releases,first})=>{
    const n=days.get(at),released=releases.has(at)
    check(first<=at && count(n))
    const group=groups[released?0:1]!
    group.sum+=n
    group.items.push((common?name.slice(scope.length):name)+' '+n.toLocaleString('en-US'))
    return [name,n,released]
  })
  const total=groups[0]!.sum+groups[1]!.sum
  check(count(total))
  const lines=['npm · '+at+' UTC · '+samples.length+' 包共 '+total.toLocaleString('en-US')+' 次下载']
  const labels=['发版日（可能含存量更新）','非发版日（粗估新下载）']
  for(const [i,g] of groups.entries()) {
    lines.push(labels[i]+' '+g.sum.toLocaleString('en-US')+' 次')
    if(g.items.length)lines.push(g.items.join('、'))
  }
  lines.push('仅按下载量估算，不等于独立用户数。')
  const text=lines.join('\n')
  check(text.length<=512)
  const hash=createHash('sha256').update(JSON.stringify(records)).digest('hex')
  return {kind:'change',text,fingerprint:'npm:'+at+':'+hash}
}

// Share one in-flight public sweep per subject. Two readers cover all
// package metadata and counts. A failed member invalidates the entire day.
const pending=new Map<string,Promise<Report>>()
async function sweep(target:Range|string[],signal:AbortSignal) {
  const stop=new AbortController(),today=Date.now()
  const active=AbortSignal.any([signal,stop.signal,AbortSignal.timeout(40_000)])
  try {
    const names=Array.isArray(target)?target:await discover(target,active)
    const queue=names.values(),samples:Sample[]=[]
    async function worker() {
      for(const name of queue) {
        const row=await sample(name,!Array.isArray(target),active)
        if(row)samples.push(row)
      }
    }
    await Promise.all([worker(),worker()])
    active.throwIfAborted()
    return report(samples,today)
  } finally {stop.abort()}
}

export async function inspectNpm(watch:Watch,signal:AbortSignal):Promise<Result> {
  try {
    signal.throwIfAborted()
    const target=parse(watch.subject)
    check(target)
    const key=JSON.stringify(target)
    let work=pending.get(key)
    if(!work) {
      work=sweep(target,signal).finally(()=>pending.delete(key))
      pending.set(key,work)
    }
    const result=await work
    signal.throwIfAborted()
    const last=watch.fingerprint?.match(/^npm:(\d{4}-\d\d-\d\d):/)
    check(!last || result.fingerprint.slice(4,14)>=last[1]!)
    return result
  } catch {return {kind:'failed'}}
}
