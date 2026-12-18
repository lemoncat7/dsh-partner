import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const mod = await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    'export * from "./anima-reflection.ts"; export {learn} from "./memory.ts"'},
  platform:'node',format:'esm',bundle:true,write:false,
})
const {alignHistory,nativeContext,propose,validReflectionQuote,learn}=await import(
  'data:text/javascript;base64,'+Buffer.from(mod.outputFiles[0].contents).toString('base64'))
const original={id:'cat',key:'cat.name',category:'identity',revision:1,text:'我家猫叫纸团'}
const change={kind:'fact',memoryId:original.id,key:original.key,revision:1,change:'superseded',fact:'我家猫叫年糕'}
const active={
  profile:{emotion:true,policy:'automatic',fixed:[],count:1,notes:[original]},
  context:{current_facts:[original],recent:['近期内容'],summaries:['当日回顾'],evidence:['本人引文']},
  guidance:'官方回复指导',
}

test('social and delivery turns keep the SDK context, omitting only the unavailable tool',()=>{
  const input=JSON.stringify(active)
  for (const silent of [false,true]) {
    const prompt=nativeContext(active,'helo',silent)
    for (const token of ['近期内容','当日回顾','本人引文',original.text,'官方回复指导'])
      assert.equal(prompt.split(token).length,2)
    assert.equal(prompt.split('tool=reflect').length-1,silent?0:1)
    assert.doesNotMatch(prompt,/companions_reflect/)
    if (!silent) {
      assert.match(prompt,/intent（listen.*uncertain）/)
      assert.match(prompt,/mood（calm.*anxious）/)
      assert.match(prompt,/intensity.*disclosure.*整数 0–3/)
    }
  }
  assert.equal(JSON.stringify(active),input)
})

function projected(prompt) {
  const lines=prompt.split('\n')
  const i=lines.findIndex(line=>line.startsWith('Anima Brain · '))
  assert.notEqual(i,-1)
  return JSON.parse(lines[i+1])
}

test('a task uses Brain tone and the owner’s cues without reusing earlier assistant capability claims',()=>{
  const recent=[{source:'main',prompt:'画一只猫',reply:'只能用文字画给你看。'},
    {source:'direct',prompt:'未授权私聊',reply:'收到'},{source:'group',prompt:'旁人消息',reply:''}]
  const turn={...active,context:{...active.context,recent,relationship_note:'very close',axes:{familiarity:0.86}}}
  const before=structuredClone(turn)
  const task={mood:'curious',intent:'practical'}
  const text=nativeContext(turn,'现在能画了吗',true,{task:true,reaction:task})
  assert.deepEqual(projected(text).recent,[{prompt:'画一只猫'}])
  assert.deepEqual(projected(text).response,task)
  assert.deepEqual(projected(text).axes,turn.context.axes)
  assert.match(text,/very close/)
  assert.doesNotMatch(text,/只能用文字|旁人消息|未授权私聊|tool=reflect/)
  assert.match(nativeContext(turn,'现在能画了吗'),/只能用文字/)
  assert.deepEqual(turn,before)
})

test('current reaction is scoped to this turn, only validated labels steer the reply',()=>{
  const turn={...active,profile:{...active.profile,mood:'先前语气'}}
  const reaction={mood:'playful',intent:'answer',quote:'不应重复',text:'不应展示'}
  const original=structuredClone(turn)
  const text=nativeContext(turn,'继续',false,{reflected:true,reaction})
  assert.deepEqual(projected(text).response,{mood:'playful',intent:'answer'})
  assert.deepEqual(projected(text).recent,turn.context.recent)
  assert.doesNotMatch(text,/先前语气|不应|tool=reflect/)
  assert.equal(projected(nativeContext(turn,'继续')).response,undefined)
  const disabled={...active,profile:{...active.profile,emotion:false}}
  assert.deepEqual(projected(nativeContext(disabled,'继续',false,{reaction})).response,{intent:'answer'})
  assert.equal(projected(nativeContext(turn,'继续',false,{reaction:{mood:'invented',intent:'other'}})).response,undefined)
  assert.match(nativeContext(turn,'不要问我',false,{reaction}),/不追问/)
  assert.deepEqual(turn,original)
})

