import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source=await readFile(new URL('../src/interface/home.js',import.meta.url),'utf8')
function panel(channels=[]) {
  let body
  const make=(_tag,_className,text)=>({text,children:[],append(...items){this.children.push(...items)},setAttribute(){}})
  const ui=runInNewContext(source+'\n;({matchedChannel,settingsQuery,settingsGroups,turnLabel,openPrivateHistory})',{
    document:{querySelectorAll:()=>[],createElementNS:make},
    profile:{querySelectorAll:()=>[]},profilePartner:{id:'sample'},
    get:()=>({parentElement:{prepend(){}},addEventListener(){}}),
    make,stack:(name,...items)=>{const node=make('div',name);node.append(...items);return node},
    directorySheet:(_mode,_title,contents)=>{body=contents;return {}},
    directoryTask:(_mode,_title,request,render)=>{
      assert.equal(request.op,'list')
      render({channels})
    },
  })
  return {...ui,history:()=>{ui.openPrivateHistory();return JSON.stringify(body)}}
}

test('channel search and old source labels follow the visible catalog',()=>{
  const ui=panel()
  const entry=ui.settingsGroups.flatMap(group=>group[2]).find(row=>row[0]==='channels')
  assert.doesNotMatch(entry.join(' '),/matrix|mattermost|私聊频道|房间/i)
  for(const [query,id] of [['Matrix'],['Mattermost'],['房间'],['私聊频道'],['QQ','qq'],['语音','qq'],['微信','wechat'],['扫码','wechat'],
    ['BGE','qq'],['下载模型','qq'],['一键训练','qq'],['恢复内置','qq']]) {
    ui.settingsQuery.value=query
    assert.equal(ui.matchedChannel(),id)
  }
  assert.equal(ui.turnLabel({source:'main',channel:'qq'}),'QQ 私聊')
  assert.equal(ui.turnLabel({source:'direct',channel:'matrix'}),'专属账号私聊')
  assert.equal(ui.turnLabel({source:'direct',channel:'mattermost'}),'专属账号私聊')
})

test('hidden connections are not offered by private continuity even when they are the only configured accounts',()=>{
  const hidden=['matrix','mattermost'].map(channel=>Object.freeze({channel,turns:[{prompt:'隐藏的摘录'}]}))
  const empty=panel(Object.freeze(hidden)).history()
  assert.match(empty,/QQ/)
  assert.match(empty,/微信/)
  assert.doesNotMatch(empty,/隐藏的摘录|清除摘录|matrix|mattermost/i)
  const mixed=panel([...hidden,{channel:'qq',turns:[]},{channel:'wechat',turns:[]}]).history()
  assert.match(mixed,/QQ/)
  assert.match(mixed,/微信/)
  assert.doesNotMatch(mixed,/隐藏的摘录|尚未开启|matrix|mattermost/i)
})
