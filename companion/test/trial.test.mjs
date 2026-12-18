import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const source = await build({
  entryPoints: [fileURLToPath(new URL('../src/trial.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, packages: 'external', write: false, metafile: true,
})
// Keep the preview independent of file, database, channel and agent services.
for (const output of Object.values(source.metafile.outputs)) {
  for (const item of output.imports) assert.match(item.path, /^node:(crypto|events|timers\/promises)$/)
}
const { createTrial } = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].contents).toString('base64'))

const text = text => ({ type: 'text-delta', text })
const finish = { type: 'finish', reason: { kind: 'stop' } }
const ok = () => [text('  来吧！ '), finish]
function fixture(stream = ok, guidance, habits) {
  const requests = [], reads = []
  const services = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'offline', model: 'example' }) },
    llm: { stream(options) { requests.push(options); return stream(options, requests.length) } },
  }
  const trial = createTrial({ get(key) { reads.push(key); return services[key] } },guidance,habits)
  return { requests, reads, services, run: (data, signal = new AbortController().signal) => trial(data, signal) }
}

function draft(audience = 'direct') {
  return {
    name: '远舟', group: 'male', role: '隐私角色', bio: '隐私简介', audience, prompt: '  今天去看流星吗？  ',
    identity: {
      enabled: false, roleText: '隐私草稿', voice: '隐私语气', chatStyle:'隐私偏好', address: '小贝壳', initialRelation: '童年玩伴',
      boundary: '隐私约定', groupPersona: '天文爱好者', greeting: '旧问候',
      lore: [{ title: '天文台', keywords: ['流星'], content: '山顶的秘密基地', enabled: true }],
    },
    // Untrusted extras must never turn a preview into a real conversation.
    id: 'real-id', sessionId: 'real-session', tone: '外带情绪', peers: ['外带伙伴'],
    notes: [{ kind: 'preference', text: '外带喜好' }], history: [{ prompt: '外带历史', reply: '旧回复' }],
    previous: { name: '同伴', text: '外带上文' }, tools: [{ name: '外带工具' }],
  }
}

test('a paused draft can be tried without saving, opening a session or carrying turns forward', async () => {
  const { run, requests, reads } = fixture()
  const data = draft()
  const before = structuredClone(data)
  assert.deepEqual(await run(data), { reply: '来吧！' })
  assert.deepEqual(data, before)
  assert.deepEqual(reads.sort(), ['agentDefaultModel', 'llm'])
  assert.equal(requests.length, 1)
  const [call] = requests
  assert.equal(call.model, 'example')
  assert.deepEqual(call.tools, [])
  assert.match(call.system,/没有历史记录、进行中的活动或现场画面/)
  assert.equal(call.sessionId, undefined)
  for (const term of ['远舟', '隐私草稿', '隐私偏好', '小贝壳', '山顶的秘密基地']) assert.ok(call.system.includes(term), term)
  assert.doesNotMatch(JSON.stringify(call), /real-|外带|旧回复|旧问候|天文爱好者/)
  assert.deepEqual(call.messages, [{ role: 'user', content: [{ type: 'text', text: data.prompt.trim() }] }])
  await run({ ...data, prompt: '明天呢？', identity: { enabled: true } })
  assert.match(requests[1].system, /隐私简介/)
  assert.doesNotMatch(JSON.stringify(requests[1]), /小贝壳|秘密基地|隐私草稿|流星|来吧/)
})

test('a new private reply preference can be previewed and cleared without a legacy voice',async()=>{
  const {run,requests}=fixture()
  const data=draft()
  delete data.identity.voice
  data.identity.chatStyle='喜欢一句话接梗'
  await run(data)
  assert.equal(requests[0].system.split(data.identity.chatStyle).length,2)
  for(const audience of ['group','ambient']){
    await run({...data,audience})
    assert.doesNotMatch(JSON.stringify(requests.at(-1)),/喜欢一句话接梗/)
  }
  data.identity.chatStyle=''
  await run(data)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/喜欢一句话接梗/)
})

