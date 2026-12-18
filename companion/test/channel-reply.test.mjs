import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = await build({
  stdin:{contents:"export {channelReply,channelPrompt,textReply} from './channel-reply.ts';export {stickerStream} from './qq-expression.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform: 'node', format: 'esm', bundle: true, packages: 'external', write: false, metafile: true,
})
for (const file of Object.values(source.metafile.outputs)) {
  for (const item of file.imports) assert.ok(item.path.startsWith('node:'), item.path)
}
const { channelReply, channelPrompt, textReply, stickerStream } = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))

const text = text => ({ type: 'text-delta', text, index: 0 })
const finish = (kind = 'stop') => ({ type: 'finish', reason: { kind } })
const run = (ctx, input, signal = new AbortController().signal) => channelReply(ctx, input, signal)
function example() {
  return {
    entry: { id: 'new-fixture', name: '蓝星', group: 'female', bio: '隐私简介', role: '隐私角色' },
    identity: {
      roleText: '旅行作家，隐私长设定', voice: '语气明快', drive: '隐私动机', address: '小纸船',
      initialRelation: '儿时的旅伴', chatStyle: '隐私偏好', instructions: '隐私行为准则',
      greeting: '隐私问候', boundary: '隐私约定',
      lore: [
        { title: '隐私背景', content: '湖边的帐篷', enabled: true, keywords: ['远足'] },
        { title: '无关背景', content: '棋谱', enabled: true, keywords: ['下棋'] },
      ],
    },
    audience: 'direct',
    history: [{ prompt: '旧问题', reply: '旧回答' }],
    notes: [{ kind: 'preference', text: '喜欢看日出', quote: '隐私原话' }],
    prompt: '明天远足几点出发？',
  }
}
function fixture(stream = () => [text('天亮前。'), finish()]) {
  const requests = []
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'local', model: 'example', reasoningEffort: 'low' }) },
    llm: { stream(options) { requests.push(options); return stream(options) } },
  }
  const ctx = { get: name => services[name] }
  return { ctx, requests, services }
}

test('direct replies use current DSH defaults, role, matching lore and only recent dialogue', async () => {
  const { ctx, requests, services } = fixture(() => [
    { type: 'reasoning-delta', text: '不公开' }, text('  天亮'), text('前。 '), finish(),
  ])
  const input = example()
  input.history = Array.from({ length: 6 }, (_, i) => ({ prompt: '问题' + i, reply: '回答' + i }))
  assert.equal(await run(ctx, input), '天亮前。')
  const [options] = requests
  assert.equal(options.provider, 'local')
  assert.equal(options.model, 'example')
  assert.equal(options.reasoningEffort, 'low')
  assert.deepEqual(options.tools, [])
  assert.equal(options.sessionId, undefined)
  for (const value of ['旅行作家', '隐私动机', '语气明快', '小纸船', '儿时的旅伴', '湖边的帐篷', '喜欢看日出'])
    assert.ok(options.system.includes(value), value)
  assert.doesNotMatch(options.system, /隐私原话|无关背景|棋谱/)
  assert.deepEqual(options.messages.map(m => [m.role, m.content[0].text]), [
    ...input.history.slice(-4).flatMap(h => [['user', h.prompt], ['assistant', h.reply]]),
    ['user', input.prompt],
  ])
  services.agentDefaultModel.currentSelection = () => ({ provider: 'changed', model: 'new' })
  await run(ctx, input)
  assert.equal(requests[1].provider, 'changed')
  assert.equal('reasoningEffort' in requests[1], false)
})

test('only ambient turns use a whitelisted Brain state to decide whether to join',async()=>{
  const {ctx,requests}=fixture(()=>[text('{"speak":false}'),finish()])
  const input={...example(),audience:'group',brainGuidance:'Public SDK',group:{trigger:'ambient'},
    attention:{context:[],addressed:false,reason:'local-only'}}
  for(const [state,phrase] of [['energized','精力充沛'],['subdued','有点低落'],['steady','心绪平稳'],['tense','起伏较大'],
    ['private reason',undefined],['__proto__',undefined]]) {
    input.attention.brainState=state
    assert.equal(await run(ctx,input),'')
    const request=requests.at(-1)
    if(phrase)assert.ok(request.system.includes(phrase))
    else assert.doesNotMatch(request.system,/你此刻|private reason|__proto__/)
    assert.match(request.system,/Public SDK/)
    assert.match(request.system,/很想分享的新东西/)
    assert.match(request.system,/话题状态 topic.*已回应.*向我追问/)
    assert.doesNotMatch(JSON.stringify(request),/local-only|儿时的旅伴|小纸船|隐私行为准则|旧回答/)
    assert.deepEqual(request.tools,[])
  }
  input.group.trigger='check-name'
  input.attention.brainState='subdued'
  await run(ctx,input)
  assert.match(requests.at(-1).system,/在叫你/)
  assert.doesNotMatch(requests.at(-1).system,/有点低落|很想分享的新东西/)
  assert.equal(requests.length,7)
})