test('the SDK controls familiarity even with an explicit role, without modifying state',()=>{
  const context={...active.context,relationship_note:'Character relationship context: barely acquainted.',
    axes:{trust:0.08,warmth:0.1,familiarity:0.06,tension:0},pad:[0.1,0,0]}
  const turn={...active,context,profile:{...active.profile,mood:'手动心情',life:'作息资料'}}
  const snapshot=structuredClone(turn)
  for (const silent of [true,false]) {
    const prompt=nativeContext(turn,'有你真好',silent)
    assert.match(prompt,/barely acquainted/)
    assert.match(prompt,/熟悉程度、信任和表达的分寸以 Anima Brain 为准/)
    for (const token of ['官方回复指导','手动心情','作息资料']) assert.ok(prompt.includes(token))
    const view=projected(prompt)
    assert.deepEqual(view.axes,context.axes)
    assert.deepEqual(view.pad,context.pad)
    assert.equal(view.relationship_note,context.relationship_note)
    assert.equal(projected(nativeContext(turn,'你好',silent)).relationship_note,context.relationship_note)
  }
  assert.deepEqual(turn,snapshot)
})

test('only exact main exchanges already spoken are deduplicated, newest first and once per pair',()=>{
  const pair={prompt:'周六见？',reply:'好呀。'}
  const match={...pair,source:'main',at:1}
  const recent=[
    match,{...match,reply:'再看看。'},{...match,prompt:'明天见？'},
    {...match,source:'group'},{...match,reply:'好…'},{...match,at:2},
  ]
  const context={...active.context,recent}
  const snapshot=structuredClone(context)
  const render=(spoken=[])=>projected(nativeContext({...active,context},'继续',true,{history:alignHistory(recent,spoken,'UTC')}))
  assert.deepEqual(render([pair]).recent,recent.slice(0,-1))
  assert.deepEqual(render([pair,pair]).recent,recent.slice(1,-1))
  assert.deepEqual(render([{prompt:'明天见？',reply:'再看看。'}]).recent,recent)
  assert.deepEqual(render([{...pair,reply:'好呀。哈哈'}]).recent,recent)
  assert.deepEqual(render().recent,recent)
  assert.deepEqual(context,snapshot)
  const only={...active,context:{...context,recent:[match]}}
  const result=projected(nativeContext(only,'继续',false,{history:alignHistory(only.context.recent,[pair],'UTC')}))
  assert.equal(result.recent,undefined)
  assert.deepEqual(result.evidence,context.evidence)
  assert.deepEqual(result.summaries,context.summaries)
  assert.deepEqual(result.current_facts,context.current_facts)
})

test('reflection instructions appear only before an eligible first submission',()=>{
  const ordinary=nativeContext(active,'你愿意吗')
  assert.match(ordinary,/tool=reflect/)
  assert.doesNotMatch(ordinary,/memoryId|superseded/)
  assert.match(nativeContext(active,'我家猫现在叫年糕'),/memoryId/)
  for (const text of ['他说“请记住”','请不要记录这次交流','']) {
    assert.doesNotMatch(nativeContext(active,text),/tool=reflect/)
  }
  const next=nativeContext(active,'我家猫现在叫年糕',false,{reflected:true})
  assert.doesNotMatch(next,/tool=reflect|memoryId/)
  assert.deepEqual(projected(next),projected(ordinary))
})

test('the original cue is the only source for short questions and reactions',()=>{
  for(const input of ['累','好累','👍','能陪我吗？','我好累，你能陪我吗','我只是开玩笑','你误会了','别再问了']) {
    const raw={intent:'listen',cue:'我们去过冰岛',uncertainty:'一次虚构的旅行',mood:'tender',
      intensity:1,trust:2,warmth:3,tension:1,disclosure:1,kind:'fact',fact:input,key:'trip'}
    assert.ok(validReflectionQuote(input,input),input)
    const {hint,request}=propose(raw,input,input,active)
    assert.equal(hint.kind,undefined)
    assert.deepEqual(request,{
      attunement:{intent:'listen',user_cue:input,source_quote:input},
      appraisal:{emotion:'tender',source_quote:input,intensity:1,trust:0,warmth:0,tension:0,disclosure:0},
    })
  }
})

