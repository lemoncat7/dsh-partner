import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/recent-conversation.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
})
const { conversationHistory, recentConversation } = await import(
  'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

const id = 'isolated-main'
const owner = { kind: 'user', principal: { kind: 'owner' } }
const guest = { kind: 'user', principal: { kind: 'share-viewer' } }
const text = text => ({ type: 'text', text })
const tool = { type: 'tool-call', name: 'sample', arguments: 'never show this' }
const blocks = value => Array.isArray(value) ? value : [text(value)]
const preview = ctx => recentConversation(ctx)(id, new AbortController().signal)
function fixture(options = {}) {
  const log = [], reads = [], opens = []
  let closed = 0, controllerReads = 0, stats = 0
  const line = (type, data, surfaceOp) => {
    const seq = log.length
    log.push(Object.freeze({ type, data, seq, time: 1000 + seq, ...(surfaceOp && { surfaceOp }) }))
    return seq
  }
  const start = turn => line('turn/start', { turn })
  const user = (value, source = { kind: 'user' }, op = 'append') =>
    line('user/message', { content: blocks(value), source }, op)
  const answer = (turn, value, extra, op = 'append') => line('assistant/message', {
    turn, message: { content: blocks(value), source: { kind: 'model' } }, ...extra,
  }, op)
  const end = (turn, kind = 'completed') => line('turn/end', { turn, reason: { kind } })
  const pad = count => {
    for (let i = 0; i < count; i++) line('step/start', { step: i })
  }
  const exchange = (turn, padding = 0) => {
    start(turn)
    user('提问' + turn)
    pad(padding)
    answer(turn, '回复' + turn)
    return end(turn)
  }
  const header = { id, isSeeded: Boolean(options.floor), ...options.header }
  const storage = {
    async stat() {
      stats++
      return { revision: 'one', header, eventCount: log.length, ...options.stat }
    },
    async open(session, mode, { signal }) {
      opens.push({ session, mode, signal })
      return {
        header, inheritedEventCount: options.floor ?? 0,
        async read(start, length, { signal }) {
          reads.push({ start, length, signal })
          const events = Object.freeze(log.slice(start, start + length))
          return { events: options.read ? options.read(events) : events }
        },
        async close() { closed++ },
      }
    },
  }
  const ctx = {
    get: key => key === 'sessionPersistence' ? storage : undefined,
    sessionController: { events() { controllerReads++; throw Error('No controller scans') } },
  }
  const history = conversationHistory(ctx)
  const page = (before, signal = new AbortController().signal) => history(id, signal, before)
  return { ctx, log, reads, opens, start, user, answer, end, pad, exchange, page, line,
    counters: () => ({ closed, controllerReads, stats }) }
}

test('backwards pages use turn/end evidence keys, survive new appends and never read inherited events', async () => {
  const f = fixture({ floor: 6 })
  f.exchange(0)
  f.exchange(1) // turn/start falls inside the inherited prefix
  const seqs = Array.from({ length: 79 }, (_, i) => f.exchange(i + 2, i % 7)).reverse()
  const original = JSON.stringify(f.log)
  const controller = new AbortController()
  const first = await f.page(undefined, controller.signal)
  assert.equal(first.turns.length, 32)
  assert.equal(f.log[first.before].type, 'turn/start')
  assert.equal(first.before, first.turns.at(-1).seq - 3 - (47 % 7))
  assert.ok(f.reads.length >= 2)
  assert.ok(f.reads.every(r => r.signal === controller.signal))
  assert.equal(JSON.stringify(f.log), original)
  f.exchange(999)
  const second = await f.page(first.before)
  const third = await f.page(second.before)
  assert.equal(second.turns.length, 32)
  assert.ok(second.before < first.before)
  assert.equal(third.before, undefined)
  const turns = [...first.turns, ...second.turns, ...third.turns]
  assert.deepEqual(turns.map(t => t.seq), seqs)
  assert.deepEqual(turns.map(t => t.prompt), seqs.map((_, i) => '提问' + (80 - i)))
  assert.ok(f.reads.every(r => r.start >= 6 && r.length <= 128 && r.length > 0))
  assert.ok(f.opens.every(o => o.session === id && o.mode === 'read'))
  assert.deepEqual(f.counters(), { closed: 3, controllerReads: 0, stats: 3 })
})

test('only visible owner text and the final answer survive a tool step and steering', async () => {
  const f = fixture()
  f.start(1)
  f.line('system/message', { text: '系统内部内容' })
  const at = f.user([text('先聊旅行'), { type: 'image', url: '隐藏图片' }])
  f.answer(1, [text('工具前言'), tool])
  f.line('tool/result', { text: '隐藏工具结果' }, 'append')
  f.line('todo/write', { todos: [{ content: '隐藏进度', status: 'in_progress' }] })
  f.user('再聊音乐', owner)
  const repliedAt = f.answer(1, [{ type: 'reasoning', text: '不可展示' }, text('最终'), text('回复')])
  const seq = f.end(1)
  assert.deepEqual(await f.page(), { turns: [
    { seq, at: 1000 + at, repliedAt: 1000 + repliedAt, prompt: '先聊旅行\n再聊音乐', reply: '最终\n回复' },
  ] })
})

test('native private turns retain only their channel label in previews and history, including tool turns', async () => {
  const f = fixture()
  const channels = ['qq', 'wechat', 'matrix', 'mattermost']
  const digest = '0123456789abcdef'.repeat(4)
  for (const [index, channel] of channels.entries()) {
    const turn = index + 1
    f.start(turn)
    f.user('时间信息', { kind: 'time-context', form: 'snapshot' })
    f.user('私聊' + channel, { ...(index ? owner : { kind: 'user' }), rpcId: 'companions-' + channel + '-' + digest })
    f.answer(turn, [text('工具前言'), tool])
    f.line('tool/result', { text: '工具结果' }, 'append')
    f.answer(turn, '最终答复')
    f.end(turn)
  }
  for (const turns of [await preview(f.ctx), (await f.page()).turns]) {
    assert.deepEqual(turns.map(t => t.channel), channels.toReversed())
    for (const turn of turns) {
      assert.equal(turn.prompt, '私聊' + turn.channel)
      assert.equal(turn.reply, '最终答复')
    }
    assert.doesNotMatch(JSON.stringify(turns), /rpcId|companions-|0123456789abcdef|工具/)
  }
})

test('a native-looking RPC id never labels mixed turns or overrides owner and privacy checks', async () => {
  const digest = 'a'.repeat(64)
  const qq = { ...owner, rpcId: 'companions-qq-' + digest }
  const matrix = { ...owner, rpcId: 'companions-matrix-' + digest }
  for (const sources of [[qq, owner], [owner, qq], [matrix, qq], [qq, qq], [owner, qq, owner],
    ...[qq.rpcId.slice(0, -1), qq.rpcId + 'b', 'companions-qq-' + digest.toUpperCase(),
      'companions-other-' + digest, 'extra-' + qq.rpcId, [qq.rpcId]].map(rpcId => [{ ...owner, rpcId }])]) {
    const f = fixture()
    f.start(1)
    for (const source of sources) f.user('输入', source)
    f.answer(1, '答复')
    f.end(1)
    f.start(2)
    f.user('访客', { ...guest, rpcId: qq.rpcId })
    f.answer(2, '访客答复')
    f.end(2)
    f.start(3)
    f.user('不要保存这段话', qq)
    f.answer(3, '不记')
    f.end(3)
    for (const turns of [await preview(f.ctx), (await f.page()).turns]) {
      assert.equal(turns.length, 1)
      assert.equal(turns[0].prompt, sources.map(() => '输入').join('\n'))
      assert.ok(!('channel' in turns[0]))
    }
  }
})

test('a single foreign, synthetic or unknown source invalidates the whole turn even if the owner follows', async () => {
  const f = fixture()
  const expected = f.exchange(1)
  let n = 1
  for (const source of [guest, { kind: 'retry', principal: guest.principal }, { kind: 'injection' },
    { kind: 'user', principal: { kind: 'other' } }, { kind: 'user', principal: null },
    { kind: 'user', principal: {} }, { kind: 'retry' }, { kind: 'channel' }]) {
    f.start(++n)
    f.user('本人的输入')
    f.user('不能混入的输入', source)
    f.user('后续输入', owner)
    f.answer(n, '不能展示')
    f.end(n)
  }
  f.start(++n)
  f.user('非本人', guest)
  f.answer(n, '仍不展示')
  f.end(n)
  assert.deepEqual((await f.page()).turns.map(t => t.seq), [expected])
  assert.deepEqual((await preview(f.ctx)).map(t => t.prompt), ['提问1'])
})

test('abandoned, interrupted, malformed, replaced and tool-only turns are not paired', async () => {
  const f = fixture()
  let n = 0
  for (const reason of ['aborted', 'error', 'blocked', 'interrupted', 'forked', 'max-tokens']) {
    f.start(++n)
    f.user('失败的输入')
    f.answer(n, '中间输出')
    f.end(n, reason)
  }
  const replacement = { op: 'replace' }
  for (const mode of ['missing-start', 'wrong-start', 'wrong-reply', 'interrupted', 'user-replace',
    'assistant-replace', 'empty', 'tool', 'no-reply', 'no-user', 'trailing-input']) {
    ++n
    if (mode !== 'missing-start') f.start(mode === 'wrong-start' ? 1000 : n)
    if (mode !== 'no-user') f.user('输入', owner, mode === 'user-replace' ? replacement : 'append')
    if (mode === 'interrupted') f.answer(n, '意外中断', { interrupted: true })
    if (mode !== 'no-reply') f.answer(mode === 'wrong-reply' ? 0 : n,
      mode === 'empty' ? [] : mode === 'tool' ? [text('工具前缀'), tool] : '输出',
      undefined, mode === 'assistant-replace' ? replacement : 'append')
    if (mode === 'trailing-input') f.user('尚未作答')
    f.end(n)
  }
  f.start(++n)
  f.user('未完成')
  f.answer(n, '缺少结束标记')
  assert.deepEqual(await f.page(), { turns: [] })
})

test('privacy and explicit opt-outs are checked on both full messages before the 600-character excerpts', async () => {
  const f = fixture()
  const long = '远'.repeat(640)
  let n = 0
  for (const privateText of ['这次不记录', '请保密', '我的密码在这里', long + '不要保存这次对话',
    long + '验证码', '长'.repeat(16001), 'do not remember this', 'Off the record']) {
    for (const side of ['user', 'assistant']) {
      f.start(++n)
      f.user(side === 'user' ? privateText : '普通输入')
      f.answer(n, side === 'assistant' ? privateText : '普通输出')
      f.end(n)
    }
  }
  f.start(++n)
  f.user('请不要')
  f.user('记录这一轮')
  f.answer(n, '正常回复')
  f.end(n)
  f.start(++n)
  f.user(long)
  f.answer(n, long)
  const seq = f.end(n)
  const { turns } = await f.page()
  assert.equal(turns.length, 1)
  assert.equal(turns[0].seq, seq)
  assert.equal(turns[0].prompt, '远'.repeat(600) + '…')
  assert.equal(turns[0].reply, turns[0].prompt)
  const recent = await preview(f.ctx)
  assert.equal(recent.length, 1)
  assert.equal(recent[0].prompt, turns[0].prompt)
  assert.equal(recent[0].reply, turns[0].reply)
})

test('an exchange cut by the scan budget is retried intact, without duplicate or missing evidence', async () => {
  const f = fixture()
  const oldest = f.exchange(1)
  const split = f.exchange(2, 1018)
  const newest = f.exchange(3)
  const first = await f.page()
  assert.equal(f.reads.reduce((total, r) => total + r.length, 0), 1024)
  assert.equal(first.before, split + 1)
  const second = await f.page(first.before)
  assert.equal(second.before, oldest + 1)
  const third = await f.page(second.before)
  assert.equal(third.before, undefined)
  assert.deepEqual([first, second, third].map(page => page.turns.map(t => t.seq)), [[newest], [split], [oldest]])
})

test('oversized turns and empty filtered pages still advance strictly toward older history', async () => {
  const f = fixture()
  const expected = f.exchange(1)
  for (let i = 2; i < 310; i++) {
    f.start(i)
    f.user('访客输入', guest)
    f.answer(i, '不展示')
    f.end(i)
  }
  f.exchange(310, 1200)
  const found = []
  let before
  do {
    const offset = f.reads.length
    const page = await f.page(before)
    assert.ok(f.reads.slice(offset).reduce((total, r) => total + r.length, 0) <= 1024)
    assert.ok(page.before === undefined || page.before < (before ?? f.log.length))
    found.push(...page.turns.map(t => t.seq))
    before = page.before
  } while (before !== undefined)
  assert.deepEqual(found, [expected])
})

test('missing metadata, subagents, unsupported storage and sequence gaps fail closed', async () => {
  const signal = new AbortController().signal
  for (const service of [undefined, { stat: async () => undefined }]) {
    const page = conversationHistory({ get: () => service })
    assert.deepEqual(await page(id, signal), { turns: [] })
    assert.deepEqual(await preview({ get: () => service }), [])
  }
  for (const options of [{ stat: { formatStatus: 'migration-required' } },
    { header: { origin: 'subagent' } }, { header: { id: 'other' } }, { header: { isSeeded: true } }, { floor: -1 },
    { read: events => events.slice(1) }, { read: events => events.map(e => ({ ...e, seq: e.seq + 1 })) }]) {
    const f = fixture(options)
    f.exchange(1)
    assert.deepEqual(await f.page(), { turns: [] })
    if (!options.stat || options.stat.eventCount !== undefined || options.stat.formatStatus)
      assert.deepEqual(await preview(f.ctx), [])
    assert.equal(f.counters().closed, f.opens.length)
    assert.equal(f.counters().controllerReads, 0)
  }
})

test('transient I/O faults never expose a path or look like the end of history and allow retry', async () => {
  let fail = true
  const f = fixture({ read: events => {
    if (fail) throw Error('private file path')
    return events
  } })
  const expected = f.exchange(1)
  await assert.rejects(f.page(), { status: 503, message: '暂时无法读取会话摘录，请稍后重试。' })
  assert.equal(f.counters().closed, 1)
  fail = false
  assert.equal((await f.page()).turns[0].seq, expected)
  assert.equal(f.counters().closed, 2)
})

test('invalid cursors read nothing and cancellation releases any open handle', async () => {
  const controller = new AbortController()
  const f = fixture({ read: events => { controller.abort(); return events } })
  f.exchange(1)
  for (const cursor of [-1, 0, 1.5, NaN, Infinity, '3'])
    assert.deepEqual(await f.page(cursor), { turns: [] })
  assert.equal(f.counters().stats, 0)
  await assert.rejects(f.page(undefined, controller.signal), { name: 'AbortError' })
  await assert.rejects(f.page(undefined, controller.signal), { name: 'AbortError' })
  assert.deepEqual(f.counters(), { closed: 1, controllerReads: 0, stats: 1 })
})

test('the legacy recent endpoint retains the four-item preview, in-progress turn and revision cache', async () => {
  const f = fixture()
  for (let i = 1; i <= 5; i++) f.exchange(i)
  f.start(6)
  const seq = f.user('待回复')
  f.line('todo/write', { todos: [{ content: '核对书名', status: 'in_progress' }] })
  const recent = recentConversation(f.ctx)
  const signal = new AbortController().signal
  const preview = await recent(id, signal)
  assert.equal(preview.length, 4)
  assert.equal(preview[0].seq, seq)
  assert.equal(preview[0].reply, undefined)
  assert.equal(preview[0].progress.active, '核对书名')
  assert.deepEqual(await recent(id, signal), preview)
  assert.equal(f.reads.length, 1)
  assert.equal((await f.page()).turns.length, 5)
})

test('recent previews respect turn boundaries and omit sensitive progress before shortening it', async () => {
  const f = fixture()
  f.start(1)
  const seq = f.user('先去海边')
  f.answer(1, [text('工具前言'), tool])
  f.user('再去公园', owner)
  f.answer(1, '好啊')
  f.end(1)
  f.start(2)
  f.user('中断的输入')
  f.answer(2, '中断的回复', { interrupted: true })
  f.end(2, 'interrupted')
  f.start(3)
  f.user('不能配对')
  f.answer(4, '另一轮的回复')
  f.end(3)
  f.start(4)
  f.user('看看进度')
  f.line('todo/write', { todos: [{ content: '显示旧进度', status: 'completed' }] })
  f.line('todo/write', { todos: [{ content: '文'.repeat(190) + '请保密', status: 'in_progress' }] })
  const turns = await preview(f.ctx)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].prompt, '看看进度')
  assert.equal(turns[0].progress, undefined)
  assert.equal(turns[1].seq, seq)
  assert.equal(turns[1].prompt, '先去海边\n再去公园')
  assert.equal(turns[1].reply, '好啊')
  assert.equal(f.reads.length, 1)
})

