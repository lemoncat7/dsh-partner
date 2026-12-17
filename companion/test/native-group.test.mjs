import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export {nativeGroupTurn} from './native-group.ts';export {workRoutes} from './work-route.ts'"},
  platform:'node',format:'esm',packages:'external',bundle:true,write:false,
})
const {nativeGroupTurn,workRoutes}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const prompt='今天去哪？\n我想去看海。'
const name='莫殇',partner='test',session={id:'sid'}
const attention=(trigger,addressed=true)=>({trigger,addressed,reason:'内部判断',context:['此前的话']})

async function display({trigger,member,repeat=false,prepared,previous,attention},body=prompt) {
  const signal=AbortSignal.timeout(2000)
  const agent={session,status:'idle',whenIdle:async()=>{},inbox:{nextStep:[],nextTurn:[]}}
  const links={incoming:new Map(),link:()=>({session:session.id}),authorized:()=>true,
    resolve:()=>({members:[{id:partner,name}]})}
  let submitted
  // Stop at the DSH inbox boundary, before an AgentLoop or model can run.
  const ctx={on:()=>()=>{},sessionController:{
    resolveAgent:async()=>({agent}),
    async prompt(request){
      submitted={text:request.content[0].text,tools:!!workRoutes.get(agent)}
      return {accepted:false}
    },
  }}
  const origin={partner,name,member,prompt:body,senderId:'123456',accountId:'234567',groupId:'345678'}
  const input={entry:{name},identity:{address:'私人称呼'},audience:'group',prompt:body,
    group:trigger?{trigger}:undefined,attention,previous}
  await assert.rejects(nativeGroupTurn(ctx,links,session.id,{
    origin,input,signal,prepared,digest:'a'.repeat(64),guard(){},status(){},
  },signal,repeat,()=>true),/会话未接收来信/)
  assert.equal(links.incoming.size,0)
  assert.equal(workRoutes.has(agent),false)
  return submitted
}

test('native QQ headings distinguish real mentions, names, quotes and public conversation without changing tool scope',async()=>{
  for (const [request,heading,tools] of [
    [{},'我 → @莫殇',true],
    [{trigger:'mention',member:true},'群友 → @莫殇',false],
    [{trigger:'name'},'我点名了莫殇',true],
    [{attention:attention('name'),member:true},'群友点名了莫殇',false],
    [{trigger:'reply',attention:attention('mention')},'我引用了莫殇的消息',true],
    [{trigger:'follow'},'我和莫殇继续聊',true],
    [{trigger:'continuation',attention:attention('continuation')},'我和莫殇继续聊',true],
    [{trigger:'continuation',attention:attention('continuation'),member:true},'群友和莫殇继续聊',false],
    [{trigger:'ambient',member:true,prepared:'好啊'},'群友发言 · 莫殇主动接话',false],
    [{trigger:'ambient',attention:attention('ambient',false)},'我发言 · 莫殇主动接话',true],
    [{trigger:'ordinary'},'我发言 · 莫殇回应',true],
  ]) assert.deepEqual(await display(request),{text:heading+'\n'+prompt,tools})
  const skill='/paint 画一朵云\n署名 @天空'
  assert.deepEqual(await display({trigger:'reply'},skill),{text:'我引用了莫殇的消息\n'+skill,tools:true})
})

test('a relay and a second real mention never replay the original text or grant tools',async()=>{
  const previous={name:'上一个同伴',text:'此前的话'}
  assert.deepEqual(await display({trigger:'relay',previous,repeat:true}),{text:'莫殇接力回应',tools:false})
  assert.deepEqual(await display({previous,repeat:true}),{text:'莫殇接力回应',tools:false})
  assert.deepEqual(await display({trigger:'mention',repeat:true}),{text:'继续回应 · @莫殇',tools:false})
})
