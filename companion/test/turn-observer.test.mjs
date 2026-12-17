import {sessionHost} from './session-host.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// Set DSH_TEST_RUNTIME to a second DSH installation root for compatibility testing.
const resolve = createRequire(process.env.DSH_TEST_RUNTIME
  ? join(process.env.DSH_TEST_RUNTIME, 'package.json') : import.meta.url).resolve
const host = name => import(pathToFileURL(resolve('@deepseek-ai/' + name)))
const { Context } = await host('cordis')
const { agentEvents, assembleContextFor } = await host('dsh-agent')
const { SystemPrompt } = await host('dsh-system-prompt')
const { createUserMessage, createAssistantMessage } = await host('dsh-llm')
const { outputFiles } = await build({entryPoints:[fileURLToPath(new URL('../src/turn-observer.ts',import.meta.url))],
  bundle:true,platform:'node',format:'esm',packages:'external',write:false})
const { registerTurnObserver } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const text = text => ({ type: 'text', text })
const user = (value, kind = 'user') => createUserMessage({ source: { kind }, content: [text(value)] })
const viewer = { kind: 'share-viewer', shareId: 'sample', actor: { providerId: 'test', tenantId: 'test', subjectId: 'reader' } }
const rpc = (value, principal, kind = 'user') => createUserMessage({
  source: { kind, rpcId: 'test-' + value, ...(principal === undefined ? {} : {principal}) },
  content: kind === 'retry' ? [] : [text(value)],
})
const start = (session, turn) => session.append('turn/start', { turn })
const send = (session, message) => session.append('user/message', message, { surfaceOp: 'append' })
function answer(session, turn, content, interrupted = false) {
  const message = createAssistantMessage({ source: { provider: 'local', model: 'test' }, content })
  session.append('assistant/message', {
    turn, step: 1, message, stream: [], ...(interrupted ? { interrupted } : {}),
  }, { surfaceOp: 'append' })
}
const end = (session, turn, reason = { kind: 'completed' }) => session.append('turn/end', { turn, reason })
const settle = () => new Promise(resolve => setImmediate(resolve))

async function fixture(t) {
  const ctx = new Context()
  const store = await sessionHost(ctx,host)
  const linked = new Set(['alice', 'bob', 'child'])
  const turns = [], inputs = new Map()
  const dispose = registerTurnObserver(ctx, id => linked.has(id), turn => { turns.push(turn) }, (id, value) => {
    if (value) inputs.set(id, value)
    else inputs.delete(id)
  })
  t.after(async () => { dispose(); await store.dispose() })
  return { ctx, store, linked, turns, inputs, dispose }
}

test('the real DSH claim hook publishes input before first assembly, only admitted text is retained', async t => {
  const { ctx, store, turns, inputs } = await fixture(t)
  const prompt = await ctx.plugin(SystemPrompt, {})
  t.after(() => prompt.dispose())
  const session = await store.create('alice')
  const agent = { id: 'alice', session }
  const dispatch = agentEvents(ctx, agent)
  const message = user('第一条输入')
  const off = ctx.systemPrompt.context({
    name: 'test-recall', order: 0, interpolate: false,
    text: ({ agent }) => inputs.get(agent.session.id) ?? '',
  })
  t.after(off)
  start(session, 1)
  dispatch.emit('agent/inbox/claimed', { turn: 1, message: user('系统通知', 'injection') })
  assert.equal(inputs.size, 0)
  dispatch.emit('agent/inbox/claimed', { turn: 1, message })
  const snapshot = await ctx.systemPrompt.assemble(assembleContextFor(agent))
  assert.equal(snapshot.contexts.find(x => x.name === 'test-recall').text, '第一条输入')
  const accepted=send(session, message)
  assert.equal(inputs.get('alice'), '第一条输入')
  send(session, user('额外上下文', 'injection'))
  send(session, user('再补充一点'))
  assert.equal(inputs.get('alice'), '第一条输入\n再补充一点')
  answer(session, 1, [text('先调用工具'), { type: 'tool-call', id: 'a', name: 'probe', arguments: '{}' }])
  answer(session, 1, [{ type: 'reasoning', text: '不可见' }, text('最终'), text('回复')])
  const done = end(session, 1)
  assert.equal(inputs.size, 0)
  assert.equal(turns.length, 0)
  await settle()
  assert.deepEqual(turns, [{
    sessionId: 'alice', key: 'alice:' + done.seq, at: done.time, receivedAt:accepted.time,
    prompt: '第一条输入\n再补充一点', reply: '最终\n回复',
  }])
  start(session, 2)
  dispatch.emit('agent/inbox/claimed', { turn: 2, message: user('未获准进入的输入') })
  end(session, 2, { kind: 'blocked' })
  assert.equal(inputs.size, 0)
  await settle()
  assert.equal(turns.length, 1)
})

