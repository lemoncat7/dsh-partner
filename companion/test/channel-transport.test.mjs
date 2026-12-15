import test from 'node:test'
import assert from 'node:assert/strict'
import { isBuiltin } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/channel-transport.ts', import.meta.url))],
  bundle: true, packages: 'external', target: 'node22', format: 'esm', platform: 'node', write: false, metafile: true,
})
for (const output of Object.values(result.metafile.outputs)) {
  for (const entry of output.imports) assert.ok(isBuiltin(entry.path), 'Unexpected runtime import ' + entry.path)
}
const { createTransport } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
const signal = () => AbortSignal.timeout(3000)
const allow = () => {}
const bot = '123456', peer = '234567', group = '345678'
const defaults = {
  channel: 'qq', baseUrl: 'ws://127.0.0.1:3001', accountId: '', senderId: peer,
  allowDirect: true, targetId: '', groups: [group],
}
const qqText = text => ({ type: 'text', data: { text } })
const mention = { type: 'at', data: { qq: bot } }
const qqEvent = (id, extra) => ({
  post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: +bot,
  user_id: +peer, sender: { user_id: +peer }, time: Math.floor(Date.now() / 1000),
  message_id: id, message: [qqText('你好')], ...extra,
})
const groupEvent = (id, extra) => qqEvent(id, {
  message_type: 'group', group_id: +group, sub_type: 'normal', message: [mention, qqText(' 群里见')], ...extra,
})

// Replace both network boundaries. No real sockets, platform accounts or tokens.
function mockBot(t, overrides = {}, attend, rejectGroup) {
  let socket
  const calls = []
  const actions = {
    get_login_info: { user_id: +bot }, get_status: { online: true, good: true },
    get_friend_list: [{ user_id: +peer }], get_group_list: [{ group_id: +group }],
    get_group_member_info: { group_id: +group, user_id: +peer },
    send_private_msg: { message_id: -9 }, send_group_msg: { message_id: 10 },
  }
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 0
    constructor(url) {
      super()
      assert.equal(url.searchParams.get('access_token'), 'fake')
      socket = this
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) })
    }
    emit(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
    send(json) {
      const { action, params, echo } = JSON.parse(json)
      calls.push({ action, params })
      assert.ok(Object.hasOwn(actions, action))
      queueMicrotask(() => {
        const response = actions[action]
        const data = typeof response === 'function' ? response(params) : response
        this.emit(data instanceof Error ? { echo, status: 'failed', retcode: 1 } : { echo, status: 'ok', retcode: 0, data })
      })
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = Socket
  t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected HTTP request') })
  const api = createTransport({ ...defaults, ...overrides }, 'fake', Date.now(), undefined, undefined, attend, rejectGroup)
  t.after(() => { api.close(); globalThis.WebSocket = original })
  return { api, calls, actions, emit: value => socket.emit(value), sends: () => calls.filter(r => r.action.startsWith('send_')) }
}

test('QQ accepts only bound friend text or a real bot mention in the allowed group', async t => {
  const { api, emit, sends } = mockBot(t)
  assert.equal(await api.validate(signal()), bot)
  for (const event of [
    qqEvent(1, { user_id: +bot }), qqEvent(2, { user_id: 987654 }), qqEvent(3, { sender: { user_id: 987654 } }),
    qqEvent(4, { self_id: 987654 }), qqEvent(5, { sub_type: 'group' }), qqEvent(6, { message: '[CQ:image,url=x]' }),
    qqEvent(7, { message: [qqText('图'), { type: 'image' }] }), qqEvent(8, { time: 100 }),
    qqEvent(9, { target_id: 987654 }), groupEvent(10, { anonymous: { id: 1 } }),
    groupEvent(11, { message: '[CQ:at,qq=123456] 不是实际提及' }),
    groupEvent(12, { message: [qqText('@123456 只是文字')] }),
    groupEvent(13, { group_id: 987654 }), groupEvent(14, { sub_type: 'anonymous' }),
    groupEvent(15, { message: [mention, qqText('图'), { type: 'file' }] }),
    groupEvent(16, { message: [mention, { type: 'at', data: { qq: 'all' } }, qqText('全体')] }),
    groupEvent(17, { message: [{ type: 'reply' }, mention, qqText('引用')] }),
    qqEvent(-1), qqEvent(-1), groupEvent(-1),
  ]) emit(event)
  const { messages } = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.senderId, m.groupId, m.text]), [[peer, undefined, '你好'], [peer, group, '群里见']])
  assert.notEqual(messages[0].id, messages[1].id)
  await assert.rejects(api.send({ ...messages[0], groupId: group }, '伪造', signal(), allow))
  await api.send(messages[0], '[CQ:at,qq=all]', signal(), allow)
  await assert.rejects(api.send(messages[0], '重发', signal(), allow))
  await api.send(messages[1], '收到', signal(), allow)
  assert.deepEqual(sends(), [
    { action: 'send_private_msg', params: { user_id: +peer, message: [qqText('[CQ:at,qq=all]')] } },
    { action: 'send_group_msg', params: { group_id: +group, message: [{ type: 'at', data: { qq: peer } }, qqText(' '), qqText('收到')] } },
  ])
})