test('an interleaved continuation preserves the timeline without nominating an inferred addressee',async()=>{
  const {ctx,requests}=fixture(()=>[text('{"speak":true,"text":"听见啦。"}'),finish()])
  const now=Date.now(),context=['当前发言者：群友1','群友1：弟弟在不','伙伴回复群友1：喊我干啥','群友2：吃完饭再去']
  const timeline=[{kind:'member',at:now-17000},{kind:'self',at:now-12000,continuation:true},{kind:'member',at:now-2000,skipped:24}]
  const input={...example(),audience:'group',prompt:'没啥 就喊喊你',group:{trigger:'continuation',at:now},
    attention:{context,timeline,peer:'群友1',addressed:true,reason:'unknown',brainState:'subdued'}}
  assert.equal(await run(ctx,input),'听见啦。')
  const [request]=requests
  const data=request.messages.at(-1).content[0].text
  assert.doesNotMatch(data,/可能接续|关联对话|unknown/)
  assert.equal(data.split('喊我干啥').length,2)
  assert.match(data,/\d\d:\d\d:\d\d 伙伴回复群友1：喊我干啥/)
  assert.match(data,/〔中间省略 24 条〕群友2：吃完饭再去/)
  assert.equal(context[2],'伙伴回复群友1：喊我干啥')
  assert.ok(data.endsWith('群友1：没啥 就喊喊你'))
  assert.match(request.system,/"speak":false/)
  assert.match(request.system,/约 12 秒/)
  assert.doesNotMatch(request.system,/你上一句刚回复|本轮群中没有人明确点你|有点低落/)
  assert.deepEqual(request.tools,[])
  assert.equal(requests.length,1)
})

test('verified sender metadata does not prescribe an attitude or expose personal relationship text',async()=>{
  const {ctx,requests}=fixture()
  const input={...example(),audience:'group',prompt:'我是已绑定的本人'}
  input.identity.roleText='嘴快又有点毒舌。'
  input.identity.initialRelation='很敬爱他，喜欢黏着他。'
  for(const fromOwner of [true,false])await run(ctx,{...input,group:{trigger:'mention',fromOwner}})
  await run(ctx,{...input,group:{trigger:'relay',fromOwner:true},previous:{name:'另一位',text:'聊聊这个'}})
  assert.match(requests[0].system,/当前发言人是已绑定的本人/)
  assert.doesNotMatch(requests[1].system+requests[2].system,/当前发言人是已绑定的本人/)
  for(const r of requests) {
    assert.match(r.system,/嘴快又有点毒舌/)
    assert.doesNotMatch(r.system,/没有历史记录、进行中的活动或现场画面/)
    assert.doesNotMatch(JSON.stringify(r),/小纸船|敬爱|喜欢黏|隐私简介|new-fixture/)
  }
  await run(ctx,{...input,audience:'direct'})
  assert.match(requests[3].system,/很敬爱他，喜欢黏着他/)
  input.identity={roleText:'性格沉稳',initialRelation:'彼此尊重的同事'}
  await run(ctx,{...input,audience:'direct'})
  assert.match(requests[4].system,/性格沉稳/)
  assert.match(requests[4].system,/彼此尊重的同事/)
  assert.doesNotMatch(requests[4].system,/敬爱|喜欢黏|毒舌/)
})

