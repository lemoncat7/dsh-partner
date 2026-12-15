import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result=await build({
  entryPoints:[fileURLToPath(new URL('../src/habits.ts',import.meta.url))],
  platform:'node',format:'esm',bundle:true,write:false,
})
const {trackHabit,habitRequest}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const day=86400000
test('habit counters use a rolling window and never merge unrelated requests',()=>{
  const count=(signals,input,d)=>trackHabit(signals,[],input,'test:'+d,day*d)
  const first=count(undefined,'别给我建议',1)
  const second=count(first.signals,'不要给我建议',3)
  const different=count(second.signals,'别分析我',4)
  const afterExpiry=count(different.signals,'别给我建议',31)
  assert.deepEqual(afterExpiry.signals,{advice:[3*day,31*day],analysis:[4*day]})
  assert.deepEqual(afterExpiry.notes,[])
  const pending=count(afterExpiry.signals,'别给我建议',32)
  assert.equal(pending.notes[0].status,'pending')
  assert.equal(pending.notes[0].repetitions,3)
  assert.deepEqual(pending.signals,{analysis:[4*day]})
  assert.equal(first.signals.advice.length,1)
})
test('short feedback needs a clear subject and intent, with or without an SDK reaction',()=>{
  for(const example of ['朋友说别分析我','不要给我建议吗','如果你别给我建议','举例：别给我建议','今天别分析我，帮我写代码','不要记，别分析我','我不是说不要给我建议'])
    assert.equal(trackHabit(undefined,[],example,'s:1',1,'rejected_strategy'),undefined)
  assert.equal(habitRequest('请听我说完').key,'listen')
  assert.equal(habitRequest('请你少追问').key,'questions')
  assert.equal(habitRequest('答简短一点').key,'brevity')
  assert.equal(habitRequest('这次说重点').scope,'once')
  assert.equal(habitRequest('以后，别分析我').scope,'lasting')
  const result=trackHabit(undefined,[],'别给我建议','s:1',1,'correction')
  assert.equal(result.signals,undefined)
})