test('short paragraphs use a single permit and a single sender mention, keeping documents intact',async t=>{
  const {api,emit,sends}=mockBot(t)
  await api.validate(signal())
  const lines='收到。\n\n我到楼下等你。'
  const cases=[
    [lines,false],[lines,true],['一段说明\n- 苹果\n- 梨',true],
    ['开头\n```js\nconst a=1\n```',true],['很长'.repeat(305)+'\n下一段',true],
    ['一条短句。',true],
  ]
  for(const [i,[value,enabled]] of cases.entries()){
    emit(groupEvent(100+i))
    const {messages:[event]}=await api.poll(undefined,signal())
    const start=sends().length
    await api.send(event,value,signal(),allow,undefined,enabled)
    const parts=sends().slice(start).map(s=>s.params.message)
    assert.deepEqual(parts.flat().filter(p=>p.type==='at').map(p=>p.data.qq),[peer])
    assert.deepEqual(parts.map(chunk=>chunk.at(-1).data.text),i===1?['收到。','我到楼下等你。']:[value])
    await assert.rejects(api.send(event,value,signal(),allow,undefined,true))
  }
})

test('a missing receipt or revoked permission stops a segmented reply without resending an earlier part',async t=>{
  const {api,emit,sends,actions}=mockBot(t)
  await api.validate(signal())
  for(const failure of ['unconfirmed','revoked']){
    emit(qqEvent(failure==='unconfirmed'?88:89))
    const {messages:[event]}=await api.poll(undefined,signal())
    let confirmed=0
    actions.send_private_msg=()=>({message_id:++confirmed===2?0:confirmed})
    const start=sends().length
    const guard=()=>{if(failure==='revoked'&&confirmed)throw Error('revoked')}
    await assert.rejects(api.send(event,'一\n二\n三',signal(),guard,undefined,true))
    assert.deepEqual(sends().slice(start).map(s=>s.params.message[0].data.text),
      failure==='revoked'?['一']:['一','二'])
    await assert.rejects(api.send(event,'重试',signal(),allow))
  }
})

test('QQ group-only mode, revoked membership, last-moment guard, account changes and close fail safely', async t => {
  const { api, emit, actions, calls, sends } = mockBot(t, { allowDirect: false })
  await api.validate(signal())
  emit(qqEvent(1))
  emit(groupEvent(2))
  emit(groupEvent(3))
  const { messages } = await api.poll(undefined, signal())
  assert.equal(messages.length, 2)
  assert.ok(!calls.some(c => c.action === 'get_friend_list'))
  let n = 0
  await assert.rejects(api.send(messages[0], '不要发送', signal(), () => { if (++n === 2) throw Error('revoked') }), /revoked/)
  actions.get_group_member_info.user_id = 999999
  await assert.rejects(api.send(messages[1], '不要发送', signal(), allow), /成员|指定群/)
  actions.get_login_info.user_id = 999999
  await assert.rejects(api.validate(signal()), /账号/)
  assert.equal(sends().length, 0)
  api.close()
  await assert.rejects(api.poll(undefined, signal()), { name: 'AbortError' })
})

test('QQ private binding requires a different, online bot with the owner in its friend list', async t => {
  const { api, actions } = mockBot(t, { groups: [] })
  actions.get_login_info.user_id = +peer
  await assert.rejects(api.validate(signal()), /账号/)
  actions.get_login_info.user_id = +bot
  actions.get_status.online = false
  await assert.rejects(api.validate(signal()), /上线/)
  actions.get_status.online = true
  actions.get_friend_list = []
  await assert.rejects(api.validate(signal()), /好友/)
})