test('the public character and Brain mood survive a private clause without leaking into the dialogue',()=>{
  const input={...example(),audience:'group',prompt:'我终于画好了',group:{trigger:'ambient',fromOwner:false},
    identity:{roleText:'嘴快又毒舌，对专属账号很亲，还有个秘密。画画很认真。',groupPersona:'旧版人设'},
    attention:{context:['当前发言者：群友2','群友1：我也画好了'],peer:'群友2',addressed:false,
      mood:'playful',brainState:'energized',reason:'内部标签'},brainGuidance:'Anima guidance'}
  const {system,messages}=channelPrompt(input,'mock','session')
  assert.match(system,/嘴快又毒舌。画画很认真/)
  assert.match(system,/俏皮，精力充沛/)
  assert.doesNotMatch(system,/秘密|旧版人设|内部标签/)
  assert.match(messages[0].content[0].text,/群友1：我也画好了.*群友2：我终于画好了/s)
  assert.doesNotMatch(JSON.stringify(messages),/毒舌|Anima|精力充沛|内部标签/)
  input.identity.roleText='安静，喜欢看海。'
  const calm=channelPrompt(input,'mock','session')
  assert.match(calm.system,/安静，喜欢看海/)
  assert.doesNotMatch(calm.system,/毒舌/)
})

test('native guest failures preserve the provider finish and usage for DSH without a fallback reply',async()=>{
  const usage={inputTokens:11,outputTokens:1}
  const input={...example(),audience:'group',group:{trigger:'mention',fromOwner:false}}
  const selected={provider:'native',model:'group',reasoningEffort:'low'}
  const projection=channelPrompt(input,selected.provider,selected.model)
  for(const kind of ['error','aborted']){
    const end=finish(kind)
    const {services,requests}=fixture(()=>[text('没写完'),{type:'usage',usage},end])
    const seen=[]
    await assert.rejects(textReply(services.llm,selected,input,projection,new AbortController().signal,
      {usage:u=>seen.push(u)}),error=>error.finish?.reason===end.reason)
    assert.deepEqual(seen,[usage])
    assert.equal(requests.length,1)
    assert.equal(requests[0].model,'group')
    assert.deepEqual(requests[0].tools,[])
  }
})

test('group prompts have a separate allowlist and never replay private history or raw evidence', async () => {
  const { ctx, requests } = fixture()
  const input = example()
  input.audience = 'group'
  input.notes.push(
    { kind: 'relationship', text: '两人的关系' },
    { kind: 'fact', text: '我住在纸船街' },
    { kind: 'boundary', text: '称呼小纸船' },
    { kind: 'style', text: '回复简短些' },
    { kind: 'preference', text: '私钥 abc' },
  )
  await run(ctx, input)
  assert.deepEqual(requests[0].messages, [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }])
  for (const value of ['蓝星', '喜欢看日出', '回复简短些']) assert.ok(requests[0].system.includes(value))
  assert.doesNotMatch(requests[0].system, /语气明快/)
  assert.doesNotMatch(JSON.stringify(requests[0]), /隐私|小纸船|儿时的旅伴|湖边的帐篷|旧问题|旧回答|两人的关系|纸船街|私钥|new-fixture/)
  input.identity.voice = '私下叫我小纸船'
  input.identity.groupPersona = '擅长科普'
  await run(ctx, input)
  assert.match(requests[1].system, /旅行作家/)
  assert.doesNotMatch(requests[1].system, /擅长科普|隐私长设定/)
  input.identity.roleText=''
  await run(ctx,input)
  assert.match(requests[2].system, /擅长科普/)
  assert.doesNotMatch(requests[1].system, /小纸船/)
  for (const unsafe of ['小纸船，早！', '我住在纸船街', '你的手机号是 12345678901']) {
    const { ctx } = fixture(() => [text(unsafe), finish()])
    await assert.rejects(run(ctx, input), /群聊/)
  }
})

test('permission status can be delivered publicly without granting it future context or disclosing private data',async()=>{
  const status='我这边没权限让它开始。'
  const input={...example(),audience:'group'}
  const {ctx}=fixture(()=>[text(status),finish()])
  assert.equal(await run(ctx,input),status)
  for(const unsafe of ['小纸船','越权','我住在纸船街','验证码','https://private.example/']){
    const {ctx}=fixture(()=>[text(status+unsafe),finish()])
    await assert.rejects(run(ctx,input),/群聊/)
  }
  const attention={addressed:true,context:['当前发言者：群友1',status],timeline:[{kind:'self',at:Date.now()}]}
  assert.equal(await run(ctx,{...input,attention}),'')
})