test('unlinked, subagent, revoked, cancelled, incomplete and synthetic turns do not leave a record', async t => {
  const { ctx, store, linked, inputs, turns } = await fixture(t)
  const child = await store.create('child', { meta: { origin: 'subagent', parentSession: 'alice', delegationDepth: 1 } })
  for (const session of [child, await store.create('ordinary')]) {
    start(session, 1)
    send(session, user('不可读取'))
    assert.equal(inputs.size, 0)
    answer(session, 1, [text('不应记录')])
    end(session, 1)
  }
  const a = await store.create('alice')
  const b = await store.create('bob')
  for (let n = 1; n <= 6; n++) {
    start(a, n)
    send(a, user('文字', n === 3 ? 'injection' : 'user'))
    if (n === 4) answer(a, n, [text('工具前言'), { type: 'tool-call', id: 'b', name: 'probe', arguments: '{}' }])
    else if (n !== 5) answer(a, n, [text('回复')], n === 2)
    end(a, n, n === 1 ? { kind: 'aborted', reason: { kind: 'user' } } : undefined)
    assert.equal(inputs.size, 0)
  }
  linked.delete('alice')
  await settle()
  assert.equal(turns.length, 0)
  start(b, 1)
  send(b, user('提问'))
  linked.delete('bob')
  answer(b, 1, [text('回复')])
  end(b, 1)
  await settle()
  assert.equal(turns.length, 0)
  assert.equal(inputs.size, 0)
})

test('a non-owner claim or append invalidates the entire turn, including staged data', async t => {
  const ctx = new Context()
  const store = await sessionHost(ctx,host)
  const session = await store.create('alice')
  const dispatch = agentEvents(ctx, { id: session.id, session })
  let turn = 0, input = '', reads = 0
  const claims = [], turns = []
  const hint = { mood: 'happy' }
  const dispose = registerTurnObserver(ctx, () => true, (data, staged) => turns.push([data.prompt, staged]),
    (id, value) => { input = value; claims.push(value) },
    () => { reads++; return hint })
  t.after(async () => { dispose(); await store.dispose() })
  const claim = message => dispatch.emit('agent/inbox/claimed', {turn, message})
  const owner = rpc('本人')
  const guest = rpc('分享者', viewer)
  const followup = rpc('补充', {kind:'owner'})
  for (const mode of ['guest-first', 'mixed', 'retry', 'append-only', 'unknown']) {
    start(session, ++turn)
    claims.length = 0
    if (mode !== 'guest-first') {
      claim(owner)
      send(session, owner)
      assert.equal(input, '本人')
    }
    if (mode === 'append-only') send(session, guest)
    else if (mode === 'retry') claim(rpc('', viewer, 'retry'))
    else if (mode === 'unknown') claim(rpc('其他', {kind:'other'}))
    else claim(guest)
    assert.equal(input, '')
    claim(followup)
    send(session, followup)
    assert.equal(input, '')
    assert.deepEqual(claims, mode === 'guest-first' ? [] : ['本人', ''])
    answer(session, turn, [text('这一轮不保留')])
    end(session, turn)
    await settle()
    assert.deepEqual(turns, [])
    assert.equal(reads, 0)
  }
  start(session, ++turn)
  claim(followup)
  assert.equal(input, '补充')
  send(session, followup)
  answer(session, turn, [text('恢复')])
  end(session, turn)
  await settle()
  assert.deepEqual(turns, [['补充', hint]])
  assert.equal(reads, 1)
  assert.equal(input, '')
})

test('a claimed viewer blocks completion even without an input callback', async t => {
  const ctx = new Context()
  const store = await sessionHost(ctx,host)
  const session = await store.create('alice')
  const turns = []
  const dispose = registerTurnObserver(ctx, () => true, turn => turns.push(turn))
  t.after(async () => { dispose(); await store.dispose() })
  start(session, 1)
  agentEvents(ctx, { id: session.id, session }).emit('agent/inbox/claimed', {turn: 1, message: rpc('只到达收件箱', viewer)})
  send(session, rpc('本人'))
  answer(session, 1, [text('回复')])
  end(session, 1)
  await settle()
  assert.deepEqual(turns, [])
})

test('seed, replay, parallel sessions, session detach and plugin disposal are isolated', async t => {
  const { ctx, store, inputs, turns, dispose } = await fixture(t)
  const a = await store.create('alice')
  start(a, 1)
  send(a, user('甲'))
  answer(a, 1, [text('甲的回复')])
  end(a, 1)
  const history = a.snapshotEvents()
  const b = await store.prepare('bob', { seed: history })
  const release = ctx.sessions.enter(b)
  ctx.sessions.announce(b)
  for (const event of history) {
    ctx.emit('session/event', a, event)
    ctx.emit('session/event', b, event)
  }
  await settle()
  assert.equal(turns.length, 1)
  start(a, 2)
  start(b, 2)
  send(a, user('甲的下轮'))
  send(b, user('乙的下轮'))
  assert.deepEqual(Object.fromEntries(inputs), { alice: '甲的下轮', bob: '乙的下轮' })
  release()
  assert.deepEqual(Object.fromEntries(inputs), { alice: '甲的下轮' })
  answer(a, 2, [text('第二轮回复')])
  end(a, 2)
  start(a, 3)
  send(a, user('正在输入'))
  dispose()
  assert.equal(inputs.size, 0)
  answer(a, 3, [text('卸载后的回复')])
  end(a, 3)
  await settle()
  assert.equal(turns.length, 1)
})
