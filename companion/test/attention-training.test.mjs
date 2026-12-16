import { strict as assert } from 'node:assert'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{contents:"export {Roster} from './roster.ts';export {Channels} from './channels.ts';export {AttentionRuntime} from './attention-runtime.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  platform:'node',format:'esm',bundle:true,packages:'external',write:false,
})
const {Roster,Channels,AttentionRuntime}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const id='new-test-channel',second='new-second-test'
const assets=fileURLToPath(new URL('../attention/',import.meta.url))
const ctx={get:()=>undefined}
function create(roster,role=id) {
  roster.change('save',{creating:true,entry:{id:role,name:'小云',group:'female'},
    identity:{roleText:'爱画漫画。只在家里叫专属小名。',address:'专属小名',initialRelation:'儿时的朋友'}},'')
}
const until=async check=>{
  for(let i=0;i<500;i++) {
    if(await check())return
    await pause(30)
  }
  assert.fail('worker timeout')
}
function fixture(store,model) {
  const channels=new Channels(ctx,store,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,model)
  const manage=(op,fields={})=>channels.manage({id,op,version:0,channel:'qq',...fields},new AbortController().signal)
  const status=async()=>(await manage('list')).attention
  return {channels,manage,status}
}

test('manual model preparation needs no account and accepts no custom source, history or stale connection',async t=>{
  const roster=new Roster(':memory:')
  create(roster)
  const end=Promise.withResolvers()
  let refresh
  const model=new AttentionRuntime('unused',async (root,signal,manifest,flag)=>{
    refresh=flag
    return end.promise
  },assets)
  const {channels,manage,status}=fixture(roster,model)
  t.after(()=>{channels.close();roster.close()})
  for(const fields of [{version:3},{channel:'wechat'},{profile:['injection']},{history:true},{url:'https://example.invalid'}])
    await assert.rejects(manage('download-attention',fields))
  assert.equal((await manage('download-attention')).attention.busy,'download')
  assert.equal(refresh,true)
  await assert.rejects(manage('reset-attention'))
  await assert.rejects(manage('train-attention'))
  end.resolve({})
  await until(async()=>!(await status()).busy)
  assert.ok((await status()).installed)
  assert.equal((await status()).phase,'idle')
  assert.deepEqual(roster.channels.list(),[])
})

test('training profiles persist per role, fail closed on damage and disappear with the card',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'attention-test-'))
  const path=join(dir,'test.sqlite')
  let roster=new Roster(path)
  t.after(async()=>{roster.close();await rm(dir,{recursive:true,force:true})})
  create(roster);create(roster,second)
  const fit={samples:96,total:24,correct:21,weights:Buffer.alloc(8192).toString('base64')}
  const topics=['漫画']
  roster.attention.save(id,topics,fit)
  assert.equal(roster.attention.active(second,topics),undefined)
  const wrong=Buffer.alloc(8192)
  wrong.writeFloatLE(NaN)
  for(const changes of [{weights:wrong.toString('base64')},{correct:0},{weights:'junk'}])
    assert.throws(()=>roster.attention.save(id,topics,{...fit,...changes}))
  roster.close()
  roster=new Roster(path)
  assert.ok(roster.attention.active(id,['漫画']))
  assert.equal(roster.attention.active(id,['足球']),undefined)
  assert.equal(roster.attention.status(id,['足球']).stale,true)
  const data=()=>roster.db.prepare('SELECT data FROM companion_attention WHERE partner=?').get(id)?.data
  assert.doesNotMatch(data(),/漫画|专属小名|朋友/)
  const {version}=roster.channelProfile(id)
  roster.change('remove',{id,version},'')
  assert.equal(data(),undefined)
  assert.equal(roster.attention.active(id,topics),undefined)
})

const {DSH_TEST_BGE_MODEL_DIR:modelDir,DSH_TEST_BGE_PACKAGES:packages}=process.env
test('one-click offline fit uses only public traits, changes live scoring and can be restored without stopping the worker',
  {skip:!modelDir || !packages,timeout:35000},async t=>{
    const roster=new Roster(':memory:')
    create(roster);create(roster,second)
    let fail=false
    const model=new AttentionRuntime('unused',async()=>{
      if(fail)throw Error('synthetic failure')
      return {modelDir,packages}
    },assets)
    const {channels,manage,status}=fixture(roster,model)
    t.after(()=>{channels.close();roster.close()})
    model.enable({},true)
    await until(()=>model.status().phase==='ready')
    const input={name:'小云',text:'有人也爱画漫画吗',profile:['爱画漫画'],excluded:[],dialogue:[]}
    const before=await model.decide(input)
    assert.ok(before)
    const start=await manage('train-attention')
    assert.equal(start.attention.busy,'train')
    assert.deepEqual(await model.decide(input),before)
    await until(async()=>!(await status()).busy)
    const info=await status()
    assert.ok(info.trained?.correct>=12,JSON.stringify(info))
    assert.equal(info.trained.samples,97)
    assert.equal(info.trained.stale,false)
    assert.ok(!JSON.stringify(info).includes('weights'))
    const custom=roster.attention.active(id,input.profile)
    assert.ok(custom)
    const after=await model.decide(input,custom)
    assert.ok(after.score>before.score)
    assert.deepEqual(await model.decide(input,roster.attention.active(second,input.profile)),before)
    assert.deepEqual(await model.decide(input,custom),after)
    fail=true
    await manage('train-attention')
    await until(async()=>!(await status()).busy)
    assert.match((await status()).notice,/未完成/)
    assert.deepEqual(await model.decide(input,roster.attention.active(id,input.profile)),after)
    const {entry,version}=roster.channelProfile(id)
    roster.change('save',{entry,version,identity:{roleText:'喜欢散步'}},'')
    assert.ok((await status()).trained.stale)
    assert.equal(roster.attention.active(id,['喜欢散步']),undefined)
    assert.equal((await manage('reset-attention')).attention.trained,undefined)
    assert.equal(roster.attention.active(id,input.profile),undefined)
    assert.deepEqual(await model.decide(input),before)
    assert.equal(model.status().phase,'ready')
  })
