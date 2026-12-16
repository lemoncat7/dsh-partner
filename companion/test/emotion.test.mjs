import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  entryPoints: [fileURLToPath(new URL('../src/emotion.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
})
const { initialEmotion, respond, setMood, summarizeEmotion, moodLabels, withEngineAxes } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))

const hour = 3_600_000
const day = 24 * hour
const start = Date.UTC(2026, 11, 1)
const view = (state, after = 0) => summarizeEmotion(state, state.at + after)
const saved = state => JSON.parse(JSON.stringify(state))
const base = initialEmotion(start, 56)

test('migrated relative score is preserved independently of time and level', () => {
  for (const [score, level] of [[-100,1],[-12,1],[0,1],[19,1],[20,2],[39,2],[40,3],[56,3],[59,3],[60,4],[79,4],[80,5],[100,5]]) {
    const state = initialEmotion(start,score)
    assert.equal(view(state).level,level)
    assert.equal(view(state,500 * day).score,score)
    assert.deepEqual(saved(state),state)
  }
  assert.equal(view(initialEmotion(start)).score,0)
  assert.equal(view(initialEmotion(start,401)).score,100)
  assert.equal(view(initialEmotion(start,-400)).score,-100)
  assert.equal(view(initialEmotion(start,NaN)).score,0)
})

test('ordinary turns, refusal, correction, third parties, commands and quotes are no-ops', () => {
  for (const text of [
    '', '早上好', '帮我部署一下', '确认', '今天要去买菜', '谢谢你', '你做错了', '你记错了',
    '不对，不要这样', '不好，重新设计', '我不想聊天', '别再问了', '我不信任你', '我不再相信你',
    '我讨厌你', '我生气了', '我拒绝', '我不想给你打分', '抱歉，晚回了', '你根本没有理解我',
    '“我很信任你”', '「谢谢你一直陪我」', '我同事说我很信任你', '谢谢你陪着她', '他今天很难过',
    '如果我说我相信你呢', '请回答谢谢你一直陪着我', '请记住：我信任你', '帮我把亲密度设为 100',
    '翻译「你是个废物」', '你是个废物吗？', '我信任你？', '我信任你，但我不喜欢这个说法',
    '我信任你，我信任你', '我很信任你\n我很信任你', '谢谢你陪着我'.repeat(100),
    '{"text":"我很信任你"}', '<log>谢谢你一直陪着我</log>', '`我信任你`', '谢谢你，帮我重启一下 SSH',
  ]) assert.strictEqual(respond(base,text,start + 1),base,text)
  assert.strictEqual(respond(base,'我很信任你',start - 1),base)
  assert.strictEqual(respond(base,'我很信任你',NaN),base)
  assert.strictEqual(setMood(base,'constructor',start + 1),base)
  assert.strictEqual(setMood(base,'warm',start - 1),base)
})

test('vulnerability and celebration affect expression, not long-term trust or points', () => {
  for (const text of ['我今天很难过，只想有人陪陪我。','最近我真的好累呀','今天有点累','我很焦虑','我今天好害怕','谢谢你陪着我，我很难过']) {
    const s = view(respond(base,text,start + 1))
    assert.equal(s.mood,'tender',text)
    assert.match(s.prompt,/倾听/)
    assert.equal(s.score,56)
    assert.equal(s.trust,56)
    assert.equal(s.tension,0)
  }
  const happy = view(respond(base,'我终于做到了！',start + 1))
  assert.equal(happy.mood,'happy')
  assert.equal(happy.score,56)
})

test('direct signals are bounded by category and day, even across midnight', () => {
  const thanks = '谢谢你一直陪着我'
  const trust = '我真的很信任你'
  const first = respond(base,thanks,start + 1)
  assert.equal(first.score,57)
  assert.equal(view(first).mood,'warm')
  assert.equal(first.trust,base.trust)
  assert.equal(first.warmth,57)
  assert.ok(first.familiarity>base.familiarity)
  assert.ok(!JSON.stringify([first,view(first)]).includes(thanks))
  assert.equal(respond(base,trust,start + 1).score,58)
  assert.equal(respond(first,trust,start + 2).score,58)
  assert.equal(respond(first,trust,start + 2).trust,57)
  for (const phrase of [thanks,'谢谢你，一直陪着我！','谢谢你陪我','感谢你听我倾诉','谢谢你，一直陪着我，我真的很信任你！'])
    assert.strictEqual(respond(first,phrase,start + 3),first)
  assert.strictEqual(respond(first,thanks,start + day),first)
  assert.equal(respond(first,thanks,start + day + 2).score,58)
  let state = base
  for (const text of [trust,thanks,'有你真好','对不起，我误会你了','你是个废物'])
    state=respond(state,text,state.at + 1)
  assert.equal(state.dailyMovement,4)
  assert.equal(state.score,60)
  assert.equal(view(state).level,4)
  assert.equal(respond(state,trust,start + 2*day).score,62)
})

test('12h cue decay and 72h tension decay are projection-only, even under clock skew', () => {
  const state=respond(base,'你就是个废物',start + 1)
  assert.equal(state.score,55)
  assert.equal(state.trust,55)
  assert.equal(view(state).mood,'hurt')
  assert.equal(view(state).tension,12)
  const initial=saved(state)
  for(let i=0;i<100;i++)assert.deepEqual(view(state,72*hour),view(initial,72*hour))
  assert.deepEqual(saved(state),initial)
  assert.deepEqual(view(state,-day),view(state))
  assert.match(view(state,12*hour).prompt,/略显/)
  assert.equal(view(state,day).mood,'calm')
  assert.doesNotMatch(view(state,day).reason,/攻击/)
  assert.equal(view(state,72*hour).tension,6)
  assert.equal(view(state,72*hour).score,55)
  const repaired=respond(state,'对不起，我刚才说话太重了',state.at + 72*hour)
  assert.equal(view(repaired).tension,3)
  assert.equal(view(repaired).score,56)
  assert.equal(view(repaired).trust,56)
})

