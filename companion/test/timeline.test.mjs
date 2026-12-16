import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../src/interface/timeline.js', import.meta.url), 'utf8')
const { timelineEntries, recurringTopics, timelineDigest, journalMatches, timelineState } = runInNewContext(
  source + '\n;({ timelineEntries, recurringTopics, timelineDigest, journalMatches, timelineState })',
  { memoryLabels: { event: '共同经历', fact: '事实' }, noteKind: note => note.kind },
  { filename: 'timeline.js' },
)

const now = Date.UTC(2026, 11, 13, 4)
const turn = (seq, prompt, reply = '', noteIds) => ({ seq, prompt, reply, at: now - 100 + seq, source:'main', noteIds })
const note = (id, text, fields = {}) => ({
  id, text, kind: 'event', status: 'active', at: now - 10, ...fields,
})
const entries = (notes, turns = []) =>
  timelineEntries({ notes, life: { items: [] }, history: [] }, turns, now)

test('pending notes and their source prompts stay out of highlights and recurring topics', () => {
  const pending = note('proposal', '准备去看展', { status: 'pending' })
  const items = entries([pending], [turn(7, '陶瓷 展览', '', ['proposal']), turn(3, '陶瓷')])
  assert.equal(items.length, 2)
  assert.equal(items[0].pending, true)
  assert.equal(items[0].clue, true)
  assert.equal(timelineDigest([items[0]]).lines.length, 0)

  const digest = timelineDigest(items)
  assert.equal(digest.pending, 1)
  assert.equal(digest.confirmed, 0)
  assert.equal(digest.turns, 2)
  assert.deepEqual(Array.from(digest.lines, line => line.text), ['陶瓷'])
  assert.equal(digest.topics.length, 0)
})

test('expiry is inclusive and leaves the original conversation available', () => {
  const original = turn(3, '河边散步', '', ['due'])
  const valid = note('later', '约好下次见面', { expiresAt: now + 1 })
  const items = entries([
    note('past', '过期记录', { expiresAt: now - 1 }),
    note('due', '刚到期的约定', { expiresAt: now }),
    valid,
  ], [original])
  assert.deepEqual(Array.from(items, item => item.title), [valid.text, original.prompt])
  assert.equal(items[1].turn, original)
  assert.equal(items[1].note, undefined)
  assert.equal(timelineDigest(items).confirmed, 1)
})

test('Anima note IDs join each note to its evidence and count the linked turn only once', () => {
  const linked = turn(3, '去海边', '记得带伞', ['trip', 'weather'])
  const other = turn(7, '去海边', '周末出发')
  const first = note('trip', '看海', { revised: now })
  const second = note('weather', '天气有雨', { kind: 'fact' })
  const items = entries([second, first], [other, linked])
  assert.equal(items.length, 3)
  assert.equal(items[0].note, first)
  assert.equal(items[0].at, now)
  assert.equal(items[1].note, second)
  for (const item of items.slice(0, 2)) {
    assert.equal(item.turn, linked)
    assert.equal(item.clue, true)
    assert.match(item.search, /记得带伞/)
  }
  assert.equal(items[2].turn, other)
  assert.equal(items[2].note, undefined)
  const digest = timelineDigest(items)
  assert.equal(digest.turns, 2)
  assert.equal(digest.confirmed, 2)
  assert.deepEqual(Array.from(digest.lines, line => line.text), [first.text, second.text, other.prompt])
})

test('reused DSH sequences cannot link new exchanges to archived notes, even before older excerpts load', () => {
  const archived = note('old', '上次的约定', { turnSeq: 3 })
  const unlinked = note('manual', '手动记忆', { turnSeq: 3 })
  const current = turn(3, '新会话', '新回答')
  const earlier = turn(1, '旧会话', '旧回答', ['old'])
  const notes = [archived, unlinked]
  const first = entries(notes, [current])
  assert.equal(first.length, 3)
  assert.ok(first.filter(i=>i.note).every(i=>!i.turn))
  const more = entries(notes, [current, earlier, earlier])
  assert.equal(more.length, 3)
  assert.equal(more.find(i=>i.note===archived).turn, earlier)
  assert.equal(more.find(i=>i.note===unlinked).turn, undefined)
  assert.equal(more.find(i=>i.turn===current).note, undefined)
})