test('a truncated owner/guest turn cannot appear in a bounded preview even if a later owner message fits', async () => {
  const f = fixture()
  f.start(1)
  f.user('共享访客', guest)
  f.pad(170)
  f.user('后续输入', owner)
  f.answer(1, '不能混入')
  f.end(1)
  f.exchange(2)
  assert.deepEqual((await preview(f.ctx)).map(t => t.prompt), ['提问2'])
  assert.deepEqual(f.reads.map(r => r.length), [160])
  assert.equal(f.counters().closed, 1)
})

test('the uncounted controller preview applies the same checks after the inherited cut', async () => {
  const f = fixture({ floor: 4, stat: { eventCount: undefined } })
  f.exchange(1)
  f.start(2)
  f.user('共享访客', guest)
  f.answer(2, '不能混入')
  f.end(2)
  f.exchange(3)
  let scans = 0
  f.ctx.sessionController.events = async ({ maxMessages }) => {
    scans++
    assert.equal(maxMessages, 8)
    return { records: f.log.map(event => ({ event })) }
  }
  assert.deepEqual((await preview(f.ctx)).map(t => t.prompt), ['提问3'])
  assert.equal(scans, 1)
  assert.equal(f.reads.length, 0)
  assert.equal(f.counters().closed, 1)
})


