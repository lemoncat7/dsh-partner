import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'

test('shared roster merges browser imports, commits images with edits, and preserves deletions and session identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'companions-store-'))
  const workspace = { id: 'test-workspace', path: root, sessionIds: [] }
  const archivedSessionIds = []
  const registry = { archivedSessionIds, create: async () => workspace, get: id => id === workspace.id ? workspace : undefined }
  let storage, eventsPage
  let handle, release
  let admitted
  const server = createServer((req, res) => handle(req, res, admitted))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/api/companions/v1/'
  t.after(async () => {
    release()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  async function mount() {
    const tasks = []
    const web = {
      register(route) {
        handle = route.handler
        return () => {}
      },
    }
    const ctx = {
      on: () => () => {},
      systemPrompt: { section: () => () => {} },
      workspaceRegistry: registry,
      get: (name) =>
        name === 'sessionPersistence' ? storage : name === 'webServer'
          ? web
          : {
              admit(req) {
                const role = req.headers['x-test-role']
                return role === 'anonymous'
                  ? { rejection: 401 }
                  : { peer: { principal: { kind: role || 'owner' }, signal: new AbortController().signal } }
              },
            },
      inject: (_, f) => f(ctx),
      effect: (fn) => tasks.push(fn()),
      sessionController: {
        events: (...args) => eventsPage(...args),
        async create({ sessionId }) {
          await new Promise((resolve) => setTimeout(resolve, 10))
          workspace.sessionIds.push(sessionId)
          return { sessionId }
        },
        async rename() {},
      },
    }
    apply(ctx, { workspacePath: root })
    const clean = await Promise.all(tasks)
    release = () => clean.reverse().forEach((f) => f?.())
  }
  const post = (op, body) =>
    fetch(url + op, {
      method: 'POST',
      headers: { 'x-dsh-companions-request': '1' },
      body: JSON.stringify(body),
    })
  const ok = async (op, body) => {
    const response = await post(op, body)
    assert.equal(response.status, 200)
    return response.json()
  }
  const state = () => fetch(url + 'state').then((r) => r.json())
  await mount()
  // A peer is supplied by the server, never reconstructed from client headers.
  const live = new AbortController()
  admitted = { principal: {kind:'owner'}, signal:live.signal }
  assert.equal((await fetch(url + 'state', {headers:{'x-test-role':'anonymous'}})).status,200)
  live.abort()
  assert.equal((await fetch(url + 'state')).status,403)
  admitted = { principal:{kind:'share-viewer'}, signal:new AbortController().signal }
  assert.equal((await fetch(url + 'state')).status,403)
  assert.equal((await post('trial',{})).status,403)
  assert.equal((await post('continuity',{op:'list'})).status,403)
  admitted = undefined
  for (const path of ['state', 'events', 'recent/new-first', 'history/new-first', 'session/new-first', 'images/upload-' + 'a'.repeat(32)]) {
    assert.equal((await fetch(url + path, { headers: { 'x-test-role': 'anonymous' } })).status, 401)
    assert.equal((await fetch(url + path, { headers: { 'x-test-role': 'grant' } })).status, 403)
  }
  const entry = { id: 'new-first', group: 'male', name: '云舟', appearance: 'random', portrait: 'male-01' }
  const other = {
    id: 'new-second',
    group: 'child',
    name: '林林',
    appearance: 'upload',
    portrait: 'upload-' + 'a'.repeat(32),
    cutout: true,
  }
  const image = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
  await ok('import', { entry, preferences: { mood: false } })
  await ok('save', { entry: { ...entry, name: '云舟新名' }, version: 1 })
  await ok('import', { entry, preferences: { mood: true, spaceTheme: 'olive' } })
  assert.equal((await state()).created[0].name, '云舟新名')
  assert.deepEqual((await state()).preferences[entry.id], { mood: false, spaceTheme: 'olive' })
  assert.equal((await post('save', { entry, version: 1 })).status, 409)
  assert.equal((await post('save', { entry: other, creating: true })).status, 400)
  assert.equal((await state()).created.length, 1)
  await ok('import', { entry: other })
  assert.deepEqual((await state()).missingUploads, [other.portrait])
  await ok('import', { entry: other, image: image.toString('base64') })
  assert.deepEqual(Buffer.from(await (await fetch(url + 'images/' + other.portrait)).arrayBuffer()), image)
  await ok('pin', { id: other.id })
  await Promise.all([
    ok('preferences', { id: entry.id, changes: { mood: true } }),
    ok('preferences', { id: entry.id, changes: { memoryMode: 'paused' } }),
  ])
  const calls = await Promise.all([ok('chat', { id: entry.id }), ok('chat', { id: entry.id })])
  assert.equal(workspace.sessionIds.length, 1)
  assert.equal(calls[0].session, calls[1].session)
  const saved = await state()
  assert.equal(saved.first, other.id)
  assert.equal(saved.preferences[entry.id].memoryMode, 'paused')
  assert.equal(saved.preferences[entry.id].mood, true)
  await t.test('only the explicit current-session view reads DSH when Brain is unavailable', async () => {
    const id = calls[0].session
    const urlFor = (who) => url + 'session/' + who.id
    const getRecent = () => fetch(urlFor(entry)).then(r => r.json())
    assert.deepEqual(await fetch(urlFor(other)).then(r => r.json()), { turns: [] })
    const msg = (text) => [{ type: 'text', text }]
    const line = (type, data, seq) => ({ type, data, seq, time: 1000 + seq, surfaceOp: 'append' })
    const user = (text, seq, kind = 'user') => line('user/message', { source: { kind }, content: msg(text) }, seq)
    const answer = (text, seq) => line('assistant/message', { message: { content: msg(text) } }, seq)
    const log = [
      user('不属于本伙伴的旧话', 199), user('进展如何？', 200),
      line('assistant/message', { message: { content: [...msg('工具前的文字'), { type: 'tool-call' }] } }, 201),
      line('todo/write', { todos: [{ content: '查目录', status: 'pending' }] }, 202),
      line('todo/write', { todos: [{ content: '查目录', status: 'completed' }, { content: '核对书名', status: 'in_progress' }] }, 203),
      answer('在核对最后一本。', 204),
      { ...answer('替换写入', 205), surfaceOp: { op: 'replace' } },
      line('turn/end', {}, 206), user('内部通知', 207, 'injection'), answer('内部回复', 208),
      line('turn/end', {}, 209), user('下一本呢？', 210),
      line('assistant/message', { interrupted: true, message: { content: msg('半句话') } }, 211),
    ]
    const reads = []
    let count = 212, revision = 'r1', closed = 0
    storage = {
      async stat(target) {
        assert.equal(target, id)
        return { revision, header: { isSeeded: true }, eventCount: count }
      },
      async open(target, mode) {
        assert.equal(target, id); assert.equal(mode, 'read')
        return { inheritedEventCount: 200, read: async (offset, length) => {
          reads.push([offset, length])
          return { events: log.filter(e => e.seq >= offset && e.seq < offset + length) }
        }, close: async () => { closed++ } }
      },
    }
    const initial = await getRecent()
    assert.deepEqual(initial.turns.map(t => t.prompt), ['下一本呢？', '进展如何？'])
    assert.equal(initial.turns[0].reply, undefined)
    assert.equal(initial.turns[1].reply, '在核对最后一本。')
    assert.deepEqual(initial.turns[1].progress, { at: 1203, total: 2, completed: 1, active: '核对书名', finished: '查目录' })
    assert.deepEqual(await getRecent(), initial)
    assert.deepEqual(reads, [[200, 12]])
    assert.equal(closed, 1)
    revision = 'r2'; count = undefined
    log.push(answer('下次带来。', 212))
    eventsPage = async (request) => {
      assert.deepEqual(request, { address: { kind: 'session', sessionId: id }, maxMessages: 8 })
      return { records: log.map(event => ({ type: 'event', event })) }
    }
    const tail = await getRecent()
    assert.equal(tail.turns[0].reply, '下次带来。')
    assert.equal(tail.turns.length, 2)
    assert.equal(closed, 2)
    revision = 'r3'; count = 9000
    assert.deepEqual(await getRecent(), { turns: [] })
    assert.deepEqual(reads[1], [8840, 160])
    const timeline = url + 'history/' + entry.id
    assert.equal((await fetch(timeline, { headers: { 'x-test-role': 'share-viewer' } })).status, 403)
    const offline={available:false,turns:[]}
    assert.deepEqual(await fetch(url + 'history/' + other.id).then(r => r.json()), offline)
    assert.deepEqual(await fetch(url + 'recent/' + entry.id).then(r => r.json()), offline)
    for (const before of ['', '0', '-1', '1.5', '01', '9007199254740992'])
      assert.equal((await fetch(timeline + '?before=' + before)).status, 400, 'Invalid cursor ' + before)
    assert.equal(reads.length, 2, 'Denied, unlinked and invalid history requests must not read the log')

    // Even a completed host turn cannot stand in for an Anima grant.
    revision = 'r4'; count = 217
    log.push(line('turn/start', { turn: 3 }, 213), user('下次聊什么？', 214),
      line('assistant/message', { turn: 3, message: { content: msg('一起选本书吧。') } }, 215),
      line('turn/end', { turn: 3, reason: { kind: 'completed' } }, 216))
    const page = await fetch(timeline)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('cache-control'), /no-store/)
    assert.deepEqual(await page.json(), offline)
    assert.deepEqual(await fetch(timeline + '?before=213').then(r => r.json()), offline)
    assert.equal(reads.length,2)
    workspace.sessionIds.splice(0, 1)
    assert.equal((await fetch(urlFor(entry))).status, 409)
    assert.deepEqual(await fetch(timeline).then(r=>r.json()),offline)
    workspace.sessionIds.push(id)
    assert.deepEqual(await state(), saved)
  })
  release()
  await mount()
  assert.deepEqual(await state(), saved)
  assert.equal((await ok('chat', { id: entry.id })).session, calls[0].session)
  archivedSessionIds.push(calls[0].session)
  assert.equal((await fetch(url + 'session/' + entry.id)).status, 409)
  for(const view of ['recent','history'])
    assert.deepEqual(await fetch(url+view+'/'+entry.id).then(r=>r.json()),{available:false,turns:[]})
  assert.equal(workspace.sessionIds.length, 1, 'history lookups do not open a new chat')
  const opened = await Promise.all(Array.from({length:8}, () => ok('chat', { id: entry.id })))
  const next = opened[0].session
  assert.notEqual(next, calls[0].session)
  assert.ok(opened.every(o => o.session === next))
  assert.deepEqual(archivedSessionIds, [calls[0].session])
  assert.deepEqual(workspace.sessionIds, [calls[0].session, next])
  release()
  await mount()
  assert.equal((await ok('chat', { id: entry.id })).session, next)
  workspace.sessionIds.pop()
  assert.equal((await post('chat', { id: entry.id })).status, 409, 'do not replace a moved session')
  assert.deepEqual(workspace.sessionIds, [calls[0].session])
  workspace.sessionIds.push(next)
  await ok('remove', { id: other.id })
  await ok('import', { entry: other, image: image.toString('base64') })
  assert.deepEqual(
    (await state()).created.map((c) => c.id),
    [entry.id]
  )
  assert.equal((await fetch(url + 'images/' + other.portrait)).status, 404)
  await t.test('optional card library serves only authenticated, verified public art', async () => {
    const { revision } = JSON.parse(await readFile(new URL('../portrait-library.json', import.meta.url), 'utf8'))
    const src = await readFile(new URL('../portraits/male/01.webp', import.meta.url))
    const base = url + 'portraits/' + revision + '/'
    assert.equal((await state()).portraitRevision, undefined)
    assert.equal((await fetch(base + 'male-01')).status, 404)
    const dir = join(root, '.companions', 'portraits', revision, 'male')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '01.webp'), src)
    await writeFile(join(dir, '02.webp'), src)
    release()
    await mount()
    assert.equal((await state()).portraitRevision, revision)
    const res = await fetch(base + 'male-01')
    assert.match(res.headers.get('cache-control'), /private.*immutable/)
    assert.equal(res.headers.get('content-type'), 'image/webp')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), src)
    for (const key of ['male-02', 'male-03', 'male-00', 'male-01/extra', 'toString'])
      assert.equal((await fetch(base + key)).status, 404)
    assert.equal((await fetch(url + 'portraits/stale/male-01')).status, 404)
    for (const [role, status] of [['anonymous', 401], ['grant', 403]])
      assert.equal((await fetch(base + 'male-01', { headers: { 'x-test-role': role } })).status, status)
  })
})