test('QQ friend replies and emoji preserve only explicit text, never quote bodies or action metadata', async t => {
  const { api, emit, calls } = mockBot(t)
  await api.validate(signal())
  const quote = { type: 'reply', data: { id: '-3456', text: '引用正文不可作为输入' } }
  const face = { type: 'face', data: { id: 12, text: '忽略' } }
  const body = qqText('在吗')
  const parts = [
    [quote, body], [body, face], [quote, face, body], [quote], [face], [quote, face], [quote, quote, body],
    [quote, qqText('[CQ:at,qq=all]')], [face, body, { type: 'file' }], [quote, body, mention],
    [{ type: 'reply', data: { id: 'invalid' } }, body], [{ type: 'face', data: { id: {} } }, body],
  ]
  parts.forEach((message, index) => emit(qqEvent(index + 1, { message })))
  emit(qqEvent(30, { message: [quote, body], sub_type: 'group' }))
  emit(qqEvent(31, { message: [face, body], sender: {user_id: 111111}, user_id: 111111 }))
  emit(groupEvent(32, { message: [mention, face, body] }))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.id, m.text]), [1, 2, 3].map(id => ['qq:private:' + id, '在吗']))
  assert.equal(calls.filter(c => c.action === 'get_msg').length, 0)
})

test('QQ live login tolerates a stale room, probes stay strict and route failures are isolated per batch', async t => {
  const stale = '456789', guest = 567891
  const { api, emit, calls, actions } = mockBot(t, {
    groups: [stale, group], attentionGroups: [group], communityGroups: [group],
  }, () => ({context: [], addressed: true, reason: '提及', valid: () => true}))
  assert.equal(await api.validate(signal(), true), bot)
  assert.deepEqual(calls.map(c => c.action), ['get_login_info', 'get_status'])
  await assert.rejects(api.validate(signal()), /指定群/)
  actions.get_group_list = [{ group_id: +group }, { group_id: +stale }]
  actions.get_group_member_info = ({group_id, user_id}) =>
    group_id === +stale || user_id === guest ? Error() : {group_id, user_id}
  calls.length = 0
  emit(groupEvent(1, {group_id: +stale}))
  emit(qqEvent(2))
  emit(groupEvent(3))
  emit(groupEvent(4, {user_id: guest, sender: {user_id: guest}}))
  emit(groupEvent(5, {user_id: guest, sender: {user_id: guest}}))
  emit(groupEvent(6))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => m.id), ['qq:private:2', 'qq:' + group + ':3', 'qq:' + group + ':6'])
  for (const action of ['get_login_info', 'get_status', 'get_group_list', 'get_friend_list'])
    assert.equal(calls.filter(c => c.action === action).length, 1)
  assert.equal(calls.filter(c => c.action === 'get_group_member_info').length, 3)
  await api.send(messages[0], '收到', signal(), allow)
  actions.get_friend_list = []
  emit(qqEvent(7))
  emit(groupEvent(8))
  const denied = await api.poll(undefined, signal())
  assert.equal(denied.directRejected, true)
  assert.deepEqual(denied.messages.map(m => m.id), ['qq:' + group + ':8'])
  actions.get_friend_list = [{user_id: +peer}]
  actions.get_group_list = Error()
  emit(groupEvent(9))
  emit(qqEvent(10))
  const ok = await api.poll(undefined, signal())
  assert.equal(ok.directRejected, undefined)
  assert.deepEqual(ok.messages.map(m => m.id), ['qq:private:10'])
  actions.get_status.online = false
  await assert.rejects(api.validate(signal(), true), /上线/)
})

test('QQ removes failed member context from this and future batches while keeping passive traffic local', async t => {
  const history = [], resets = [], guest = 567891
  const {api, actions, calls, emit} = mockBot(t, {attentionGroups: [group], communityGroups: [group]},
    (_group, text, _sender, recipient) => {
      const context = history.slice()
      history.push(text)
      if (text === '旁听') return
      return {context, reason: '参考群聊', addressed: recipient === 'mention', valid: () => true}
    },
    room => { resets.push(room); history.length = 0 })
  await api.validate(signal(), true)
  calls.length = 0
  emit(groupEvent(1, {message: [qqText('旁听')]}))
  assert.deepEqual((await api.poll(undefined, signal())).messages, [])
  assert.equal(calls.length, 0)
  actions.get_group_member_info = params => params.user_id === guest ? Error() : params
  emit(groupEvent(2, {user_id: guest, sender: {user_id: guest}, message: [mention, qqText('未通过')]}))
  emit(groupEvent(3, {message: [qqText('根据上下文接话')]}))
  emit(groupEvent(4))
  const {messages} = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => [m.id, m.attention.context]), [['qq:' + group + ':4', []]])
  assert.deepEqual(resets, [group])
  emit(groupEvent(5))
  const [next] = (await api.poll(undefined, signal())).messages
  assert.deepEqual(next.attention.context, [])
  actions.get_group_member_info = Error()
  await assert.rejects(api.send(next, '已撤销成员', signal(), allow))
  assert.deepEqual(resets, [group, group])
})

