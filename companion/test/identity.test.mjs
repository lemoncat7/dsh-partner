import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as companions from '../dist/index.js'

test('DSH role settings are versioned, literal and limited to the linked primary session', { timeout: 10000 }, async t => {
  const path = await mkdtemp(join(tmpdir(), 'companion-roles-'))
  const workspace = { id: 'companions', path, sessionIds: ['ordinary'] }
  const registry = {
    archivedSessionIds: [],
    create: async () => workspace,
    get: id => id === workspace.id ? workspace : undefined,
  }
  const root = new Context()
  const split = !(await import('@deepseek-ai/dsh-session')).SessionStore
  const services = []
  const logs = new Map()
  if (split) {
    for(const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection']){
      services.push(await root.plugin((await import('@deepseek-ai/'+name)).default))
    }
  }
  const prompt = await root.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: 'host' })
  let handler, active, ready
  root.provide('workspaceRegistry', registry)
  root.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } }) })
  root.provide('webServer', { register(route) {
    handler = route.handler
    ready.resolve()
    return () => { handler = undefined }
  } })
  root.provide('sessionController', {
    async create({ sessionId, workspaceId }) {
      assert.equal(workspaceId, workspace.id)
      workspace.sessionIds.push(sessionId)
      return { sessionId }
    },
    async rename() {},
  })
  async function mount() {
    ready = Promise.withResolvers()
    active = await root.plugin(companions, { workspacePath: path })
    await ready.promise
  }
  t.after(async () => {
    await active?.dispose()
    await prompt.dispose()
    for (const {data} of logs.values()) await data.close()
    for(const service of services.reverse())await service.dispose()
    await rm(path, { recursive: true, force: true })
  })
  async function call(action, body, expected = 200) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? 'POST' : 'GET',
      url: '/api/companions/v1/' + action,
      headers: { 'x-dsh-companions-request': '1' },
    })
    let status, data
    await handler(req, { writeHead(code) { status = code }, end(raw) { data = JSON.parse(raw) } })
    assert.equal(status, expected, action + ' ' + JSON.stringify(data))
    return data
  }
  const offsets = new Map()
  const assemble = async (id, header = {}) => {
    if (!id) return renderPrompt(await root.systemPrompt.assemble({}))
    const key = JSON.stringify([id,header.origin])
    if (split && !logs.has(key)) {
      const meta = header.origin ? { ...header, parentSession:'ordinary', delegationDepth:1 } : undefined
      const data = await root.sessionData.create(id,meta)
      logs.set(key,{data,session:root.sessions.prepare(data,{mode:'create'})})
    }
    const session = logs.get(key)?.session ?? { id, header, firstLiveSeq: 0 }
    const agent = { id, session }
    const seq = offsets.get(key) ?? 0
    const turn = seq + 1
    offsets.set(key,turn)
    root.emit('session/event', session, { type: 'turn/start', seq, data: {turn} })
    agentEvents(root, agent).emit('agent/inbox/claimed', {turn,
      message: {source:{kind:'user'}, content:[{type:'text',text:'你好'}]} })
    return renderPrompt(await root.systemPrompt.assemble({agent}))
  }

  await mount()
  const a = { id: 'new-alpha', name: '甲', group: 'child', bio: '观察云朵' }
  const b = { id: 'new-bravo', name: '乙', group: 'male' }
  const identity = {
    roleText: '{{unknown}}\n角色文本', drive: '探索', voice: '轻快', address: '队长', initialRelation: '朋友',
    instructions: '保留细节', boundary: '先询问', greeting: '出发啦', chatStyle: '短句', groupPersona:'只在群里使用的身份',
  }
  await call('save', { entry: a, creating: true, identity })
  await call('save', { entry: b, creating: true, identity: { roleText: '沿海旅行' } })
  const { session: first } = await call('chat', { id: a.id })
  const { session: second } = await call('chat', { id: b.id })
  assert.notEqual(first, second)
  assert.equal((await stat(join(path, a.id))).isDirectory(), true)
  const initial = await assemble(first)
  for (const [key,value] of Object.entries(identity))
    assert.equal(initial.includes(value), !['greeting','groupPersona'].includes(key),key)
  assert.match(initial, /新?甲/)
  assert.match(initial, /new-alpha/)
  assert.doesNotMatch(initial, /沿海旅行/)
  assert.match(await assemble(second), /沿海旅行/)
  assert.doesNotMatch(await assemble(second), /队长/)
  assert.equal(await assemble(), 'host')
  assert.equal(await assemble('ordinary'), 'host')
  assert.equal(await assemble('old-partner'), 'host')
  assert.equal(await assemble(first, { origin: 'subagent' }), 'host')
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare')
  for (let i = 0; i < 100; i++) assert.equal(await assemble(first), initial)
  assert.equal(prepare.mock.callCount(), 0)
  prepare.mock.restore()

  const edited = { entry: { ...a, name: '新甲' }, version: 1, identity: { voice: '低缓', boundary: '' } }
  assert.deepEqual(await call('save', edited), { version: 2 })
  assert.deepEqual(await call('save', edited), { version: 2 })
  await call('save', { ...edited, identity: { voice: '冲突' } }, 409)
  await call('preferences', { id: a.id, changes: { identity: { voice: '跳过版本检查' } } }, 400)
  for (const invalid of [{ enabled: 1 }, { address: '字'.repeat(41) }, { roleText: '字'.repeat(48001) }])
    await call('save', { entry: a, version: 2, identity: invalid }, 400)
  const updated = await assemble(first)
  assert.match(updated, /新甲/)
  assert.match(updated, /低缓/)
  assert.doesNotMatch(updated, /冲突|先询问|轻快/)
  assert.match(updated, /队长/)
  assert.deepEqual((await call('state')).preferences[a.id].identity, { ...identity, ...edited.identity })
  await active.dispose()
  assert.equal(await assemble(first), 'host')
  await mount()
  assert.equal(await assemble(first), updated)
  assert.equal((await call('chat', { id: a.id })).session, first)
  registry.archivedSessionIds.push(first)
  assert.equal(await assemble(first), 'host')
  registry.archivedSessionIds.pop()
  workspace.sessionIds.splice(workspace.sessionIds.indexOf(first), 1)
  assert.equal(await assemble(first), 'host')
  workspace.sessionIds.push(first)
  assert.equal(await assemble(first), updated)
  await call('save', { entry: a, version: 2, identity: { enabled: false } })
  assert.equal(await assemble(first), 'host')
  await call('save', { entry: a, version: 3, identity: { enabled: true } })
  assert.match(await assemble(first), /低缓/)
  await call('remove', { id: a.id })
  assert.equal(await assemble(first), 'host')
  assert.match(await assemble(second), /沿海旅行/)
  await t.test('independent edits keep optional background, agreements and public persona separate', async () => {
    const lore = [
      { title: '出发', keywords: ['你好', '一，二'], content: '准备好小船', enabled: true },
      { title: '旧资料', keywords: ['你好'], content: '准备好纸鸢', enabled: false },
    ]
    const extra = { lore, instructions: '注意天气', groupPersona: '只在群里讲冷笑话' }
    const entry = { ...b, bio: '看海的人' }
    await call('save', { entry: b, version: 1, identity: extra })
    await call('save', { entry, version: 2, identity: {} })
    await call('save', { entry, version: 3, identity: { roleText: '沿海探险' } })
    assert.deepEqual((await call('state')).preferences[b.id].identity, { ...extra, roleText: '沿海探险' })
    const text = await assemble(second)
    for (const value of ['沿海探险', '注意天气', '准备好小船']) assert.ok(text.includes(value))
    assert.doesNotMatch(text, /准备好纸鸢|只在群里讲冷笑话|看海的人/)
    await call('save', { entry, version: 4, identity: { roleText: '', lore: [] } })
    const fallback = await assemble(second)
    assert.match(fallback, /看海的人/)
    assert.match(fallback, /注意天气/)
    assert.doesNotMatch(fallback, /沿海探险|准备好小船|只在群里讲冷笑话/)
  })
  registry.get = () => undefined
  assert.equal(await assemble(second), 'host')
})