test('group previews expose only public settings, even when the public persona is empty', async () => {
  const { run, requests } = fixture()
  const data = draft('group')
  await run(data)
  assert.match(requests[0].system, /天文爱好者/)
  data.identity.groupPersona = ''
  await run(data)
  assert.doesNotMatch(requests[1].system, /天文爱好者/)
  for (const call of requests) {
    assert.match(call.system, /远舟/)
    assert.deepEqual(call.messages, [{ role: 'user', content: [{ type: 'text', text: data.prompt.trim() }] }])
    assert.doesNotMatch(JSON.stringify(call), /隐私|小贝壳|童年玩伴|秘密基地|天文台|旧问候|外带|real-/)
  }
})

test('group trials recognize a wake alias without injecting the list or a relationship',async()=>{
  const {run,requests}=fixture()
  const data=draft('group')
  data.identity.wakeAliases=['弟弟','小舟']
  await run({...data,prompt:'弟弟，在吗？'})
  assert.match(requests[0].system,/名字或外号/)
  assert.doesNotMatch(JSON.stringify(requests[0]),/小舟|小贝壳|童年玩伴/)
  await run({...data,prompt:'我弟弟也在。'})
  assert.doesNotMatch(requests[1].system,/名字或外号/)
})

test('an ambient preview offers a genuine choice to stay silent as a public group bystander', async () => {
  const {run,requests,reads}=fixture((_,n)=>[text(n===1?'{"speak":false}':'{"speak":true,"text":"哎，那颗最亮！"}'),finish])
  const data=draft('ambient')
  data.identity.roleText='有点好胜。'
  data.attention={context:['外带历史'],addressed:true,mood:'happy'}
  data.groupId='other'
  assert.deepEqual(await run(data),{reply:''})
  assert.deepEqual(await run(data),{reply:'哎，那颗最亮！'})
  assert.equal(requests.length,2)
  assert.deepEqual(reads,['agentDefaultModel','llm','agentDefaultModel','llm'])
  for(const req of requests){
    assert.match(req.system,/本轮群中没有人明确点你/)
    assert.match(req.system,/当前发言人是普通群友/)
    assert.match(req.system,/有点好胜/)
    assert.match(req.system,/"speak":false/)
    assert.match(req.messages[0].content[0].text,/【当前群内发言】\n.*群友1：今天去看流星吗？$/)
    assert.doesNotMatch(JSON.stringify(req),/隐私|小贝壳|童年玩伴|外带|real-|群聊历史|语气参考|已绑定的本人/)
    assert.deepEqual(req.tools,[])
  }
  await assert.rejects(run({...data,prompt:'小贝壳，来一起看看'}), {status:400})
  assert.equal(requests.length,2)
})

test('private names, relationships and contacts are blocked both before and after a group trial', async () => {
  for (const unsafe of ['小 贝 壳，来玩吧', '你是童年玩伴', '我的手机号是 12345678901']) {
    const { run, requests } = fixture((_, n) => n === 1 ? [text(unsafe), finish] : ok())
    const data = draft('group')
    await assert.rejects(run({ ...data, identity: { ...data.identity, groupPersona: unsafe } }), { status: 400 })
    assert.equal(requests.length, 0)
    await assert.rejects(run(data), e => e.status === 502 && !e.message.includes(unsafe))
    assert.deepEqual(await run(data), { reply: '来吧！' })
  }
})