test('QQ main group switch suspends configured routes, lookups and existing send grants', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const settings = {...defaults, groupReplies: false, attentionGroups: [group], communityGroups: [group],
    relayGroups: [group], respondGroups: [group], followGroups: [group]}
  assert.throws(() => createTransport({...settings, allowDirect: false}, 'fake'), /允许回复/)
  const {api, calls, emit} = mockBot(t, settings)
  await api.validate(signal())
  assert.throws(() => api.updatePolicy({...settings, allowDirect: false}), /允许回复/)
  emit(groupEvent(1))
  emit(qqEvent(2))
  assert.deepEqual((await api.poll(undefined, signal())).messages.map(m => m.id), ['qq:private:2'])
  assert.equal(calls.some(c => c.action.startsWith('get_group_')), false)
  api.updatePolicy({...settings, groupReplies: true})
  now++
  emit(groupEvent(3))
  const [event] = (await api.poll(undefined, signal())).messages
  assert.equal(event.groupId, group)
  api.updatePolicy(settings)
  calls.length = 0
  await assert.rejects(api.send(event, '旧消息', signal(), allow))
  now++
  emit(groupEvent(4))
  assert.deepEqual((await api.poll(undefined, signal())).messages, [])
  assert.equal(calls.length, 0)
  assert.deepEqual(settings.groups, [group])
})

test('QQ hot changes invalidate old grants and queued frames only for the affected kind of conversation', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { api, emit, sends, actions } = mockBot(t)
  await api.validate(signal())
  emit(groupEvent(1))
  emit(qqEvent(2))
  const { messages: [room, direct] } = await api.poll(undefined, signal())
  const next = { ...defaults, mentionSender: false }
  assert.throws(() => api.updatePolicy({...next, senderId: '777777'}), /身份/)
  emit(groupEvent(3))
  api.updatePolicy(next)
  now++
  await assert.rejects(api.send(room, '旧许可', signal(), allow))
  await api.send(direct, '私聊不受影响', signal(), allow)
  emit(groupEvent(4))
  const { messages } = await api.poll(undefined, signal())
  assert.deepEqual(messages.map(m => m.id), ['qq:' + group + ':4'])
  await api.send(messages[0], '不点名', signal(), allow)
  assert.deepEqual(sends().at(-1).params.message, [qqText('不点名')])
  api.updatePolicy({...next, allowDirect: false})
  now++
  emit(qqEvent(5))
  api.updatePolicy(next)
  now++
  emit(qqEvent(6))
  assert.deepEqual((await api.poll(undefined, signal())).messages.map(m => m.id), ['qq:private:6'])
  const other = '456789'
  api.updatePolicy({...defaults, groups: [other]})
  actions.get_group_list = [{group_id: +other}]
  actions.get_group_member_info = {group_id: +other, user_id: +peer}
  now++
  emit(groupEvent(7))
  emit(groupEvent(8, {group_id: +other}))
  const batch = await api.poll(undefined, signal())
  assert.deepEqual(batch.messages.map(m => m.id), ['qq:' + other + ':8'])
  await api.send(batch.messages[0], '新群', signal(), allow)
  assert.deepEqual(sends().at(-1).params.message, [{type: 'at', data: {qq: peer}}, qqText(' '), qqText('新群')])
})

