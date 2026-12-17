import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {isBuiltin} from 'node:module'
import {link,mkdir,mkdtemp,rm,symlink,truncate,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {build} from 'esbuild'

const result=await build({
  stdin:{contents:"export {runQQAction} from './qq-actions.ts'; export {QQ_ACTION_MAP} from '../../src/channels/qq/action-catalog.ts'",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))},
  bundle:true,platform:'node',format:'esm',packages:'external',write:false,metafile:true,
})
for (const output of Object.values(result.metafile.outputs))
  for (const {path} of output.imports) assert.ok(isBuiltin(path),'Unexpected dependency '+path)
const {runQQAction,QQ_ACTION_MAP}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'))
const bot=111111,peer=222222,group=333333,other=444444,partner='new-example'
const incoming={message_type:'private',sender:{user_id:peer},target_id:bot,message_id:-42}
const outgoing={...incoming,sender:{user_id:bot},target_id:peer}
const room={message_type:'group',group_id:group,sender:{user_id:other},message_id:-42}
function fixture(settings={},responses={}) {
  const config={channel:'qq',enabled:true,partner,allowDirect:true,senderId:String(peer),accountId:String(bot),
    groupReplies:true,groups:[String(group)],...settings}
  const events=[],abort=new AbortController()
  let active=true
  const guard=()=>{if(!active) throw Error('revoked')}
  const call=async(name,params,signal,check)=>{
    assert.equal(signal,abort.signal)
    check()
    events.push({name,params})
    const value=responses[name]
    if (value instanceof Error) throw value
    return typeof value==='function'?value(params):value
  }
  const start=()=>{events.push({name:'start'})}
  const run=(name,params={},extra={})=>runQQAction({
    config,action:QQ_ACTION_MAP.get(name)??{id:name},params,workspace:'',guard,call,signal:abort.signal,start,...extra,
  })
  return {run,events,abort,responses,config,revoke:()=>active=false,names:()=>events.map(e=>e.name)}
}
test('SnowLuma schema rejects malformed fields, invalid IDs and unregistered calls before dispatch',async()=>{
  const f=fixture()
  for (const [op,p] of [
    ['get_credentials',{}],['get_msg',{message_id:0}],['send_qzone_msg',{content:'',images:[]}],
    ['send_like',{user_id:String(peer)}],['get_group_info',{group_id:group,extra:'private'}],
    ['send_group_ai_record',{group_id:group,text:'hi'}],['fetch_custom_face_detail',{count:201}],
    ['send_qzone_msg',{content:'hi',ugc_right:2}],['send_qzone_msg',{content:'hi',ugc_right:16}],
    ['send_qzone_msg',{content:'hi',ugc_right:128,target_uins:['x']}],
    ['send_qzone_msg',{content:'hi',ugc_right:16,target_uins:[123]}],
    ['comment_qzone',{content:'hi',tid:'one',target_uin:123}],['get_msg',null],
    ['get_group_msg_history',{group_id:group,count:200}],['get_friend_msg_history',{user_id:peer,reverse_order:0}],
  ]) await assert.rejects(f.run(op,p))
  await assert.rejects(f.run('send_like',{user_id:other},{action:{id:'send_like',effect:'read',schema:{}}}))
  assert.deepEqual(f.events,[])
})
test('space keeps the robot-visible feed and applies the owner’s default visibility without changing caller data',async()=>{
  const feed={items:[{uin:other,text:'新动态',token:'secret'}],next_cursor:'opaque'}
  const f=fixture({qzoneVisibility:64,allowDirect:false},{get_qzone_feeds:feed,send_qzone_msg:{tid:'post'}})
  assert.deepEqual(await f.run('get_qzone_feeds'),{items:[{uin:other,text:'新动态'}],next_cursor:'opaque'})
  await f.run('get_qzone_msg_list',{target_uin:other})
  const params={content:'分享'}
  assert.deepEqual(await f.run('send_qzone_msg',params),{tid:'post'})
  assert.equal(params.ugc_right,undefined)
  assert.equal(f.events.at(-1).params.ugc_right,64)
  await f.run('send_qzone_msg',{...params,ugc_right:16,target_uins:[peer,other]})
  assert.equal(f.events.at(-1).params.ugc_right,16)
  delete f.config.qzoneVisibility
  await f.run('send_qzone_msg',params)
  assert.equal(f.events.at(-1).params.ugc_right,4)
  assert.deepEqual(f.names(),['get_qzone_feeds','get_qzone_msg_list','start','send_qzone_msg','start','send_qzone_msg','start','send_qzone_msg'])
})
test('directories and explicit operations respect owner and group choices',async()=>{
  const f=fixture({},{
    get_group_list:[{group_id:group,group_name:'允许'},{group_id:other}],
    get_friend_list:[{user_id:peer,nickname:'本人'},{user_id:other}],
  })
  assert.deepEqual(await f.run('get_group_list'),[{group_id:group,group_name:'允许'}])
  assert.deepEqual(await f.run('get_friend_list'),[{user_id:peer,nickname:'本人'}])
  for(const [op,p] of [['send_like',{user_id:other}],['send_poke',{user_id:other}],
    ['get_group_info',{group_id:other}],['set_group_card',{group_id:other,user_id:peer}]])
    await assert.rejects(f.run(op,p))
  await f.run('get_group_member_info',{group_id:group,user_id:other})
  await f.run('get_profile_like',{user_id:0})
  await f.run('send_poke',{group_id:group,user_id:other})
  f.config.allowDirect=false
  f.config.groupReplies=false
  const n=f.events.length
  assert.deepEqual(await f.run('get_group_list'),[])
  assert.deepEqual(await f.run('get_friend_list'),[])
  await assert.rejects(f.run('send_poke',{group_id:group,user_id:other}))
  await assert.rejects(f.run('send_like',{user_id:peer}))
  assert.equal(f.events.length,n)
})
test('get_msg checks the exact ID, both private directions and group membership before any mutation',async()=>{
  const f=fixture()
  const p={message_id:-42}
  for(const msg of [{...incoming,message_id:-43},{...incoming,self_id:other},{...incoming,target_id:other},
    {...incoming,sender:{user_id:other}},{...incoming,user_id:other},{...incoming,sub_type:'group'},
    {...outgoing,target_id:undefined},{...outgoing,target_id:other},{...room,group_id:other},null]){
    f.responses.get_msg=msg
    await assert.rejects(f.run('delete_msg',p))
  }
  assert.ok(f.names().every(n=>n==='get_msg'))
  for(const msg of [incoming,outgoing,room]) {
    f.responses.get_msg=msg
    const n=f.events.length
    assert.deepEqual(await f.run('get_msg',p),msg)
    assert.equal(f.events.length,n+1)
    await f.run('set_msg_emoji_like',{...p,emoji_id:'14'})
    assert.deepEqual(f.names().slice(-3),['get_msg','start','set_msg_emoji_like'])
  }
  f.config.groups.push(String(other))
  await assert.rejects(f.run('set_group_todo',{...p,group_id:other}))
  f.responses.get_msg=incoming
  await assert.rejects(f.run('set_essence_msg',p))
  f.config.allowDirect=false
  await assert.rejects(f.run('get_msg',p))
})
test('history anchors and each row stay in the requested room or owner DM',async()=>{
  const rows=[room,{...room,group_id:other},incoming,outgoing,{...outgoing,target_id:other}]
  const f=fixture({groups:[String(group),String(other)]},{
    get_group_msg_history:{messages:rows,unfiltered:rows},get_friend_msg_history:rows,get_msg:incoming,
  })
  await assert.rejects(f.run('get_group_msg_history',{group_id:group,message_id:-42}))
  assert.deepEqual(await f.run('get_friend_msg_history',{user_id:peer,message_id:-42}),[incoming,outgoing])
  assert.deepEqual(await f.run('get_group_msg_history',{group_id:group}),{messages:[room]})
  assert.deepEqual(f.names(),['get_msg','get_msg','get_friend_msg_history','get_group_msg_history'])
})
test('sensitive result fields, inline secrets, signed URLs and raw payloads are excluded',async()=>{
  const f=fixture({}, {get_login_info:{nickname:'阿星',misc:[{secret:'BAD',cookie:'BAD',raw_message:'BAD',passWord:'BAD',
    html:'BAD',access_token:'BAD',client_key:'BAD',auth:'Bearer BAD',link:'https://example.org/?rkey=BAD',data:'base64://BAD'}]}})
  const value=await f.run('get_login_info')
  assert.equal(value.nickname,'阿星')
  assert.doesNotMatch(JSON.stringify(value),/BAD/)
  f.responses.get_login_info=Array.from({length:200},()=>('x'.repeat(9000)))
  assert.equal((await f.run('get_login_info')).truncated,true)
})
test('preflight cancellation, write receipt conflicts and unknown results never retry',async()=>{
  const f=fixture()
  f.responses.get_msg=()=>{f.revoke();return room}
  await assert.rejects(f.run('delete_msg',{message_id:-42}),/revoked/)
  assert.deepEqual(f.names(),['get_msg'])
  const g=fixture({}, {send_like:Error('no acknowledgement')})
  await assert.rejects(g.run('send_like',{user_id:peer},{start(){throw Error('duplicate')}}),/duplicate/)
  assert.deepEqual(g.names(),[])
  await assert.rejects(g.run('send_like',{user_id:peer}))
  assert.deepEqual(g.names(),['start','send_like'])
  g.abort.abort()
  await assert.rejects(g.run('send_like',{user_id:peer}))
  assert.equal(g.names().length,2)
})

