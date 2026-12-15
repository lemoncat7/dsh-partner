import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export { Roster } from './roster.ts'; export { channelReply } from './channel-reply.ts'; export { channelMemories } from './account-memory.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,channelReply,channelMemories}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const entry={id:'new-synthetic',name:'青禾',group:'female'}
const {id}=entry
const account={channel:'qq',connectionId:'robot',senderId:'owner'}
const direct={...account,kind:'direct',admitted:true,authorVerified:true}
const group={...direct,kind:'group',groupId:'room'}

function setup(t) {
  const roster=new Roster(':memory:')
  t.after(()=>roster.close())
  roster.change('save',{entry,creating:true},'test')
  const grant={...account,database:roster.database,partner:id,groups:['room'],enabled:true,allowDirect:true}
  return {
    roster,
    edit:patch=>roster.change('mind',{id,version:roster.mindVersion(id),...patch},'test'),
    read:(event=direct,prompt='你好')=>roster.accountContext(id,grant,event,prompt),
    deliver:(text,event=direct)=>roster.rememberDelivery(id,grant,event,text),
  }
}

async function system(context,prompt,audience='direct') {
  let captured
  const services={
    agentDefaultModel:{currentSelection:()=>({provider:'mock',model:'mock'})},
    llm:{async *stream(options) {
      captured=options.system
      yield {type:'text-delta',text:'好。'}
      yield {type:'finish',reason:{kind:'stop'}}
    }},
  }
  await channelReply({get:name=>services[name]},{entry,identity:{},history:[],audience,prompt,...context},new AbortController().signal)
  return captured
}

test('direct habits require approval even in automatic mode, never counting group, transient or paused input',t=>{
  const {roster,edit,read,deliver}=setup(t)
  edit({op:'policy',policy:'automatic'})
  const before=roster.revision
  deliver('以后别分析我',group)
  deliver('以后少追问',{...direct,senderId:'other'})
  for(const text of ['这次少追问','朋友说以后少追问','今天好','以后少追问，别记住'])deliver(text)
  assert.equal(roster.revision,before)
  deliver('以后不要给我建议')
  const [n]=roster.mind(id).notes
  assert.equal(n.source,'direct')
  assert.equal(n.style,true)
  assert.equal(n.status,'pending')
  assert.equal(n.quote,'以后不要给我建议')
  assert.equal(n.turnSeq,undefined)
  assert.deepEqual(read().notes,[])
  edit({op:'confirm',noteId:n.id})
  assert.deepEqual(read().notes,[{kind:'style',text:n.text}])
  assert.deepEqual(read(group).notes,[])
  assert.ok(roster.context(id,'你好').includes(n.text))
  const revision=roster.revision
  deliver('以后不要给我建议')
  assert.equal(roster.revision,revision)
  edit({op:'policy',policy:'paused'})
  const paused=roster.revision
  deliver('以后回复简短一点')
  assert.equal(roster.revision,paused)
  assert.deepEqual(read().notes,[])
})

test('native and private turns share the same habit counter without reusing session sequence numbers',t=>{
  const {roster,deliver}=setup(t)
  const {session}=roster.reserveChat(id,'test')
  roster.finishChat(id,session,'test')
  const turn=(prompt,n)=>roster.complete({sessionId:session,key:session+':'+n,prompt,reply:'好。',at:Date.now()})
  deliver('少追问')
  deliver('少追问',group)
  turn('不要追问',1)
  turn('不要追问',1)
  assert.deepEqual(roster.mind(id).notes,[])
  deliver('别一直追问')
  const [first]=roster.mind(id).notes
  assert.equal(first.repetitions,3)
  assert.equal(first.source,'direct')
  assert.equal(first.turnSeq,undefined)
  deliver('说重点')
  deliver('答简短一点')
  turn('回复简短一点',2)
  const last=roster.mind(id).notes.find(n=>n.turnSeq===2)
  assert.equal(last.repetitions,3)
  assert.equal(last.source,'conversation')
  assert.equal(last.status,'pending')
})