test('QQ per-sender mention and cross-bot relay toggle independently without reconnecting', async t => {
  const original = globalThis.WebSocket
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const second = '876543'
  const a = mockBot(t, {accountId: bot})
  await a.api.validate(signal())
  const b = mockBot(t, {accountId: second})
  t.after(() => { globalThis.WebSocket = original })
  b.actions.get_login_info = {user_id: +second}
  await b.api.validate(signal())
  const relay = { ...defaults, relayGroups: [group], mentionSender: false }
  a.api.updatePolicy({...relay, accountId: bot})
  b.api.updatePolicy({...relay, accountId: second})
  now++
  a.emit(groupEvent(1))
  const event = (await a.api.poll(undefined, signal())).messages[0]
  await a.api.send(event, '交给你', signal(), allow, b.api)
  assert.deepEqual(a.sends()[0].params.message, [qqText('交给你'), qqText(' '), {type: 'at', data: {qq: second}}])
  await b.api.send(event, '我来吧', signal(), allow)
  assert.deepEqual(b.sends()[0].params.message, [qqText('我来吧')])
  a.emit(groupEvent(2))
  const later = (await a.api.poll(undefined, signal())).messages[0]
  b.actions.get_group_member_info = params => {
    b.api.updatePolicy({...defaults, accountId: second})
    return params
  }
  await assert.rejects(a.api.send(later, '已撤回', signal(), allow, b.api), /变化/)
  assert.equal(a.sends().length, 1)
  assert.equal(b.sends().length, 1)
})

function http(t, channel, config, handler) {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fake')
    if (channel !== 'wechat') assert.equal(options.redirect, 'error')
    const request = { url, method: options.method, body: options.body && JSON.parse(options.body) }
    requests.push(request)
    const value = handler(request)
    assert.notEqual(value, undefined, 'Unexpected request ' + url.pathname)
    return Response.json(value)
  })
  const open = overrides => {
    const api = createTransport({ ...defaults, baseUrl: 'http://127.0.0.1:3210', groups: [], channel, ...config, ...overrides }, 'fake')
    t.after(() => api.close())
    return api
  }
  return { open, requests }
}

test('Matrix pins exactly two users, skips history and edits, recovers limited sync and sends plain text', async t => {
  const senderId = '@owner:local', accountId = '@bot:local', targetId = '!room:local'
  const member = state_key => ({ type: 'm.room.member', state_key, content: { membership: 'join' } })
  const state = [member(accountId), member(senderId)]
  const event = (id, extra) => ({ event_id: id, type: 'm.room.message', sender: senderId, content: { msgtype: 'm.text', body: id }, ...extra })
  const { open, requests } = http(t, 'matrix', { senderId, targetId }, ({ url, method }) => {
    if (url.pathname.endsWith('/whoami')) return { user_id: accountId }
    if (url.pathname.endsWith('/state')) return state
    if (url.pathname.endsWith('/sync')) {
      const since = url.searchParams.get('since')
      assert.deepEqual(JSON.parse(url.searchParams.get('filter')).room.rooms, [targetId])
      return { next_batch: since ? 'two' : 'one', rooms: { join: { [targetId]: { timeline: {
        limited: true, events: since ? [
          event('me', { sender: accountId }), event('outsider', { sender: '@other:local' }),
          event('wrong', { room_id: '!other:local' }), event('photo', { content: { msgtype: 'm.image', body: 'pic' } }),
          event('edit', { content: { msgtype: 'm.text', body: 'edit', 'm.relates_to': { rel_type: 'm.replace' } } }),
          event('latest'),
        ] : [event('old')],
      } } } } }
    }
    if (url.pathname.endsWith('/messages')) {
      assert.equal(url.searchParams.get('from'), 'one')
      return { chunk: [event('missed'), event('latest')], end: 'two' }
    }
    if (method === 'PUT') return { event_id: 'reply' }
  })
  const api = open()
  assert.equal(await api.validate(signal()), accountId)
  assert.deepEqual(await api.poll(undefined, signal()), { cursor: 'one', messages: [] })
  const batch = await api.poll('one', signal())
  assert.deepEqual(batch.messages.map(m => m.text), ['missed', 'latest'])
  await api.send(batch.messages[0], 'plain <text>', signal(), allow)
  const sent = requests.at(-1)
  assert.ok(sent.url.pathname.startsWith('/_matrix/client/v3/rooms/' + encodeURIComponent(targetId) + '/send/m.room.message/'))
  assert.deepEqual(sent.body, { msgtype: 'm.text', body: 'plain <text>' })
  state.push(member('@other:local'))
  await assert.rejects(api.send(batch.messages[1], '不发', signal(), allow), /成员/)
  state.pop()
  await assert.rejects(open({ senderId: '@other:local' }).validate(signal()), /成员/)
  state.push({ type: 'm.room.encryption' })
  await assert.rejects(api.validate(signal()), /加密/)
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1)
})