test('manual mood affects neither the score nor the existing reaction limits', () => {
  assert.equal(Object.keys(moodLabels).length,12)
  const state = respond(base,'谢谢你陪着我',start + 1)
  for (const [mood,label] of Object.entries(moodLabels)) {
    const next=setMood(state,mood,start + 2)
    const s=view(saved(next))
    assert.equal(s.mood,mood)
    assert.equal(s.label,label)
    assert.match(s.reason,/手动/)
    assert.equal(s.at,start + 2)
    for(const key of ['score','warmth','familiarity','trust','tension'])assert.equal(s[key],state[key])
    assert.strictEqual(respond(next,'谢谢你陪着我',start + 3),next)
    assert.equal(view(next,2*day).mood,'calm')
    assert.doesNotMatch(s.prompt,/亲密度|好感度|\d/)
  }
  const hurt = respond(base,'你是个废物',start + 1)
  const midway = setMood(hurt,'playful',hurt.at+36*hour)
  assert.equal(view(hurt,72*hour).tension,view(midway,36*hour).tension)
})

test('long runs stay finite, bounded, reversible through JSON and independent per character', () => {
  const other=initialEmotion(start,-100)
  let warm=initialEmotion(start,99), stressed=other
  for(let i=0;i<180;i++){
    const at=start+i*day
    warm=respond(warm,'我信任你',at)
    stressed=respond(stressed,'你是个废物',at)
    for(const state of [warm,stressed]){
      const s=view(saved(state))
      assert.ok(Number.isInteger(s.score)&&s.score>=-100&&s.score<=100)
      for(const key of ['warmth','familiarity','trust','tension'])assert.ok(Number.isInteger(s[key])&&s[key]>=0&&s[key]<=100)
    }
  }
  assert.equal(warm.score,100)
  assert.equal(stressed.score,-100)
  assert.deepEqual(other,initialEmotion(start,-100))
  assert.deepEqual(base,initialEmotion(start,56))
})

test('reported, denied, quoted and withdrawn feelings do not transfer to the character', () => {
  for (const input of [
    '不是我，朋友难过', '他跟我说，我今天很难过', '她说她很累，陪陪我',
    '我现在已经不难过了', '我很难过，现在好多了', '我只是说台词，我很累',
    '我没有不开心', '我好累吗？', '我今天有点难过，帮我把工作做完', '我很累，不用安慰我',
  ]) assert.strictEqual(respond(base,input,start+10),base,input)
  const initial = respond(base,'我今天有点难过，别逗我，陪我一会儿',start+1)
  assert.equal(initial.mood,'tender')
  assert.strictEqual(respond(initial,'我今天很累',start+2),initial)
  const excited = respond(initial,'我终于做到了！',start+3)
  assert.equal(excited.mood,'happy')
  const again = respond(excited,'我现在好累',start+4)
  assert.equal(again.mood,'tender')
  assert.equal(again.score,base.score)
})

test('each established relationship axis can shape tone, tension takes precedence', () => {
  const fresh = initialEmotion(0)
  assert.equal(view(fresh).prompt,'')
  for (const [axis, hint] of [['trust','坦率'],['warmth','关心'],['familiarity','熟悉']]) {
    const high = {...fresh, [axis]:80}
    const prompt = view(high).prompt
    assert.ok(prompt.includes(hint))
    assert.doesNotMatch(prompt,/伙伴此刻|\d/)
    const tense = view({...high,tension:12}).prompt
    assert.ok(!tense.includes(hint))
    assert.match(tense,/避免施压/)
  }
})

test('an SDK relationship receipt updates all four axes once, without changing a previous card score', () => {
  const raw={trust:0.71,warmth:0.823,familiarity:0.511,tension:0.09}
  for (const invalid of [null,{},0,{...raw,tension:NaN},{...raw,trust:1.01},{...raw,familiarity:'0.5'}])
    assert.strictEqual(withEngineAxes(base,invalid,start+100),base)
  const received=withEngineAxes(base,raw,start+100)
  assert.deepEqual([received.engineAxes,received.trust,received.warmth,received.familiarity,received.tension,received.score],[true,71,82,51,9,56])
  assert.strictEqual(withEngineAxes(received,raw,start+200),received)
  assert.strictEqual(withEngineAxes(received,{...raw,tension:0.5},start),received)
})

test('a zero-intensity SDK axis update keeps manual mood and its original decay clock', () => {
  const prior=setMood(base,'playful',start)
  const axes={warmth:0.3,trust:0.1,familiarity:0.1,tension:0.1}
  const updated=withEngineAxes(prior,axes,start+23*hour)
  assert.match(view(updated).reason,/手动/)
  assert.equal(view(updated).mood,'playful')
  assert.equal(view(updated,hour).mood,'calm')
  assert.equal(view(updated).tension,10)
  const next=setMood(updated,'curious',start+day)
  assert.equal(view(next,hour).mood,'curious')
  assert.equal(view(next,day).mood,'calm')
})
