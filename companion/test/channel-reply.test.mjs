import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = await build({
  entryPoints: [fileURLToPath(new URL('../src/channel-reply.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, packages: 'external', write: false, metafile: true,
})
for (const file of Object.values(source.metafile.outputs)) {
  for (const item of file.imports) assert.ok(item.path.startsWith('node:'), item.path)
}
const { channelReply } = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))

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