async function files(t) {
  const workspace=await mkdtemp(join(tmpdir(),'qq-actions-'))
  t.after(()=>rm(workspace,{recursive:true,force:true}))
  const root=join(workspace,partner)
  await mkdir(root)
  await writeFile(join(root,'声音.mp3'),'ID3voice')
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAHJ5V84AAAAASUVORK5CYII=','base64')
  await writeFile(join(root,'表情.png'),image)
  return {workspace,root,image}
}
test('media is confined to the real partner directory before any request, including links and disguised paths',async t=>{
  const {workspace,root}=await files(t)
  const otherRoot=join(workspace,'new-another')
  await mkdir(otherRoot)
  await writeFile(join(otherRoot,'other.txt'),'other')
  await symlink(otherRoot,join(root,'soft'))
  await link(join(otherRoot,'other.txt'),join(root,'hard'))
  await writeFile(join(root,'.hidden'),'hidden')
  await writeFile(join(root,'large'),'x')
  await truncate(join(root,'large'),16*1024*1024+1)
  const f=fixture()
  const send=file=>f.run('upload_private_file',{user_id:peer,file},{workspace})
  for(const file of ['../new-another/other.txt','./new-another/other.txt',join(otherRoot,'other.txt'),
    'hard','soft/other.txt','.hidden','large','base64://other','https://invalid.example','file:///other'])
    await assert.rejects(send(file))
  const symlinkPartner='new-symlink'
  await symlink(otherRoot,join(workspace,symlinkPartner))
  f.config.partner=symlinkPartner
  await assert.rejects(send('other.txt'))
  assert.equal(f.events.length,0)
  f.config.partner=partner
  for(const file of ['声音.mp3','./'+partner+'/声音.mp3',join(root,'声音.mp3')]) {
    await send(file)
    assert.deepEqual(f.events.at(-1).params,{file:'base64://'+Buffer.from('ID3voice').toString('base64'),name:'声音.mp3',user_id:peer})
  }
})
test('voice files are single native record segments, AI uses the saved voice, both require a receipt',async t=>{
  const {workspace}=await files(t)
  const f=fixture({voiceCharacter:'voice-1'},{send_private_msg:{message_id:'-2'},send_group_msg:{message_id:3},
    send_group_ai_record:{message_id:4}})
  const send=(p={})=>f.run('send_voice',{file:'声音.mp3',...p},{workspace})
  await assert.rejects(send({group_id:group,user_id:peer}))
  await assert.rejects(send())
  for(const p of [{group_id:group},{user_id:peer}]){
    await send(p)
    assert.deepEqual(f.events.at(-1).params,{...p,message:[{type:'record',data:{file:'base64://'+Buffer.from('ID3voice').toString('base64')}}]})
  }
  const ai=()=>f.run('send_group_ai_record',{group_id:group,text:'你好'})
  await ai()
  assert.equal(f.events.at(-1).params.character,'voice-1')
  f.responses.send_group_ai_record={message_id:0}
  f.responses.send_private_msg={}
  await assert.rejects(ai(),/未确认/)
  await assert.rejects(send({user_id:peer}),/未确认/)
  assert.equal(f.names().filter(n=>n==='start').length,5)
})
test('excluded collection entries are omitted before paging and cannot leak via duplicate upload checks',async t=>{
  const {workspace,image}=await files(t)
  const md5=createHash('md5').update(image).digest('hex')
  const hidden=createHash('sha256').update('excluded').digest('hex').slice(0,32)
  const faces=[{emoji_id:'excluded',desc:'开心',md5},{emoji_id:'kept',desc:'开心'}]
  const f=fixture({excludedStickerIds:[hidden]},{fetch_custom_face_detail:faces})
  const page=await f.run('fetch_custom_face_detail',{},{limit:1})
  assert.equal(page.total,1)
  assert.equal(page.nextOffset,null)
  assert.equal(page.items[0].emoji_id,'kept')
  const duplicate=await f.run('add_custom_face',{file:'表情.png'},{workspace})
  assert.deepEqual(duplicate,{alreadyCollected:true})
  assert.deepEqual(f.names(),['fetch_custom_face_detail','fetch_custom_face_detail'])
})