test('invalid drafts and pre-cancelled calls never contact the model', async () => {
  const { run, requests, reads } = fixture()
  for (const patch of [
    { name: '  ' }, { group: 'invalid' }, { audience: 'unknown' }, { prompt: '\n' }, { prompt: '字'.repeat(601) },
    { role: '字'.repeat(33) }, { bio: '字'.repeat(181) }, { identity: [] }, { identity: { enabled: 'yes' } },
    { identity: { groupPersona: '字'.repeat(401) } }, { identity: { lore: [{}] } },
  ]) await assert.rejects(run({ ...draft(), ...patch }), { status: 400 })
  await assert.rejects(run(draft(), AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(reads, [])
  assert.deepEqual(requests, [])
  await run({ ...draft(), prompt: '字'.repeat(600) })
  assert.equal(requests.length, 1)
})

test('tool requests, partial output and provider errors are discarded without leaking diagnostics or blocking retries', async () => {
  for (const fail of [
    () => [text('半句')],
    () => [text('半句'), { type: 'block-start', blockType: 'tool-call' }, finish],
    () => [text('半句'), { type: 'tool-call-delta', argumentsDelta: '机密' }, finish],
    () => [text('半句'), { type: 'block-end', block: { type: 'tool-call' } }, finish],
    () => { throw Error('机密') },
  ]) {
    const { run, requests } = fixture((_, n) => n === 1 ? fail() : ok())
    await assert.rejects(run(draft()), e => e.status === 502 && !/半句|机密|隐私/.test(e.message))
    assert.deepEqual(requests[0].tools, [])
    assert.deepEqual(await run(draft()), { reply: '来吧！' })
    assert.equal(requests.length, 2)
  }
})

test('missing model configuration fails cleanly and the next trial uses current settings', async () => {
  const { run, services, requests } = fixture()
  services.agentDefaultModel.currentSelection = () => undefined
  await assert.rejects(run(draft()), { status: 502 })
  assert.equal(requests.length, 0)
  services.agentDefaultModel.currentSelection = () => ({ provider: 'offline', model: 'restored' })
  await run(draft())
  assert.equal(requests[0].model, 'restored')
})

test('overlapping trials are rejected, cancellation reaches the active stream and the next trial can start', async () => {
  const controller = new AbortController()
  const { run, requests } = fixture(async function* ({ signal }, n) {
    if (n !== 1) return yield* ok()
    yield text('半句')
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    yield finish
  })
  const first = run(draft(), controller.signal)
  await assert.rejects(run(draft('group')), { status: 409 })
  assert.equal(requests.length, 1)
  controller.abort()
  await assert.rejects(first, { status: 408 })
  assert.equal(requests[0].signal.aborted, true)
  assert.deepEqual(await run(draft()), { reply: '来吧！' })
})

test('a stalled provider cannot lock all later trials past the 60 second deadline', async t => {
  const timeout = AbortSignal.timeout
  const clock = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', ms => ms === 60_000 ? clock.signal : timeout(ms))
  const stalled = Promise.withResolvers()
  const { run, requests } = fixture(async function* (_, n) {
    if (n === 1) await stalled.promise
    yield* ok()
  })
  try {
    const first = run(draft())
    timer.mock.restore()
    clock.abort()
    assert.equal(requests[0].signal.aborted, true)
    const settled = await Promise.race([assert.rejects(first, { status: 408 }), setImmediate('still waiting')])
    assert.notEqual(settled, 'still waiting')
    assert.deepEqual(await run(draft()), { reply: '来吧！' })
  } finally { stalled.resolve() }
})

test('one role supplies public character and interests without the private relationship or obsolete group role',async()=>{
  const {run,requests}=fixture()
  const data=draft('group')
  data.identity.roleText='远舟，爱拍星轨，小贝壳的老朋友。说话慢条斯理。'
  await run(data)
  assert.match(requests[0].system,/远舟，爱拍星轨。说话慢条斯理/)
  assert.doesNotMatch(JSON.stringify(requests[0]),/天文爱好者|小贝壳|老朋友|隐私|山顶的秘密基地/)
  await run({...data,audience:'direct'})
  assert.match(requests[1].system,/远舟，爱拍星轨，小贝壳的老朋友。说话慢条斯理。/)
})

test('trial opt-in projects only confirmed private styles and respects the per-character switch',async()=>{
  const ids=[],seen=[]
  const {run,requests}=fixture(ok,async text=>{seen.push(text);return 'SDK '+(text||'默认')},
    id=>{ids.push(id);return [{kind:'avoid',when:'聊天时',text:'试聊私有习惯'}]})
  for(const audience of ['direct','group','ambient']){
    const data={...draft(audience),habitsFor:'new-test'}
    await run(data)
    const s=requests.at(-1).system
    if(audience==='direct') {
      assert.equal(s.split('隐私偏好').length,2)
      assert.match(s,/SDK 隐私偏好/)
      assert.match(s,/"kind":"avoid","when":"聊天时","text":"试聊私有习惯"/)
    } else assert.doesNotMatch(s,/隐私偏好|试聊私有习惯/)
  }
  const off=draft()
  off.identity.chatStyleEnabled=false
  await run(off)
  assert.doesNotMatch(requests.at(-1).system,/隐私偏好|试聊私有习惯/)
  assert.deepEqual(ids,['new-test'])
  assert.deepEqual(seen,['隐私偏好',undefined,undefined,undefined])
})
