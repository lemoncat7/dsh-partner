import { randomUUID } from 'node:crypto'
import { matrixTimeline } from '../../../src/channels/direct/matrix-timeline.js'
import { matrixMessage } from '../../../src/channels/direct/message.js'
import type { Incoming } from '../channel-types.js'
import { identifier, plain, type ProtocolFactory } from './protocol.js'

// Keep the fixed-DM protocol independent of the legacy Markdown renderer,
// attachment stack and automatic room discovery.
export const directProtocol:ProtocolFactory=({config,token,check})=>{
  const { targetId, senderId, baseUrl } = config
  const matrix = config.channel === 'matrix'
  if (!config.allowDirect || !identifier(targetId) || targetId === '.' || targetId === '..')
    throw Error('请指定本人和机器人之间的双人会话。')
  const room = encodeURIComponent(targetId)
  const path = matrix ? '/_matrix/client/v3/rooms/' + room : '/api/v4/channels/' + room
  async function request(endpoint: string, signal: AbortSignal, payload?: object): Promise<any> {
    signal.throwIfAborted()
    const response = await fetch(baseUrl + endpoint, {
      method: !payload ? 'GET' : matrix ? 'PUT' : 'POST',
      headers: { Authorization: 'Bearer ' + token, ...(payload && { 'Content-Type': 'application/json' }) },
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      ...(payload && { body: JSON.stringify(payload) }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('渠道请求未成功（HTTP ' + response.status + '）。')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > 4 * 1024 * 1024) throw Error('渠道响应超过大小限制。')
      chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw Error('渠道响应格式无效。') }
  }
  return {
    async validate(signal) {
      const who = await request(matrix ? '/_matrix/client/v3/account/whoami' : '/api/v4/users/me', signal)
      const account = check(matrix ? who?.user_id : who?.id)
      let members: unknown[]
      if (matrix) {
        const state = await request(path + '/state', signal)
        if (!Array.isArray(state) || state.some(e => e?.type === 'm.room.encryption' ||
          e?.type === 'm.room.tombstone' || (e?.type === 'm.room.join_rules' && e.content?.join_rule !== 'invite') ||
          (e?.type === 'm.room.history_visibility' && e.content?.history_visibility === 'world_readable') ||
          (e?.type === 'm.room.member' && e.content?.membership === 'invite')))
          throw Error('请选择未加密、仅限本人和机器人加入的 Matrix 私聊。')
        members = state.filter(e => e?.type === 'm.room.member' && e.content?.membership === 'join').map(e => e.state_key)
      } else {
        const channel = await request(path, signal)
        if (channel?.id !== targetId || channel.type !== 'D' || channel.delete_at)
          throw Error('Mattermost 只支持指定双人私聊。')
        const list = await request(path + '/members?page=0&per_page=3', signal)
        if (!Array.isArray(list)) throw Error('Mattermost 成员信息无效。')
        members = list.map(m => m?.user_id)
      }
      if (members.length !== 2 || !members.includes(senderId) || !members.includes(account))
        throw Error('双人会话成员与绑定账号不匹配。')
      return account
    },
    async poll(cursor, signal) {
      const messages: Incoming[] = []
      if (matrix) {
        const filter = JSON.stringify({ room: { rooms: [targetId], timeline: { limit: 100 } }, presence: { types: [] } })
        const query = new URLSearchParams({ filter, timeout: cursor ? '20000' : '0' })
        if (cursor) query.set('since', cursor)
        const data = await request('/_matrix/client/v3/sync?' + query, signal)
        if (!identifier(data?.next_batch, 16_384)) throw Error('Matrix 同步游标无效。')
        const timeline = data.rooms?.join?.[targetId]?.timeline
        const events = await matrixTimeline(targetId, timeline, cursor, data.next_batch, p => request(p, signal), signal)
        for (const event of events) {
          if (!event || (event.room_id !== undefined && event.room_id !== targetId) ||
              event.unsigned?.redacted_because || event.content?.['m.relates_to'] || event.content?.['m.new_content'] ||
              event.content?.msgtype !== 'm.text' || event.content.file || event.content.url || !identifier(event.event_id)) continue
          const m = matrixMessage(event, senderId, targetId)
          const text = plain(m?.text)
          if (m && text) messages.push({ id: m.id, senderId, text,
            ...(m.timestamp!==undefined && Number.isSafeInteger(m.timestamp) && {receivedAt:m.timestamp}) })
        }
        return { cursor: data.next_batch, messages }
      }
      // First poll sets a watermark without replaying old conversations.
      if (!cursor) return { cursor: String(Date.now()), messages }
      const since = Number(cursor)
      if (!Number.isSafeInteger(since) || since <= 0) throw Error('Mattermost 同步游标无效。')
      const posts = await request(path + '/posts?per_page=200&since=' + since, signal)
      if (!Array.isArray(posts?.order) || !posts.posts || posts.order.length >= 200)
        throw Error('Mattermost 消息列表异常或积压过多，已保留原游标。')
      let next = since
      for (const id of posts.order.slice().reverse()) {
        const p = posts.posts[id]
        if (!identifier(id) || p?.id !== id || p.channel_id !== targetId || !Number.isSafeInteger(p.create_at) ||
            p.create_at <= since || p.create_at > Date.now() + 60_000) continue
        next = Math.max(next, p.create_at)
        if (p.user_id !== senderId || p.type || p.root_id || p.delete_at || p.edit_at || p.file_ids?.length ||
            p.props?.from_webhook || p.props?.override_username || p.props?.attachments?.length ||
            p.metadata?.files?.length || p.metadata?.embeds?.length) continue
        const text = plain(p.message)
        if (text) messages.push({ id, senderId, text, receivedAt:p.create_at })
      }
      return { cursor: String(next), messages }
    },
    async send(_event, reply, signal, guard) {
      guard()
      if (matrix) {
        const sent = await request(path + '/send/m.room.message/' + randomUUID(), signal, { msgtype: 'm.text', body: reply })
        if (!identifier(sent?.event_id)) throw Error('Matrix 未确认发送结果。')
      } else {
        const sent = await request('/api/v4/posts', signal, { channel_id: targetId, message: reply })
        if (!identifier(sent?.id)) throw Error('Mattermost 未确认发送结果。')
      }
    },
    close() {},
  }
}
