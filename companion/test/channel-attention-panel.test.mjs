import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source=await readFile(new URL('../src/interface/channels.js',import.meta.url),'utf8')
const ready={phase:'ready',installed:true,message:'本地识别已就绪'}
const trained={at:123,samples:80,total:20,correct:18,stale:false}

function fixture(attention=ready) {
  const nodes={},calls=[],responses=[],view={partner:{id:'test'}}
  const state={attention}
  let poll
  const make=(_tag,key,textContent)=>nodes[key]={dataset:{},textContent,append(){},setAttribute(){},toggleAttribute(){},focus(){},isConnected:true}
  const respond=async op=>{
    calls.push(op)
    const reply=responses.shift()
    if(reply instanceof Error)throw reply
    return {attention:reply}
  }
  const {qqAttentionPanel,qqDestination}=runInNewContext(source+'\n;({qqAttentionPanel,qqDestination})',{
    make,stack:name=>make('div',name),inSheet:()=>true,inspector:{},hasDraft:()=>true,
    mindButton:(text,op,onclick)=>nodes[op]={dataset:{op},textContent:text,onclick,focus(){}},
    document:{addEventListener(){},removeEventListener(){}},
    turnTime:at=>'time'+at,portraits:{host:(_mode,request)=>respond(request.op)},
    setTimeout:(fn,delay)=>{assert.equal(delay,3000);poll=fn},clearTimeout:()=>{poll=undefined},
  })
  const refresh={onclick:()=>assert.fail('draft replaced')}
  const groups=make('div','groups')
  const show=qqAttentionPanel({view,groups,state,refresh,readQQ:respond})
  show()
  return {qqDestination,nodes,calls,responses,refresh,groups,view,show,poll:()=>poll}
}

test('model setup is accessible from search and only re-download or resetting needs confirmation',async()=>{
  const {qqDestination,nodes,calls,responses,poll}=fixture({...ready,trained})
  for(const query of ['BGE','训练','下载模型','恢复内置'])assert.equal(qqDestination(query),'groups')
  assert.equal(nodes['download-attention'].textContent,'重新下载')
  assert.match(nodes['qq-model-info'].textContent,/time123.*80.*18\/20/)
  nodes['download-attention'].onclick()
  assert.match(nodes['qq-model-notice'].textContent,/流量/)
  nodes['cancel-attention'].onclick()
  assert.deepEqual(calls,[])
  nodes['reset-attention'].onclick()
  assert.deepEqual(calls,[])
  responses.push(ready)
  await nodes['confirm-attention'].onclick()
  assert.deepEqual(calls,['reset-attention'])
  assert.ok(nodes['reset-attention'].hidden)
  assert.equal(poll(),undefined)
})

test('training and refresh keep the form, poll only while visible and show stale results honestly',async()=>{
  const {nodes,calls,responses,poll,groups,refresh,show,view}=fixture({phase:'idle',installed:false})
  assert.equal(nodes['download-attention'].textContent,'下载模型')
  assert.match(nodes['qq-model-notice'].textContent,/下载/)
  responses.push(new Error('安装失败'),{...ready,busy:'train'}, {...ready,busy:'train'},
    {...ready,notice:'已启用',trained:{...trained,stale:true}})
  await nodes['download-attention'].onclick()
  assert.equal(nodes['qq-model-notice'].textContent,'安装失败')
  await nodes['train-attention'].onclick()
  assert.equal(nodes['train-attention'].disabled,true)
  assert.equal(typeof poll(),'function')
  groups.hidden=true
  show()
  assert.equal(poll(),undefined)
  groups.hidden=false
  show()
  await poll()()
  await refresh.onclick()
  assert.equal(poll(),undefined)
  assert.deepEqual(calls,['download-attention','train-attention','list','list'])
  assert.match(nodes['qq-model-notice'].textContent,/已恢复内置/)
  assert.doesNotMatch(nodes['qq-model-notice'].textContent,/已启用/)
  responses.push({...ready,busy:'train'})
  await nodes['train-attention'].onclick()
  view.cancel()
  assert.equal(poll(),undefined)
})