test('stickers page using native IDs, reject invalid media, and never re-upload an existing collection item',async t=>{
  const {workspace,image}=await files(t)
  const md5=createHash('md5').update(image).digest('hex')
  const faces=Array.from({length:28},(_,n)=>({emoji_id:'real-'+n,desc:'开心 标签'+n,url:'https://invalid.example/private'}))
  const f=fixture({},{fetch_custom_face_detail:faces})
  await assert.rejects(f.run('fetch_custom_face_detail',{},{limit:25}))
  const page=await f.run('fetch_custom_face_detail',{},{offset:12})
  assert.equal(page.total,28)
  assert.equal(page.nextOffset,24)
  assert.equal(page.items[0].emoji_id,'real-12')
  assert.match(page.items[0].stickerId,/^qq-custom-/)
  assert.doesNotMatch(JSON.stringify(page),/private/)
  const add=(file='表情.png')=>f.run('add_custom_face',{file},{workspace})
  await assert.rejects(add('声音.mp3'))
  faces[0].md5=md5
  const duplicate=await add()
  assert.equal(duplicate.alreadyCollected,true)
  assert.equal(duplicate.emoji_id,'real-0')
  assert.equal(f.names().includes('start'),false)
  f.responses.fetch_custom_face_detail=null
  await assert.rejects(add())
  assert.equal(f.names().includes('start'),false)
  f.responses.fetch_custom_face_detail=[]
  await add()
  assert.deepEqual(f.names().slice(-3),['fetch_custom_face_detail','start','add_custom_face'])
  assert.equal(f.events.at(-1).params.file,'base64://'+image.toString('base64'))
})

