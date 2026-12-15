import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/mentions.tsx', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic',
})
const { registerMentions } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

function setup(t, load) {
  const sessions = Array.from({ length: 4 }, () => randomUUID())
  const workspaceId = 'workspace'
  const snapshot = { items: [{ workspaceId, sessionIds: sessions }], archivedSessionIds: [] }
  const calls = []
  let source, removed = 0
  const services = {
    workspaces: { list: { getSnapshot: () => snapshot } },
    inputTriggers: { registerSource(value) { source = value; return () => { removed++ } } },
  }
  const stop = registerMentions({ get: name => services[name] }, async (path, options) => {
    calls.push({ path, options })
    return Response.json({ workspaceId, ...await load(path.split('/').pop(), options) })
  })
  t.after(() => { if (!removed) stop(); assert.equal(removed, 1) })
  const show = (sessionId, query = '', options = {}) => source.candidates({ sessionId },
    { query, signal: new AbortController().signal, ...options })
  const pick = (sessionId, candidate, action = 'pick') => source.onPick({ session: { sessionId }, candidate, action })
  return { show, pick, sessions, source, snapshot, calls, stop }
}

const members = (...names) => names.map((name, i) => ({ id: 'new-actor-' + i, name }))
const names = items => items.map(item => item.name)

test('native @ candidates share one read across superseded queries and insert a scoped plain-text mention', async t => {
  const { show, pick, sessions: [sid], calls, source } = setup(t, () => ({
    kind: 'public', members: members('澄风', '清风', '风', 'ALi', '有 空格', '全体'),
  }))
  assert.equal(source.trigger, '@')
  const controller = new AbortController()
  const canceled = show(sid, '', { signal: controller.signal })
  controller.abort()
  const hits = await show(sid, '风')
  assert.deepEqual(await canceled, [])
  assert.deepEqual(names(hits), ['风', '澄风', '清风'])
  assert.deepEqual(names(await show(sid, 'ali')), ['ALi'])
  assert.deepEqual(names(await show(sid)), ['澄风', '清风', '风', 'ALi', '全体'])
  assert.deepEqual(pick(sid, hits[2]), { text: '@清风 ' })
  assert.deepEqual(pick(sid, (await show(sid, 'all'))[0]), { text: '@全体 ' })
  assert.equal(pick(randomUUID(), hits[2]), undefined)
  assert.equal(pick(sid, hits[2], 'drill'), undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/api/companions/v1/rooms/mentions/' + sid)
  assert.equal(calls[0].options.credentials, 'same-origin')
  assert.equal(calls[0].options.cache, 'no-store')
})

test('private, archived and other workspaces never suggest participants, menus stop at plugin disposal', async t => {
  const { show, sessions: [sid], snapshot, calls, stop } = setup(t, () => ({ kind: null, members: members('桃桃') }))
  for (const options of [{ drilled: true }, { quoted: true }]) assert.deepEqual(await show(sid, '', options), [])
  assert.deepEqual(await show(sid, 'file.txt'), [])
  assert.deepEqual(await show('../state'), [])
  assert.equal(calls.length, 0)
  assert.deepEqual(await show(sid), [])
  assert.deepEqual(await show(sid, '桃'), [])
  assert.deepEqual(await show(randomUUID()), [])
  snapshot.archivedSessionIds.push(sid)
  assert.deepEqual(await show(sid), [])
  stop()
  assert.equal(calls[0].options.signal.aborted, true)
  assert.deepEqual(await show(sid), [])
  assert.equal(calls.length, 1)
})

test('QQ and legacy group @ menus publish local scope and actual response limits, even after filtering', async t => {
  const { show, pick, sessions: [qq, custom, single], snapshot } = setup(t, sid => ({
    kind: sid === qq ? 'qq' : sid === custom ? 'custom' : 'public',
    members: sid === single ? members('明月') : members(...Array.from({ length: 28 }, (_, i) => '成员' + i), '成员'),
  }))
  const items = await show(qq)
  assert.equal(items.length, 25)
  assert.match(items[0].section, /仅在 DSH 回复/)
  assert.match(items.at(-1).description, /8 位/)
  assert.equal((await show(qq, '成员'))[0].name, '成员')
  assert.deepEqual(names(await show(qq, '27')), ['成员27'])
  assert.match((await show(custom, '全体'))[0].description, /3 位/)
  assert.deepEqual(names(await show(single)), ['明月'])
  snapshot.archivedSessionIds.push(qq)
  assert.deepEqual(await show(qq), [])
  assert.equal(pick(qq, items[0]), undefined)
})