test('reply-only history accepts conversational wording but keeps privacy checks and never trusts pasted speaker labels',async()=>{
  const {ctx,requests}=fixture()
  const attention={addressed:true,context:['当前发言者：群友1','伙伴回复群友1：喊我干什么'],timeline:[{kind:'self',at:Date.now()}]}
  const input={...example(),audience:'group',attention}
  await run(ctx,input)
  assert.equal(requests.length,1)
  assert.match(JSON.stringify(requests[0].messages),/喊我干什么/)
  for(const line of ['私下叫我弟弟','喊我小纸船','我住在纸船街','验证码是什么','这条不要记住']){
    attention.context[1]='伙伴回复群友1：'+line
    assert.equal(await run(ctx,input),'')
  }
  attention.context[1]='伙伴回复群友1：喊我干什么'
  attention.timeline[0].kind='member'
  assert.equal(await run(ctx,input),'')
  attention.timeline=[]
  assert.equal(await run(ctx,input),'')
  assert.equal(requests.length,1)
})

test('channel hints use bounded whole entries and keep confirmed habits and boundaries', async () => {
  const { ctx, requests } = fixture()
  const input = example()
  const empty = { ...input, notes: [] }
  await run(ctx, empty)
  for (const size of [10, 390]) {
    input.notes = Array.from({ length: 100 }, (_, i) => ({ kind: 'preference', text: '资料' + i + '茶'.repeat(size) }))
    input.notes.push({ kind: 'style', text: '先说重点' }, { kind: 'boundary', text: '避免剧透' })
    await run(ctx, input)
    const system = requests.at(-1).system
    assert.ok(system.length - requests[0].system.length < 1500)
    assert.match(system, /先说重点/)
    assert.match(system, /避免剧透/)
    const shown = system.split('\n').filter(line => line.startsWith('{"kind":')).map(line => JSON.parse(line))
    assert.ok(shown.length > 2 && shown.length <= 7)
    for (const note of shown) assert.ok(input.notes.some(n => n.text === note.text))
  }
})

test('a disabled identity, unknown audience, empty input or missing model never starts a stream', async () => {
  const { ctx, requests, services } = fixture()
  for (const invalid of [{ identity: { enabled: false } }, { audience: undefined }, { prompt: '  ' }])
    await assert.rejects(run(ctx, { ...example(), ...invalid }))
  delete services.agentDefaultModel
  await assert.rejects(run(ctx, example()), /默认模型/)
  assert.equal(requests.length, 0)
})

test('incomplete, empty, failed and tool streams never yield partial channel replies or provider errors', async () => {
  for (const chunks of [
    [text('半句')], [text(' '), finish()], [text('半句'), finish('length')], [text('半句'), finish('aborted')],
    [text('半句'), finish('error')], [text('半句'), finish('tool-calls')],
    [text('半句'), { type: 'tool-call-delta', argumentsDelta: 'private' }, finish()],
    [text('半句'), finish(), text('多余内容')],
  ]) await assert.rejects(run(fixture(() => chunks).ctx, example()), /未完成/)
  await assert.rejects(run(fixture(() => { throw Error('provider credentials') }).ctx, example()),
    error => error.message.includes('未完成') && !error.message.includes('credentials'))
})

test('cancellation reaches the stream and invalidates any partial reply', async () => {
  const controller = new AbortController()
  const { ctx, requests } = fixture(async function* () {
    yield text('半句')
    controller.abort()
    yield finish()
  })
  await assert.rejects(run(ctx, example(), controller.signal), { name: 'AbortError' })
  assert.equal(requests[0].signal.aborted, true)
  await assert.rejects(run(ctx, example(), controller.signal), { name: 'AbortError' })
  assert.equal(requests.length, 1)
})

test('long text stays within the transport limit without a broken surrogate pair', async () => {
  const { ctx } = fixture(() => [text('字'.repeat(1998)), text('🌻多余的内容'), finish()])
  const output = await run(ctx, example())
  assert.equal(output, '字'.repeat(1998) + '…')
  assert.ok(output.length <= 2000)
})

test('final-only text, overwritten deltas, and the public safety check use the same final blocks', async () => {
  const block = text => ({type:'block-end',index:0,block:{type:'text',text}})
  for (const deltas of [[], [text('暂时的回答')]]) {
    assert.equal(await run(fixture(()=>[...deltas,block('最终内容'),finish()]).ctx,example()),'最终内容')
    await assert.rejects(run(fixture(()=>[...deltas,block('小纸船'),finish()]).ctx,
      {...example(),audience:'group'}),/群聊/)
  }
})

