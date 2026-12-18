import assert from 'node:assert/strict'
import test from 'node:test'
import { currentToolCatalog, groupSystem } from '../src/model-system.ts'

const active=(name,contentIndex,noticeIndex)=>({name,state:'active',order:10,contentIndex,...(noticeIndex&&{noticeIndex})})
const retired=(name,noticeIndex)=>({name,state:'retired',noticeIndex})
const system=(id,texts,sections,extra)=>({id,role:'system',content:texts.map(text=>({type:'text',text})),
  source:{kind:'system-prompt',sections,...extra}})
const sdk=(id,text)=>system(id,['更新工具目录',text],[active('tools:sdk',1,[0])])
const user={role:'user',content:[{type:'text',text:'tools:sdk'}]}

// The group projection reuses only host instructions. The main conversation
// must also retain the exact message objects, including host-only metadata.
function checkProjections(input,expected) {
  const original=structuredClone(input)
  const output=currentToolCatalog(input)
  assert.deepEqual(output,expected)
  for(const [i,message] of expected.entries())if(input.includes(message))assert.equal(output[i],message)
  assert.deepEqual(currentToolCatalog(output),expected)
  assert.deepEqual(groupSystem(input),expected.filter(m=>m.role==='system'))
  assert.deepEqual(input,original)
}

test('main conversation retains interleaved turns and references across SDK replacements',()=>{
  const host=system('host',['身份'],[active('identity',0)])
  const request={...user,id:'request',source:{kind:'user',rpcId:'request-1'},
    content:[...user.content,{type:'image',attachment:{attachmentId:'photo'}}]}
  const call={role:'assistant',id:'call',content:[{type:'reasoning',text:'tools:sdk'},
    {type:'tool-call',id:'run',name:'run_code',arguments:{code:'return 1'}}]}
  const result={role:'tool',toolCallId:'run',content:[{type:'text',text:'更新工具目录'}]}
  const developer={role:'developer',content:[{type:'text',text:'tools:sdk'}]}
  const permissions=system('policy',['权限'],[active('permissions',0)])
  const current=sdk('current','当前目录')
  const reply={role:'assistant',content:[{type:'text',text:'好'}]}
  const expected=[host,request,call,result,developer,permissions,current,reply,user]
  checkProjections([host,sdk('first','旧目录'),request,call,result,sdk('second','上一版'),
    developer,permissions,current,reply,user],expected)
  checkProjections(expected,expected)
})

test('many PTC switches leave one current SDK, including its replacement notice',()=>{
  const host=system('host',['身份','只用 run_code'],[active('identity',0),active('tools:ptc-only',1)])
  const history=[host]
  for(let i=0;i<40;i++)history.push(sdk(String(i),String(i%2).repeat(60000)),user)
  const current=sdk('current','本轮工具')
  assert.deepEqual(currentToolCatalog([...history,current]),[host,...Array(40).fill(user),current])
  const output=groupSystem([...history,current,{role:'tool'},user,{role:'assistant'},{role:'developer'}])
  assert.deepEqual(output,[host,current])
  assert.equal(output[1],current)
  assert.deepEqual(groupSystem(output),output)
})

test('mixed updates keep unattributed instructions, permissions, notices and correct source indexes',()=>{
  const old=system('mixed',['全局','旧目录通知','技能通知','旧目录','取消说明','技能','权限','附注'],[
    active('tools:sdk',3,[1]),active('skills',5,[2,7]),retired('former', [4]),active('permissions',6)
  ],{reset:true,metadata:'keep'})
  const current=sdk('now','')
  const expected=system('mixed',['全局','技能通知','取消说明','技能','权限','附注'],[
    active('skills',3,[1,5]),retired('former',[2]),active('permissions',4)
  ],{reset:true,metadata:'keep'})
  checkProjections([old,user,current],[expected,user,current])
  checkProjections([old,user],[old,user])
})

test('retirement and full replacement invalidate an older catalog without discarding host boundaries',()=>{
  const old=sdk('old','上一版')
  const retire=system('retire',['停用'],[retired('tools:sdk',[0])])
  const complete=system('complete',['完全覆盖'],[active('custom',0)],{complete:true})
  const reset=system('reset',['重新开始'],[],{reset:true})
  const fresh=sdk('now','本轮')
  for(const marker of [retire,complete,reset]){
    checkProjections([old,user,marker],[user,marker])
    checkProjections([old,user,marker,fresh],[user,marker,fresh])
  }
  const head=system('head',['目录'],[active('tools:sdk',0)],{reset:true})
  checkProjections([head,fresh],[system('head',[],[],{reset:true}),fresh])
  const exclusive=system('exclusive',['不可拆分'],[active('tools:sdk',0)],{complete:true,reset:true})
  checkProjections([exclusive,reset,fresh],[exclusive,reset,fresh])
})

test('legacy, foreign and malformed metadata are opaque and cannot prove replacement across them',()=>{
  const old=sdk('old','此前'),fresh=sdk('now','当前'),section=active('tools:sdk',0)
  const malformed=[
    system('legacy',['tools:sdk']),
    system('foreign',['tools:sdk'],[section],{kind:'other'}),
    system('bad-reset',['tools:sdk'],[section],{reset:'true'}),
    system('bad-complete',['tools:sdk'],[section],{complete:1}),
    {role:'system',source:{kind:'system-prompt',sections:[section]},content:[{type:'file'}]},
    ...[null,[null],[{...section,state:'unknown'}],[{...section,order:NaN}],
      [active('tools:sdk',2)],[active('tools:sdk',-1)],[active('tools:sdk',0,[0])],
      [active('tools:sdk',0,'bad')],[section,active('policy',0)],[section,active('tools:sdk',1)],
      [section,retired('permission',[0])],[{...retired('tools:sdk',[0]),contentIndex:1}]]
      .map(sections=>system('invalid',['a','b'],sections)),
  ]
  for(const opaque of malformed){
    const input=[sdk('before','更早'),old,user,opaque,sdk('after','稍后'),fresh]
    checkProjections(input,[old,user,opaque,fresh])
  }
})