test('every reviewed operation dispatches with its own schema and a single write claim where needed',async t=>{
  const {workspace}=await files(t)
  for(const op of QQ_ACTION_MAP.values()){
    const f=fixture({},{
      get_msg:room,get_group_list:[],get_friend_list:[],get_group_msg_history:{messages:[]},
      get_friend_msg_history:[],fetch_custom_face_detail:[],send_group_msg:{message_id:1},send_group_ai_record:{message_id:2},
      add_custom_face:{emoji_id:'added',url:'https://invalid.example/private',raw:'private'},
    })
    const p={}
    for (const field of op.schema.required??[]) {
      const schema=op.schema.properties[field]
      p[field]=field==='user_id'?peer:field==='group_id'?group:field==='message_id'?-42:
        op.media?.includes(field)?'表情.png':schema.enum?.[0]??
          (schema.type==='integer'?schema.minimum??1:schema.type==='boolean'?true:'test')
    }
    if (op.id==='send_voice') p.group_id=group
    if (op.id==='_send_group_notice') p.image=''
    const value=await f.run(op.id,p,{workspace})
    const target=op.id==='send_voice'?'send_group_msg':op.id
    assert.equal(f.names().at(-1),target,op.id)
    assert.equal(f.names().filter(n=>n==='start').length,op.effect==='read'?0:1,op.id)
    if (op.effect!=='read') assert.equal(f.names().at(-2),'start',op.id)
    if (op.id==='_send_group_notice') assert.equal(f.events.at(-1).params.image,undefined)
    if (op.id==='add_custom_face') {
      assert.equal(value.emoji_id,'added')
      assert.match(value.stickerId,/^qq-custom-/)
      assert.doesNotMatch(JSON.stringify(value),/private/)
    }
  }
})
