import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = await build({
  stdin:{contents:"export {channelReply} from './channel-reply.ts';export {stickerStream} from './qq-expression.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform: 'node', format: 'esm', bundle: true, packages: 'external', write: false, metafile: true,
})
for (const file of Object.values(source.metafile.outputs)) {
  for (const item of file.imports) assert.ok(item.path.startsWith('node:'), item.path)
}
const { channelReply, stickerStream } = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))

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
    assert.match(request.system,/自己想接哪一点/)
    assert.doesNotMatch(JSON.stringify(request),/local-only|儿时的旅伴|小纸船|隐私行为准则|旧回答/)
    assert.deepEqual(request.tools,[])
  }
  input.group.trigger='check-name'
  input.attention.brainState='subdued'
  await run(ctx,input)
  assert.match(requests.at(-1).system,/在叫你/)
  assert.doesNotMatch(requests.at(-1).system,/有点低落|自己想接哪一点/)
  assert.equal(requests.length,7)
})

test('an interleaved continuation marks the earlier delivered line exactly once and preserves the timeline',async()=>{
  const {ctx,requests}=fixture(()=>[text('{"speak":true,"text":"听见啦。"}'),finish()])
  const now=Date.now(),context=['当前发言者：群友1','群友1：弟弟在不','伙伴回复群友1：喊我干啥','群友2：吃完饭再去']
  const timeline=[{kind:'member',at:now-17000},{kind:'self',at:now-12000,continuation:true},{kind:'member',at:now-2000,skipped:24}]
  const input={...example(),audience:'group',prompt:'没啥 就喊喊你',group:{trigger:'continuation',at:now},
    attention:{context,timeline,addressed:false,reason:'unknown',brainState:'subdued'}}
  assert.equal(await run(ctx,input),'听见啦。')
  const [request]=requests
  const data=JSON.parse(request.messages.at(-1).content[0].text)
  assert.deepEqual(data.本群短期上下文.map(s=>s.includes('〔可能接续的回复〕')),[false,false,true,false])
  assert.match(data.本群短期上下文[2],/\d\d:\d\d:\d\d 伙伴回复群友1：喊我干啥/)
  assert.match(data.本群短期上下文[3],/〔中间省略 24 条〕群友2：吃完饭再去/)
  assert.equal(context[2],'伙伴回复群友1：喊我干啥')
  assert.equal(data.群友当前发言,'没啥 就喊喊你')
  assert.match(request.system,/中间有别的发言/)
  assert.match(request.system,/约 12 秒/)
  assert.doesNotMatch(request.system,/你上一句刚回复|本轮群中没有人明确点你|有点低落/)
  assert.deepEqual(request.tools,[])
  assert.equal(requests.length,1)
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
  assert.match(requests[1].system, /擅长科普/)
  assert.doesNotMatch(requests[1].system, /小纸船/)
  for (const unsafe of ['小纸船，早！', '我住在纸船街', '你的手机号是 12345678901']) {
    const { ctx } = fixture(() => [text(unsafe), finish()])
    await assert.rejects(run(ctx, input), /群聊/)
  }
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
  input.attention={addressed:false,context:['群友1：在路上了'],reason:'接着聊',mood:'放松'}
  raw='{"speak":true,"text":"等你！","sticker":1}'
  assert.equal(await run(ctx,input),'等你！')
  assert.equal(stickers.selected.image,first)
  assert.match(JSON.stringify(requests.at(-1).messages),/放松/)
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
})