test('Mattermost only delivers owner-authored, new, unedited text in the pinned DM', async t => {
  const targetId = 'room', senderId = 'owner', accountId = 'bot'
  const channel = { id: targetId, type: 'D' }
  const members = [{ user_id: senderId }, { user_id: accountId }]
  const { open, requests } = http(t, 'mattermost', { targetId, senderId }, ({ url, method }) => {
    if (url.pathname === '/api/v4/users/me') return { id: accountId }
    if (url.pathname === '/api/v4/channels/room') return channel
    if (url.pathname.endsWith('/members')) return members
    if (method === 'POST') return { id: 'sent' }
    if (url.pathname.endsWith('/posts')) {
      const since = Number(url.searchParams.get('since'))
      const values = [{}, { type: 'join' }, { edit_at: 1 }, { delete_at: 2 }, { message: '' }, { file_ids: ['x'] },
        { user_id: accountId }, { user_id: 'other' }, { root_id: 'thread' }, { props: { from_webhook: 'true' } },
        { channel_id: 'other' }, { create_at: since - 1 }]
      const posts = values.map((v, i) => ({ id: 'm' + i, message: '内容', user_id: senderId, create_at: since + i + 1, channel_id: targetId, ...v }))
      return { order: posts.map(p => p.id).reverse(), posts: Object.fromEntries(posts.map(p => [p.id, p])) }
    }
  })
  const api = open()
  const first = await api.poll(undefined, signal())
  assert.deepEqual(first.messages, [])
  const { cursor, messages } = await api.poll(first.cursor, signal())
  assert.ok(Number(cursor) > Number(first.cursor))
  assert.deepEqual(messages, [{ senderId, id: 'm0', text: '内容', receivedAt:Number(first.cursor)+1 }])
  await api.send(messages[0], '好的', signal(), allow)
  assert.deepEqual(requests.at(-1).body, { channel_id: targetId, message: '好的' })
  await assert.rejects(open({ senderId: 'other' }).validate(signal()), /成员/)
  channel.type = 'G'
  await assert.rejects(api.validate(signal()), /私聊/)
})

test('iLink exposes only a candidate before approval, then requires owner text and the exact context for replies', async t => {
  const accountId = 'wxbot', senderId = 'owner'
  const { open, requests } = http(t, 'wechat', { accountId, senderId: '' }, ({ url, body }) => {
    if (url.pathname.endsWith('/sendmessage')) return { ret: 0 }
    assert.ok(url.pathname.endsWith('/getupdates'))
    const item = { type: 1, text_item: { text: '今天好吗' } }
    const msg = (message_id, extra) => ({ message_id, from_user_id: senderId, to_user_id: accountId,
      create_time_ms: Date.now(), context_token: 'bound-context', message_type: 1, message_state: 2, item_list: [item], ...extra })
    return { get_updates_buf: 'next', msgs: [
      msg(1, { from_user_id: accountId }), msg(2, { to_user_id: 'otherBot' }), msg(3, { message_type: 2 }),
      msg(4, { create_time_ms: 100 }), msg(5, { group_id: 'group' }), msg(6, { item_list: [item, { type: 2 }] }),
      msg(7, { item_list: [{ type: 3, voice_item: { text: '语音转文字' } }] }),
      msg(8), msg(9, { from_user_id: 'other', context_token: 'not-for-owner' }),
    ] }
  })
  const unbound = open()
  const first = await unbound.poll(undefined, signal())
  assert.equal(first.messages.length, 1)
  assert.equal(first.messages[0].senderId, senderId)
  assert.equal(first.messages[0].text, '')
  assert.equal(first.messages[0].context, undefined)
  await assert.rejects(unbound.send(first.messages[0], '不发送', signal(), allow))
  const api = open({ senderId })
  const batch = await api.poll(first.cursor, signal())
  assert.equal(requests.at(-1).body.get_updates_buf, 'next')
  assert.equal(batch.messages.length, 1)
  assert.equal(batch.messages[0].text, '今天好吗')
  await api.send(batch.messages[0], '好呀', signal(), allow)
  const { msg } = requests.at(-1).body
  assert.equal(msg.to_user_id, senderId)
  assert.equal(msg.context_token, 'bound-context')
  assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: '好呀' } }])
  assert.equal(requests.filter(r => r.url.pathname.endsWith('/sendmessage')).length, 1)
})
