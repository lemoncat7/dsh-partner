import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source=(await Promise.all(['home','mind','directory'].map(name=>
  readFile(new URL('../src/interface/'+name+'.js',import.meta.url),'utf8')))).join('\n')
const qq={channel:'qq',binding:'qq-1'},wechat={channel:'wechat',binding:'wx-1'}

function panel(mode='session',targets=[]) {
  const nodes=[],calls=[],elements={}
  const make=(tag,className,textContent)=>{
    const element={tag,className,textContent,children:[],dataset:{},parentElement:{prepend(){}},
      addEventListener(){},add(){},toggleAttribute(){},getAttribute(){},setAttribute(){},prepend(){},focus(){},
      reportValidity:()=>true,append(...items){this.children.push(...items)},
      querySelector(name){return this.children.find(c=>c.tag===name)||this.children[0]?.querySelector(name)}}
    nodes.push(element)
    return element
  }
  const options=[{...qq,ready:true,recent:true,label:'QQ 私聊'},
    {...wechat,ready:false,reason:'请先开启微信私聊'}]
  const activity={version:3,modes:['letter'],linked:true,toSession:false,qq:{groups:[]},
    notifications:{mode,targets,options},watches:[],items:[]}
  const view={mode:'activity',tab:'notifications',model:{activity}}
  const ui=runInNewContext(source+`
    writeMind=(_,fields)=>capture(fields)
    inSheet=()=>true
    inspectDialog=(_,title,items)=>{drafts.delete(inspector);for(const item of items)item.isConnected=true}
    ;({settingsGroups,renderActivity,watchForm,activityNote,watchState})
  `,{
    make,document:{querySelectorAll:()=>[],createElementNS:make},profile:{querySelectorAll:()=>[]},
    get:id=>elements[id]??=make('div'),inspector:make('dialog'),window:{addEventListener(){}},
    Option:class{},matchMedia:()=>({matches:false}),capture:fields=>calls.push(structuredClone(fields)),
  })
  const find=key=>nodes.findLast(n=>n.id===key||n.dataset.op===key||n.className===key)
  const toggle=key=>{
    const input=find(key)
    assert.ok(!input.disabled&&!input.hidden,key)
    input.checked=!input.checked
    input.onchange()
  }
  return {...ui,view,activity,options,calls,find,toggle,render:()=>ui.renderActivity(view)}
}

test('notification search, multi-select and main session are one explicit, versioned save',()=>{
  const {render,settingsGroups,find,toggle,calls}=panel()
  const entry=settingsGroups.flatMap(group=>group[2]).find(row=>row[0]==='notifications')
  for(const term of ['主动通知','主会话通知','指定私聊','最近联系'])assert.ok(entry.join(' ').includes(term))
  render()
  assert.ok(find('notify-save').disabled)
  find('notify-selected').onclick()
  assert.ok(find('notify-save').disabled)
  toggle('notify-qq')
  toggle('notify-wechat')
  toggle('notify-to-session')
  assert.deepEqual(calls,[])
  find('notify-save').onclick()
  assert.deepEqual(calls,[{op:'activity',activityAction:'notifications',activityVersion:3,
    mode:'selected',targets:[qq,wechat],toSession:true}])
})

test('recent snapshots only the bound private channels and local delivery clears them',()=>{
  const {render,options,find,calls}=panel('selected',[qq])
  options.push({channel:'matrix',binding:'hidden',ready:true})
  render()
  find('notify-recent').onclick()
  find('notify-save').onclick()
  assert.deepEqual(calls[0].targets,[qq,wechat])
  assert.equal(calls[0].mode,'recent')
  find('notify-session').onclick()
  assert.equal(find('notify-qq').disabled,true)
  find('notify-save').onclick()
  assert.deepEqual(calls[1].targets,[])
  assert.equal(calls[1].mode,'session')
})

test('refresh preserves unsaved choices and blocks saving after an account is replaced',()=>{
  const {render,options,find,toggle,calls}=panel()
  render()
  find('notify-selected').onclick()
  toggle('notify-qq')
  options[0].ready=false
  render()
  assert.ok(find('notify-qq').checked)
  assert.ok(!find('notify-save').disabled)
  options[0].binding='qq-2'
  render()
  assert.ok(!find('notify-qq').checked)
  assert.ok(find('notify-save').disabled)
  assert.match(find('channel-warning').textContent,/重新载入/)
  find('notify-save').onclick()
  assert.deepEqual(calls,[])
})

test('new external watches choose automatic checks and notifications, old fixed settings survive edits',()=>{
  const {watchForm,view,activity,find,calls,watchState}=panel()
  watchForm(view)
  assert.equal(find('watch-interval').hidden,true)
  assert.equal(find('watch-auto-hint').hidden,true)
  find('npm').onclick()
  assert.equal(find('watch-interval').value,'24')
  assert.equal(find('watch-auto-hint').hidden,true)
  assert.equal(find('watch-subject').maxLength,180)
  assert.match(find('watch-hint').textContent,/UTC/)
  find('issues').onclick()
  assert.equal(find('watch-interval').value,'auto')
  assert.equal(find('watch-auto-hint').hidden,false)
  find('watch-subject').value='owner/dsh-*'
  find('watch-save').onclick()
  assert.deepEqual(calls[0],{op:'activity',activityAction:'add',activityVersion:3,kind:'issues',
    subject:'owner/dsh-*',watchId:undefined,auto:true,interval:6,pinned:false,notify:true})
  const old={id:'old',kind:'github',subject:'owner/repo',interval:24,notify:false}
  activity.watches=[old]
  watchForm(view,old)
  assert.equal(find('watch-interval').value,'24')
  assert.equal(find('watch-auto-hint').hidden,true)
  find('watch-save').onclick()
  assert.equal(calls[1].auto,false)
  assert.equal(calls[1].notify,false)
  assert.equal(calls[1].interval,24)
  assert.equal(watchState({...old,failed:true}),'上次检查失败')
})

test('activity history shows separate delivery receipts without exposing account bindings',()=>{
  const {activityNote}=panel()
  const row=activityNote({kind:'letter',at:1,delivery:'sent',notices:[{...qq,status:'sent'},{...wechat,status:'unknown'}]})
  assert.equal(row.children.at(-1).textContent,'已同步到主会话 · QQ 私聊 已发送 · 微信私聊 发送结果未知')
})
