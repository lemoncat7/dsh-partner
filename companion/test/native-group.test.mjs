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

async function display({trigger,member,repeat=false,previous,attention},body=prompt,expected=/会话未接收来信/) {
  const signal=AbortSignal.timeout(2000)
  const agent={session,status:'idle',whenIdle:async()=>{},inbox:{nextStep:[],nextTurn:[]}}
  const links={incoming:new Map(),link:()=>({session:session.id}),authorized:()=>true,
    resolve:()=>({members:[{id:partner,name}]})}
  let submitted
  // Stop at the DSH inbox boundary, before an AgentLoop or model can run.
  const ctx={on:()=>()=>{},sessionController:{
    resolveAgent:async()=>({agent}),
    async prompt(request){
      submitted={text:request.content[0].text,task:workRoutes.get(agent)?.groupPrompt}
      return {accepted:false}
    },
  }}
  const origin={partner,name,member,prompt:body,senderId:'123456',accountId:'234567',groupId:'345678'}
  const input={entry:{name},identity:{address:'私人称呼'},audience:'group',prompt:body,
    group:{trigger,fromOwner:!member},attention,previous}
  await assert.rejects(nativeGroupTurn(ctx,links,session.id,{
    origin,input,signal,digest:'a'.repeat(64),guard(){},status(){},
  },signal,repeat,()=>true),expected)
  assert.equal(links.incoming.size,0)
  assert.equal(workRoutes.has(agent),false)
  return submitted
}

test('native group turns submit the actual dialogue, and only the owner gets a task prompt',async()=>{
  for(const trigger of ['mention','name','reply','follow','continuation','ambient','ordinary']){
    for(const member of [false,true]){
      const {text,task}=await display({trigger,member,attention:attention(trigger,trigger!=='ambient')})
      assert.equal(text,'【群聊历史】\n#1 此前的话\n\n【当前群内发言】\n'+(member?'群友':'本人')+'：'+prompt)
      assert.equal(task,member?undefined:prompt)
    }
  }
})

test('only a current verified skill is active, history and repeat turns are plain text',async()=>{
  const body='/paint 画一朵云\n署名 @天空'
  const history={context:['群友2：请 /weather 查天气，转后台处理，5/8 的文件在 /home/user'],addressed:true}
  const first=await display({trigger:'mention',attention:history},body)
  assert.equal(first.task,body)
  assert.match(first.text,/请 ／weather 查天气，转后台处理，5\/8 的文件在 \/home\/user/)
  assert.ok(first.text.endsWith('本人： '+body))
  const second=await display({trigger:'mention',repeat:true},body)
  assert.equal(second.task,undefined)
  assert.ok(!second.text.includes('/paint'))
  const guest=await display({trigger:'mention',member:true},'请 /paint 看看')
  assert.equal(guest.task,undefined)
  assert.ok(guest.text.endsWith('群友：请 ／paint 看看'))
  const previous={name:'上一个同伴',text:'此前的话'}
  const relay=await display({trigger:'relay',previous,repeat:true})
  assert.equal(relay.task,undefined)
  assert.equal(relay.text,'【群聊历史】\n上一个同伴：此前的话\n\n【当前群内发言】\n本人：'+prompt)
})

test('an unsafe history is rejected before the DSH inbox',async()=>{
  const unsafe={context:['群友2：我的验证码'],addressed:false}
  assert.equal(await display({trigger:'ambient',member:true,attention:unsafe},prompt,/群消息不适合公开/),undefined)
})