test('group excerpts only expose the owner prompt to search and highlights', () => {
  const group = { ...turn(7, '群内本人发言', '群内其他内容'), source:'group', channel:'qq' }
  const items = entries([], [group])
  assert.equal(journalMatches(items,'群内其他内容').length, 0)
  assert.equal(journalMatches(items,'群内本人发言').length, 1)
  assert.deepEqual(Array.from(timelineDigest(items).lines,line=>line.text), ['群内本人发言'])
})

test('a fresh timeline drops prior excerpts and searches while preserving the return path', () => {
  const state = timelineState()
  state.query = state.topic = '需要遗忘'
  state.turns.push(turn(9, state.query))
  state.resume = {back:()=>{},backLabel:'返回记忆摘录'}
  const fresh = timelineState(state.resume)
  assert.equal(fresh.resume, state.resume)
  assert.equal(fresh.turns.length, 0)
  assert.equal(fresh.query, '')
  assert.equal(fresh.topic, undefined)
})

test('replies, repeated words and duplicate rows for a single turn cannot establish a topic', () => {
  const one = turn(3, '陶瓷 陶瓷 陶瓷', '画展')
  const two = turn(7, '散步', '画展 陶瓷')
  assert.equal(recurringTopics([{ turn: one }, { turn: { ...one } }, { turn: two }]).length, 0)
})

test('a recurring topic reports only the distinct owner turns that mentioned it', () => {
  const items = entries([], [
    turn(3, '陶瓷 陶瓷'), turn(7, '陶瓷'), turn(11, '散步', '陶瓷'),
  ])
  const topics = timelineDigest(items).topics
  assert.equal(topics.length, 1)
  assert.equal(topics[0].word, '陶瓷')
  assert.deepEqual([...topics[0].seqs].sort((a, b) => a - b), [3, 7])
  const topic = topics[0].word
  assert.deepEqual(Array.from(journalMatches(items, topic, topic), row => row.turn.seq), [7, 3])
  assert.deepEqual(Array.from(journalMatches(items, topic), row => row.turn.seq), [11, 7, 3])
})

test('selected topics use the same exact words and turns after paging, without matching unrelated clues', () => {
  const notes = [
    note('case', 'blueberry recipe'),
    note('pending', 'unconfirmed', { status: 'pending' }),
    note('one', 'blue cup'),
    note('two', 'second detail'),
  ]
  const current = [turn(12, 'BLUE', '', ['one','two']), turn(10, 'blue!'), turn(9, 'blue', '', ['pending']), turn(8, 'Blueberry')]
  const items = entries(notes, current)
  const [topic] = timelineDigest(items).topics
  assert.equal(topic.word, 'blue')
  const matched = rows => Array.from(journalMatches(rows, topic.word, topic.word), row => row.turn.seq)
  assert.deepEqual(matched(items), [...topic.seqs])
  assert.deepEqual(matched(items), [12, 10])
  const previous = [turn(7, 'blue'), turn(6, 'green', 'blue'), turn(5, '绿'.repeat(242)+' blue')]
  const earlier = entries(notes, current.concat(previous))
  assert.deepEqual(matched(earlier), [12, 10, 7])
  assert.equal(journalMatches(earlier, 'blue').length, 9)
  assert.equal(journalMatches(earlier, '').length, earlier.length)
})

test('shared grammatical endings do not make unrelated exchanges into clues', () => {
  const items = entries([], [turn(1, '天暗下来，草丛里有几盏小灯。'), turn(2, '回程路上看见一整片晚霞，想把它画下来。')])
  assert.equal(timelineDigest(items).topics.length, 0)
})