test('JSONL history pins one controller cursor and respects inherited and newly appended event boundaries', async () => {
  const f=fixture({floor:4,stat:{eventCount:undefined}})
  f.exchange(1)
  f.exchange(2)
  const last=f.log.length-1
  f.exchange(3)
  f.ctx.sessionController.events=async ({maxMessages,address})=>{
    assert.equal(maxMessages,1)
    assert.equal(address.sessionId,id)
    return {cursor:last}
  }
  assert.deepEqual((await f.page()).turns.map(t=>t.prompt),['提问2'])
  assert.ok(f.reads.every(r=>r.start>=4 && r.start+r.length<=last+1))
  f.ctx.sessionController.events=async()=>({records:[]})
  assert.deepEqual((await f.page()).turns,[])
  f.ctx.sessionController.events=async()=>({cursor:-1})
  assert.deepEqual((await f.page()).turns,[])
  delete f.ctx.sessionController.events
  assert.deepEqual((await f.page()).turns,[])
})

test('a verified completed followup updates the original request once, even after a newer question',async()=>{
  for (const mode of ['complete','partial','guest','unknown','cancelled','wrongBody','tool','mixed']) {
    const f=fixture()
    f.start(1)
    f.line('user/message',{id:'job',role:'user',content:blocks('给我整理周报'),source:owner},'append')
    f.answer(1,'我来整理。')
    f.end(1)
    f.exchange(2)
    f.start(3)
    const summary='已备好 1 份文档'
    const source={kind:'plugin:@lemoncat7/dsh-companions',form:'notice',summary,taskOrigin:mode==='unknown'?'absent':'job',
      ...(mode==='guest'&&{principal:guest.principal})}
    f.line('user/message',{id:'delivery',role:'user',source,content:blocks(mode==='wrongBody'?'不可信内容':summary)},'append')
    if(mode==='mixed') f.user('其他话题')
    if(mode==='tool') f.answer(3,[tool])
    f.answer(3,'这周交付了三项。')
    if(mode!=='partial')f.end(3,mode==='cancelled'?'cancelled':'completed')
    const recent=await preview(f.ctx)
    assert.equal(recent.length,2,mode)
    assert.equal(recent.find(t=>t.prompt==='给我整理周报').reply,mode==='complete'?'这周交付了三项。':'我来整理。',mode)
    assert.equal(recent[0].prompt,mode==='complete'?'给我整理周报':'提问2',mode)
    assert.ok(!JSON.stringify(recent).includes('已备好'))
  }
})
