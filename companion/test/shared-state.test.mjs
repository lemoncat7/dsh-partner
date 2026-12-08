import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dist/index.js'

test('shared roster merges browser imports, commits images with edits, and preserves deletions and session identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'companions-store-'))
  const workspace = { id: 'test-workspace', path: root, sessionIds: [] }
  const archivedSessionIds = []
  const registry = { archivedSessionIds, create: async () => workspace }
  let handle, release
  const server = createServer((req, res) => handle(req, res))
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
      workspaceRegistry: registry,
      get: (name) =>
        name === 'webServer'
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
  for (const path of ['state', 'events', 'images/upload-' + 'a'.repeat(32)]) {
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
  release()
  await mount()
  assert.deepEqual(await state(), saved)
  assert.equal((await ok('chat', { id: entry.id })).session, calls[0].session)
  archivedSessionIds.push(calls[0].session)
  assert.equal((await post('chat', { id: entry.id })).status, 409)
  await ok('remove', { id: other.id })
  await ok('import', { entry: other, image: image.toString('base64') })
  assert.deepEqual(
    (await state()).created.map((c) => c.id),
    [entry.id]
  )
  assert.equal((await fetch(url + 'images/' + other.portrait)).status, 404)
})
