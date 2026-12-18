import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  entryPoints:[fileURLToPath(new URL('../src/channel-runtime/wechat-resend.ts',import.meta.url))],
  platform:'node',format:'esm',packages:'external',bundle:true,write:false,
})
const {resendTool,resendWechat}=
  await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const prior='a'.repeat(64),current='b'.repeat(64)
const direct={requestId:'companions-wechat-'+current,partner:'new-one',group:false}
const invalidRoutes=[undefined,{...direct,group:true},{...direct,requestId:'companions-wechat-short'},
  {...direct,requestId:'companions-qq-'+current}]
const files=[{path:'generated/photo.png',hash:'c'.repeat(64)},{path:'generated/note.pdf',hash:'d'.repeat(64)}]

test('the model selects an operation with the current quote and cannot choose a path or an unmentioned batch',async()=>{
  const prompt='那张图片微信这里没加载出来，麻烦把原来的给我一下'
  const choices=[]
  const tool=resendTool(()=>({prompt,select:item=>choices.push(item)}))
  const exec={agent:{},signal:new AbortController().signal}
  for(const args of [{quote:'图片'},{quote:prompt,item:'文件'},{quote:prompt,path:'unknown'}])
    await assert.rejects(tool.execute(args,exec))
  assert.deepEqual(choices,[])
  await tool.execute({quote:prompt,item:'图片'},exec)
  await tool.execute({quote:prompt},exec)
  assert.deepEqual(choices,[{kind:'files',type:'图片'},{kind:'previous'}])
})

function fixture(prompt,{receipts=[prior,current],records=files,valid=()=>true}={}) {
  const route={...direct}
  const work={agent:{session:{id:'same-chat'}},route,partner:route.partner,prompt,firstId:'now',
    signal:new AbortController().signal,valid}
  const reads=[],models=[]
  const store={channels:{
    get:(id,channel)=>id===route.partner && channel==='wechat'?{channel}:undefined,
    claimedBatch(_c,batch){reads.push(batch);return new Set(receipts)},
    lastFiles(_c,session,origin){reads.push({session,origin});return records},
  }}
  const voice={target:'wechat',prompt,selection:{provider:'mock',model:'test'},allowed:()=>true,persona:()=>'',image:false,
    llm:{async *stream(req){
      models.push(req)
      yield {type:'block-end',index:0,block:{type:'text',text:'好呀。'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }}}
  const owner=(id,digest,text)=>({id,role:'user',source:{kind:'user',rpcId:'companions-wechat-'+digest},
    content:[{type:'text',text}]})
  const messages=[owner('old',prior,'之前的请求'),
    {role:'assistant',source:{kind:'model'},content:[{type:'text',text:'之前的答复'}]},
    owner(work.firstId,current,prompt)]
  return {work,route,reads,models,run:(selection={kind:'previous'})=>resendWechat(store,work,voice,selection,messages)}
}

test('explicit file type selects corresponding paths and hashes from the current session only',async()=>{
  const {run,reads,route,models}=fixture('图片再发一次')
  assert.equal(await run({kind:'files',type:'图片'}),'好呀。')
  assert.deepEqual(reads,[[current],{session:'same-chat',origin:undefined}])
  assert.deepEqual(route.resend,{files:[files[0].path],hashes:[files[0].hash]})
  assert.equal(models.length,1)
  assert.deepEqual(models[0].tools,[])
  assert.doesNotMatch(JSON.stringify(models[0].messages),/generated|photo\.png|note\.pdf/)
})

test('implicit resends require both receipts and only use the previous answer when no file matches',async()=>{
  const full=fixture('再发一次',{records:[]})
  await full.run()
  assert.deepEqual(full.reads,[[current,prior],{session:'same-chat',origin:prior}])
  assert.equal(full.route.resend,undefined)
  assert.match(JSON.stringify(full.models[0].messages),/之前的答复/)
  for (const receipts of [[current],[prior],[]]) {
    const partial=fixture('再发一次',{receipts})
    await partial.run()
    assert.deepEqual(partial.reads,[[current,prior]])
    assert.equal(partial.route.resend,undefined)
    assert.doesNotMatch(JSON.stringify(partial.models[0].messages),/之前的答复|已核实附件/)
  }
})

test('a different partner, invalid route or revoked binding cannot publish a resend batch',async()=>{
  for(const route of [...invalidRoutes,{...direct,partner:'new-other'}]){
    const attempt=fixture('再发一次')
    attempt.work.route=route
    await assert.rejects(attempt.run(),/绑定已变更/)
    assert.deepEqual(attempt.reads,[])
    assert.deepEqual(attempt.models,[])
  }
  let active=true
  const revoked=fixture('再发一次',{valid:()=>active})
  const result=revoked.run()
  active=false
  await assert.rejects(result,/绑定已变更/)
  assert.equal(revoked.route.resend,undefined)
})