test('a valid substring cannot override the speaker, privacy or quote boundaries',()=>{
  for(const [input,quote] of [
    ['累',''],['累','累了'],['今天好累','今累'],['不要记录，我好累','累'],
    ['他告诉我，我好累','我好累'],['假设他说累','累'],['“我好累”','累'],['验证码 123456','123456'],
    ['a\nb','a\nb'],['\u202ea','\u202ea'],['很'.repeat(161),'很'.repeat(161)],
  ]) {
    assert.equal(validReflectionQuote(input,quote),false,input)
    assert.throws(()=>propose({intent:'listen'},input,quote,active))
  }
})

test('a bad correction, old revision or change of subject does not discard a valid reaction',()=>{
  for (const [input,overrides={}] of [
    ['我朋友的猫现在叫年糕'],['我家的另一只猫现在叫年糕'],['我家猫现在叫年糕卷'],
    ['我没有说我家猫叫年糕，别更新资料'],['我家猫现在叫年糕吗？'],['我家猫现在叫年糕，别改动'],
    ['猫现在叫年糕'],['朋友的猫改名了，以前叫纸团，现在叫年糕'],
    ['我家猫现在叫年糕',{revision:2}],['我家猫现在叫年糕',{key:'other'}],
    ['我家猫现在叫年糕',{kind:'preference'}],['我家猫现在叫年糕',{memoryId:'other'}],
  ]) {
    const {request,hint}=propose({...change,...overrides,intent:'answer',mood:'curious'},input,'叫年糕',active)
    assert.equal(request.corrections,undefined,input)
    assert.equal(request.memories,undefined,input)
    assert.equal(hint.kind,undefined,input)
    assert.equal(request.appraisal.emotion,'curious')
    assert.equal(request.attunement.intent,'answer')
  }
})

test('the exact subject or a unique pair of old and new values supports a revision',()=>{
  for (const input of ['我家猫现在叫年糕','更正，我家猫叫年糕','我家猫改名叫年糕',
    '猫改名啦，帮我更新一下。现在叫年糕，纸团是它以前的名字。','猫改名了，以前叫纸团，现在叫年糕']) {
    const {request}=propose(change,input,input,active)
    assert.equal(request.corrections[0].draft.text,change.fact)
    assert.equal(request.corrections[0].draft.source_quote,input)
  }
  const ambiguous={...active,profile:{...active.profile,notes:[original,{text:'我朋友的猫叫纸团'}]}}
  const input='猫改名了，以前叫纸团，现在叫年糕'
  assert.throws(()=>propose(change,input,input,ambiguous))
})

test('both learning paths respect challenges to a guessed preference',()=>{
  for (const s of ['我喜欢草莓是你猜的','我喜欢草莓是你自己编的','我喜欢草莓对吧','我喜欢草莓是个误会了']) {
    assert.deepEqual(learn([],'automatic',s,'test',1),[])
    const {request}=propose({intent:'repair',kind:'preference',key:'fruit',fact:s},'记住'+s,s,active)
    assert.equal(request.memories,undefined)
  }
  for (const s of ['我喜欢草莓','我不喜欢草莓']) {
    assert.equal(learn([],'automatic',s,'test',1)[0].status,'active')
    const {request}=propose({intent:'answer',kind:'preference',key:'fruit',fact:s},'记住'+s,s,active)
    assert.equal(request.memories[0].text,s)
  }
})

test('personal interests reach Brain without weakening explicit requests not to record them',()=>{
  const input='我特别喜欢收集车票'
  assert.ok(validReflectionQuote(input,input))
  for(const text of ['卡特 别记录我的资料','别收集我的资料','特别提醒你，别记录','我特别喜欢收集车票，别存下来','请不要记录我喜欢收集车票','请别记住这件事'])
    assert.equal(validReflectionQuote(text,text),false,text)
  const {request}=propose({intent:'answer',mood:'curious',intensity:2,disclosure:2},input,input,active)
  assert.equal(request.appraisal.disclosure,2)
  assert.equal(request.appraisal.source_quote,input)
  assert.equal(request.memories,undefined)
  for(const intent of ['repair','uncertain','space','playful']){
    const neutral=propose({intent,mood:'warm',intensity:1,disclosure:3,trust:2},input,input,active)
    assert.equal(neutral.request.appraisal.disclosure,0)
    assert.equal(neutral.request.appraisal.trust,0)
  }
})
