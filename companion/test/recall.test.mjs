import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/memory.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
})
const { recall } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

const now = Date.UTC(2026, 11, 1)
const day = 86_400_000
const note = (text, overrides) => Object.freeze({
  text, kind: 'preference', status: 'active', at: now, importance: 8, pinned: false, ...overrides,
})
function texts(notes, query) {
  const output = recall(notes, query, now)
  assert.ok(output.length <= 1400)
  if (!output) return []
  const rows = output.split('\n').map(line => JSON.parse(line))
  assert.ok(rows.length <= 7)
  return rows.map(row => row.text)
}

test('a meaningful single Han character may match a compound on the other side', () => {
  const notes = [note('我喜欢猫'), note('我喜欢红茶'), note('我喜欢白桃茶'), note('我养了一只小狗')]
  for (const query of ['猫', '能养猫吗', '你觉得养猫怎么样？', '猫咪']) {
    assert.deepEqual(texts(notes, query), ['我喜欢猫'], query)
  }
  assert.deepEqual(texts([note('我对猫毛过敏')], '猫'), ['我对猫毛过敏'])
  assert.deepEqual(texts(notes, '白桃'), ['我喜欢白桃茶'])
})

test('question classifiers do not hide a single-character subject', () => {
  const notes = [note('我喜欢喝白牡丹茶'), note('我喜欢喝咖啡'), note('我喜欢红色')]
  for (const classifier of ['哪类','哪种','哪一种','哪一款','哪个','哪几种']) {
    const query = '我喜欢喝'+classifier+'茶？'
    assert.deepEqual(texts(notes, query), ['我喜欢喝白牡丹茶'], query)
  }
})

test('shared preference wording and common syllables do not select unrelated memories', () => {
  const notes = [note('我喜欢红茶'), note('我喜欢猫'), note('我喜欢耳机'), note('我喜欢可乐')]
  for (const query of ['我喜欢听什么歌', '喜欢', '我', '吗', '还记得吗', '我喜欢坐飞机', '我喜欢什么音乐']) {
    assert.deepEqual(texts(notes, query), [], query)
  }
  notes.push(note('我喜欢听动画主题歌'))
  assert.deepEqual(texts(notes,'我喜欢听什么歌'), ['我喜欢听动画主题歌'])
  assert.deepEqual(texts(notes,'我喜欢养猫吗'), ['我喜欢猫'])
})

test('a unique explicit preference can supply context for a category question', () => {
  const notes = [note('我最喜欢黄桃'), note('我喜欢红茶'), note('我喜欢猫')]
  assert.deepEqual(texts(notes, '你还记得我最喜欢哪种水果吗'), ['我最喜欢黄桃'])
  assert.deepEqual(texts(notes, '我喜欢听什么歌'), [])
  assert.deepEqual(texts(notes, '我最喜欢哪首歌'), [])
  notes.push(note('我最喜欢猫'))
  assert.deepEqual(texts(notes, '我最喜欢哪种水果'), [])
  assert.deepEqual(texts(notes, '黄桃'), ['我最喜欢黄桃'])
})

test('rare topic evidence survives common keywords and crowded background material', () => {
  const rare = note('喜欢小提琴', {at: now - 360 * day, importance: 1})
  const broad = Array.from({length:25},(_,i)=>note('音乐会场次'+i, {importance:10}))
  const query = '音乐会里有小提琴吗'
  assert.equal(texts([...broad,rare], query)[0], rare.text)
  const crowded = Array.from({length:12},(_,i)=>note('一般约定'+i+'。'.repeat(380), {
    kind:'boundary', pinned: i<6,
  }))
  assert.equal(texts([...crowded,...broad,rare],query)[0], rare.text)
})

test('unrelated recall still respects pins, boundaries, relationships and recent events', () => {
  const retained = [
    note('固定资料', {pinned:true}),
    note('不要用绰号', {kind:'boundary'}),
    note('我们是老朋友', {kind:'relationship'}),
    note('昨天去看了展览', {kind:'event',at:now-day}),
  ]
  const notes = [...retained, note('去年看了场电影', {kind:'event', at:now-180*day}), note('我喜欢红茶')]
  assert.deepEqual(texts(notes,'你好'), retained.map(n=>n.text))
})

test('pending and expired items stay invisible to topical, fallback and background retrieval', () => {
  const notes = [
    note('我最喜欢黄桃', {status:'pending'}),
    note('我最喜欢甜瓜', {expiresAt:now}),
    note('秘密猫咪', {status:'pending', pinned:true}),
    note('私密乐队', {kind:'boundary',expiresAt:now-1}),
  ]
  for (const query of ['我最喜欢哪种水果', '黄桃', '猫', '乐队', '甜瓜']) assert.deepEqual(texts(notes,query), [])
})

test('word normalization, replacements and independent profiles stay isolated', () => {
  const first = note('我喜欢Jazz和蓝调')
  const second = note('我喜欢民谣')
  assert.deepEqual(texts([first], 'ＪＡＺＺ'), [first.text])
  assert.deepEqual(texts([second], 'jazz'), [])
  assert.deepEqual(texts([first], 'jazz'), [first.text])
  assert.deepEqual(texts([first], 'jazzier'), [])
})