test('QQ groups choose optional tagged images in the same turn without publishing the selection',async()=>{
  const first={id:'private-ref-1',tags:['笑哭','小猫']},second={id:'private-ref-2',tags:['加油']}
  const stickers={choices:[first,second]}
  const input={...example(),audience:'group',stickers}
  let raw='{"text":"来啦[QQ表情 呲牙]","sticker":2}'
  const {ctx,requests}=fixture(()=>[text(raw),finish()])
  assert.equal(await run(ctx,input),'来啦[QQ表情 呲牙]')
  assert.equal(stickers.selected.image,second)
  assert.equal(requests.length,1)
  assert.match(JSON.stringify(requests[0].messages),/笑哭.*小猫.*加油/)
  assert.doesNotMatch(JSON.stringify(requests[0]),/private-ref|小纸船|隐私/)
  assert.deepEqual(requests[0].tools,[])
  for(const invalid of [0,-1,1.5,3,'1','private-ref-1',null,[2],{id:2}]){
    raw=JSON.stringify({text:'走吧！',sticker:invalid})
    assert.equal(await run(ctx,input),'走吧！')
    assert.equal(stickers.selected,undefined)
  }
  raw='就是这张。'
  assert.equal(await run(ctx,input),raw)
  assert.equal(stickers.selected,undefined)
  input.attention={addressed:false,context:['群友1：在路上了'],reason:'接着聊',mood:'calm'}
  raw='{"topic":"已回应","speak":false,"sticker":1}'
  assert.equal(await run(ctx,input),'')
  assert.equal(stickers.selected,undefined)
  raw='{"topic":"新进展","speak":true,"text":"等你！","sticker":1}'
  assert.equal(await run(ctx,input),'等你！')
  assert.equal(stickers.selected.image,first)
  assert.match(requests.at(-1).system,/语气参考 平静/)
  const [choices,last]=requests.at(-1).messages.at(-1).content
  assert.match(choices.text,/笑哭.*小猫/)
  assert.ok(last.text.includes('在路上了') && last.text.endsWith(input.prompt))
  for(const invalid of ['{"speak":false,"sticker":2}', '{"text":"坏了","sticker":1}', '无结构回复', '{"speak":true,"text":"","sticker":1}']){
    raw=invalid
    assert.equal(await run(ctx,input),'')
    assert.equal(stickers.selected,undefined)
  }
  raw='早。'
  await run(ctx,{...example(),stickers})
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/笑哭|小猫|加油|sticker/)
  await run(ctx,{...example(),audience:'group'})
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/笑哭|小猫|加油|sticker/)
})

test('native group streams preserve tools and plain text, and decode the authoritative final block only',async()=>{
  const stickers={choices:[{id:'one',tags:['小猫']},{id:'two',tags:['小狗']}]}
  const start={type:'block-start',index:0,blockType:'text'}
  const end=text=>({type:'block-end',index:0,block:{type:'text',text}})
  const tool={type:'block-start',blockType:'tool-call',index:1}
  const usage={type:'usage',usage:{inputTokens:5,outputTokens:2}}
  const decode=async parts=>Array.fromAsync(stickerStream(parts,stickers))
  const plain=[start,text('没'),text('问题'),end('没问题'),usage,finish()]
  assert.deepEqual(await decode(plain),plain)
  const first='{"text":"去看看","sticker":1}'
  const final='{"text":"走啦！","sticker":2}'
  assert.deepEqual(await decode([start,text(first),end(first),tool,finish('tool-calls')]),
    [start,text('去看看'),end('去看看'),tool,finish('tool-calls')])
  assert.equal(stickers.selected,undefined)
  assert.deepEqual(await decode([start,text(' {'),text(first.slice(1)),end(final),usage,finish()]),
    [start,text('走啦！'),end('走啦！'),usage,finish()])
  assert.equal(stickers.selected.image,stickers.choices[1])
  assert.deepEqual(await decode([start,text(first),end('只用文字'),finish()]),
    [start,text('只用文字'),end('只用文字'),finish()])
  assert.equal(stickers.selected,undefined)
  const code='{"text":"用户请求的 JSON 示例","example":true}'
  assert.deepEqual(await decode([start,text(code),end(code),finish()]),[start,text(code),end(code),finish()])
  for (const menu of [undefined,stickers]) {
    for (const quiet of ['{"speak":false}','{"topic":"已回应","speak":false}'])
      assert.deepEqual(await Array.fromAsync(stickerStream([start,text('{'),text(quiet.slice(1)),end(quiet),finish()],menu)),
        [start,end(''),finish()])
    const answer='{"topic":"向我追问","speak":true,"text":"我选第二个。"}'
    assert.deepEqual(await Array.fromAsync(stickerStream([start,text(answer),end(answer),finish()],menu)),
      [start,text('我选第二个。'),end('我选第二个。'),finish()])
  }
})
