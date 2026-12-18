import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/mind.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
})
const { Minds } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

// Exercise both the prompt and the completed-turn proposal gate. Every
// example starts with the same mood, without publishing the candidate state.
function fixture(t, mood = 'playful') {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE partners (id TEXT, prefs TEXT)')
  const minds = new Minds(db)
  const at = Date.UTC(2026, 11, 1)
  minds.persist('x', minds.seed({ score: 56, policy: 'automatic', notes: [] }, at))()
  minds.persist('x', minds.edit('x', { version: 1, op: 'mood', mood }, at))()
  return {
    context: input => minds.context('x', input, at + 1),
    turn: (prompt, hint, receipt) => minds.turn('x', { key: 'test:1', prompt, at: at + 1 }, hint, receipt),
    commit: state => minds.persist('x',state)(),
    profile: () => minds.brainProfile('x',at+2),
  }
}

test('missing and neutral SDK appraisals cannot trigger local mood, points or automatic memory', t => {
  const {turn,profile} = fixture(t)
  for (const appraisal of ['missing','neutral','disabled']) {
    const receipt = {facts:[],assessment:{attuned:true,appraisal,replayed:false}}
    for (const input of ['累','我信任你','我喜欢草莓','记住我的猫叫小雨'])
      assert.equal(turn(input,{quote:input,mood:'curious'},receipt),undefined)
  }
  assert.match(profile().mood,/俏皮/)
  assert.deepEqual(profile().notes,[])
})

test('SDK owns role reaction, without automatic local bonuses or repeated application', t => {
  const {turn,profile,commit} = fixture(t)
  const receipt = {facts:[],assessment:{attuned:true,appraisal:'applied',replayed:false},
    mood:'tender',axes:{trust:0.26,warmth:0.35,tension:0.02,familiarity:0.4}}
  const input = '我信任你'
  const hint = {quote:input,mood:'warm'}
  assert.equal(turn(input,hint,{...receipt,assessment:{...receipt.assessment,replayed:true}}),undefined)
  const next = turn(input,hint,receipt)
  assert.equal(next.emotion.mood,'tender')
  assert.equal(next.emotion.score,56)
  assert.equal(next.emotion.trust,26)
  assert.equal(next.emotion.engineAxes,true)
  commit(next)
  assert.match(profile().mood,/温柔/)
  assert.equal(turn(input,hint,receipt),undefined)
})

test('explicit first-person needs after a complete report override a playful mood', t => {
  const { context, turn } = fixture(t)
  for (const input of [
    '他刚刚说我笨，我好难过，别逗我，陪我一会儿',
    '朋友跟我说：“我好累”。但我好难过，别逗我，陪我一会儿',
    '朋友很难过，我也好难过，别逗我，陪我一会儿',
  ]) {
    const prompt = context(input)
    assert.match(prompt, /收起玩笑/)
    assert.match(prompt, /陪着听/)
    assert.doesNotMatch(prompt, /俏皮/)
    const next = turn(input, { quote: '陪我一会儿', mood: 'anxious', kind: 'event' })
    assert.equal(next.emotion.mood, 'tender')
    assert.equal(next.emotion.score, 56)
    assert.deepEqual(next.notes, [])
  }
})

test('ambiguous speech, quoted requests and examples cannot supply mood or memory', t => {
  const { context, turn } = fixture(t)
  for (const input of [
    '他跟我说，我好难过，别逗我，陪我一会儿', '她刚才对我说：我好难过，别逗我',
    '同事刚在消息里跟我说过，我好难过，陪我一会儿',
    '她说她很累，陪陪我', '他说“我好难过，陪我一会儿”', '假如我好难过，别逗我',
    '翻译这句台词：我好难过，别逗我', '她说“我好难过，别逗我',
  ]) {
    assert.doesNotMatch(context(input), /陪着听|先听听|收起玩笑/, input)
    const quote = input.includes('我好难过') ? '我好难过' : '她很累'
    assert.equal(turn(input, { quote, mood: 'sad', kind: 'event' }), undefined, input)
  }
})

test('a question applies to its own clause, not to a separate statement', t => {
  const { context, turn } = fixture(t)
  const input = '我好累，你能陪我一会儿吗？'
  assert.match(context(input), /陪着听/)
  assert.equal(turn(input).emotion.mood, 'tender')
  assert.equal(turn('你在吗？我好累。').emotion.mood, 'tender')
  for (const question of ['我好累？', '我好累吗？陪我一会儿', '我好累？你能陪我一会儿吗？'])
    assert.equal(turn(question), undefined, question)
})

test('a denied refusal is not a boundary, and the latest explicit action wins', t => {
  const { context } = fixture(t)
  const opinion = context('我不是不想听建议，我想听你的看法')
  assert.match(opinion, /看法/)
  assert.doesNotMatch(opinion, /不主动分析|俏皮/)
  assert.doesNotMatch(context('我没说不要你问'), /不追问/)
  assert.doesNotMatch(context('我并非不想听建议，先听我讲完'), /不主动分析/)
  const listen = context('我想听你的看法，还是别给建议，听我说完就好')
  assert.match(listen, /不主动分析/)
  assert.match(listen, /陪着听/)
  assert.doesNotMatch(listen, /想听你的看法/)
})

test('a quoted object does not swallow the task or introduce a new request', t => {
  const { context, turn } = fixture(t)
  const input = '我很累，别安慰我，直接帮我把“本周六暂时停止营业”改成四个字。'
  assert.match(context(input), /省去安慰.*实际帮助/)
  assert.doesNotMatch(context(input), /俏皮|先听听/)
  assert.equal(turn(input, { quote: '本周六暂时停止营业', kind: 'event' }), undefined)
  const rewrite = context('把“我好难过，别逗我，陪我一会儿”改成四个字。')
  assert.match(rewrite, /实际帮助/)
  assert.doesNotMatch(rewrite, /收起玩笑|陪着听/)
})

test('recovery supersedes a previous listening cue without forcing a new mood', t => {
  const { context, turn } = fixture(t, 'tender')
  const input = '我不难过了，来比一局！'
  assert.match(context(input), /缓过来了/)
  assert.doesNotMatch(context(input), /先倾听|先听听/)
  assert.equal(turn(input), undefined)
})

test('proposals can personalize concern without treating banter or limits as rejection', t => {
  const { turn } = fixture(t)
  for (const quote of ['你怎么又输了哈哈', '以后别叫我小胖', '不要再追问了']) {
    const next = turn(quote, { quote, mood: 'hurt' })
    if (next) assert.equal(next.emotion.mood, 'playful', quote)
  }
  const next = turn('我好难过，陪我一会儿', { quote: '我好难过', mood: 'anxious' })
  assert.equal(next.emotion.mood, 'anxious')
  assert.equal(next.emotion.score, 56)
})

test('a projected Brain mood never duplicates local familiarity thresholds', t=>{
  const {turn,commit,profile}=fixture(t)
  const receipt={facts:[],assessment:{attuned:true,appraisal:'applied',replayed:false},
    mood:'tender',axes:{trust:0.8,warmth:0.9,tension:0.01,familiarity:0.9}}
  commit(turn('我信任你',{quote:'我信任你',mood:'tender'},receipt))
  assert.match(profile().mood,/温柔/)
  assert.doesNotMatch(profile().mood,/用熟悉的口吻|可以坦率|自然流露关心/)
})