test('grants reject relationships, sensitive data and dedicated aliases, and stale grants remain revocable',t=>{
  const {roster,edit,read}=setup(t)
  const grant=noteId=>edit({op:'group',noteId,enabled:true})
  const add=(kind,text)=>edit({op:'add',kind,text}).notes.find(n=>n.text===text)
  const style=add('style','陪星河一起慢慢聊')
  grant(style.id)
  assert.deepEqual(read(group).notes,[{kind:'style',text:style.text}])
  roster.change('save',{entry,version:1,identity:{address:'星河',initialRelation:'我的老同桌'}},'test')
  const blocked=roster.mind(id).notes[0]
  assert.equal(blocked.groupEligible,false)
  assert.equal(blocked.groupAllowed,true)
  assert.throws(()=>grant(style.id),/私密/)
  assert.deepEqual(read(group).notes,[])
  const removed=edit({op:'group',noteId:style.id,enabled:false}).notes[0]
  assert.equal(removed.groupAllowed,undefined)
  assert.equal(removed.groupEligible,false)
  for(const [kind,text] of [['relationship','相识许久'],['fact','我住在春天街'],['fact','我的老同桌'],
                           ['style','跟星 河说话时简短一些'],['event','请保密这个细节']]) {
    const n=add(kind,text)
    assert.equal(n.groupEligible,false)
    const rev=roster.revision
    assert.throws(()=>grant(n.id),/私密/)
    assert.equal(roster.revision,rev)
  }
  assert.deepEqual(read(group).notes,[])
  assert.ok(read().notes.some(n=>n.text===style.text))
  roster.change('remove',{id},'test')
  assert.deepEqual(read(),{notes:[]})
})

test('topic evidence beats unrelated recency after projection and cannot resurrect expired or private entries',async()=>{
  const note=(text,patch={})=>({id:text,kind:'fact',text,pinned:false,groupAllowed:true,status:'active',at:1,...patch})
  const notes=[
    note('我喜欢吃芒果',{kind:'preference'}),
    note('固定事项',{pinned:true}),
    note('先听我说',{kind:'boundary',style:true}),
    note('不要剧透',{kind:'boundary'}),
    note('芒果过期',{expiresAt:50}),note('芒果私密',{groupAllowed:false}),note('芒果传闻',{status:'pending'}),
    note('芒果关系',{kind:'relationship'}),note('叫我芒果',{kind:'boundary',style:true}),
    ...Array.from({length:20},(_,i)=>note('手账第'+i+'页',{at:i+2})),
  ]
  const allowed=channelMemories(notes,'review','group',50)
  assert.ok(allowed.findIndex(n=>n.text==='我喜欢吃芒果')>=7)
  const context=await system({notes:allowed},'我喜欢吃芒果吗？','group')
  const lines=context.split('\n').filter(line=>line.startsWith('{"kind":'))
  assert.equal(lines.length,7)
  assert.ok(lines.join('\n').length<=1400)
  assert.equal(JSON.parse(lines[0]).text,'我喜欢吃芒果')
  for(const value of ['固定事项','先听我说','不要剧透'])assert.ok(context.includes(value))
  assert.doesNotMatch(context,/芒果过期|芒果私密|芒果传闻|芒果关系|叫我芒果/)
  const crowded=Array.from({length:20},(_,i)=>({kind:'boundary',text:'约定'+i+'花'.repeat(360)}))
  const directSystem=await system({notes:[...crowded,...allowed]},'芒果')
  assert.match(directSystem,/我喜欢吃芒果/)
})

test('only a verified private sender receives enabled tone, with current requests ahead of mood and no writes',async t=>{
  const {roster,edit,read}=setup(t)
  edit({op:'mood',mood:'playful'})
  const revision=roster.revision
  const normal=read()
  assert.match(await system(normal,'你好'),/伙伴此刻俏皮/)
  const prompt='我好累，先听我说完'
  const cue=await system(read(direct,prompt),prompt)
  assert.match(cue,/给对方留空间/)
  assert.doesNotMatch(cue,/伙伴此刻俏皮/)
  assert.equal(read(group).tone,undefined)
  assert.equal(read({...direct,authorVerified:false}).tone,undefined)
  assert.doesNotMatch(await system(normal,'你好','group'),/伙伴此刻俏皮/)
  assert.equal(roster.revision,revision)
  edit({op:'emotion',enabled:false})
  assert.ok(!read().tone)
  edit({op:'emotion',enabled:true})
  edit({op:'policy',policy:'paused'})
  assert.ok(!read().tone)
})
