import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'

const bundle=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../src/',import.meta.url)),contents:
    "export * from './channel-runtime/incoming-media.ts';export {observeReply} from './native-direct.ts';export {channelPrompt} from './channel-reply.ts'"},
  platform:'node',format:'esm',packages:'external',bundle:true,write:false,
})
const {receiveMedia,stageMedia,missingMedia,observeReply,channelPrompt}=await import(
  'data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const noop=()=>{}, signal=()=>AbortSignal.timeout(3000)
const png={kind:'image',name:'画.png',mediaType:'image/png',data:Buffer.from('image')}
const doc={kind:'file',name:'../dir/题目.zip',data:Buffer.from('file')}
const incoming=(...files)=>({media:{receive:async()=>files}})
function host({image=true,invalid=false}={}) {
  const written=[]
  const agent={session:{id:'current'},model:{current:()=>({provider:'local',model:'selected'})}}
  const write=type=>async({sessionId,data,name})=>{
    assert.equal(sessionId,'current')
    const chunks=[]
    for await(const chunk of data)chunks.push(chunk)
    if(invalid && type==='image')throw Error('storage detail')
    const bytes=Buffer.concat(chunks)
    written.push({name,type,bytes})
    return {receiptId:'r'+written.length,[type]:{attachmentId:'a'+written.length,name,bytes:bytes.length}}
  }
  const services={
    fileUploads:{uploadStream:write('file'),uploadImageStream:write('image')},
    llm:{resolveModelInfo:async()=>({inputModalities:image?['image','text']:['text']})},
    attachments:{imageLimits:{maxImagesPerMessage:1,maxImageBytes:8,maxMessageImageBytes:8,mediaTypes:['image/png']}},
  }
  return {agent,written,ctx:{get:k=>services[k]}}
}

test('only scoped receipts enter the prompt, excess images use file storage, references enter only the current group message',async()=>{
  const {ctx,agent,written}=host()
  const batch=await receiveMedia(incoming(png,doc,png),signal(),noop)
  const {parts,attachments,projection}=await stageMedia(ctx,batch,signal(),noop,agent)
  assert.deepEqual(parts,[1,2,3].map(i=>({type:'file',receiptId:'r'+i})))
  assert.deepEqual(written.map(w=>[w.name,w.type]),[['画.png','image'],['题目.zip','file'],['画.png','file']])
  assert.deepEqual(written[1].bytes,doc.data)
  assert.deepEqual(batch.inbound,[])
  for(const withTools of [true,false]){
    const projected=channelPrompt({entry:{name:'青禾'},identity:{},notes:[],history:[],audience:'group',
      group:{trigger:'mention',fromOwner:withTools},prompt:'看看这里',...projection},'p','m',withTools)
    const message=projected.messages.at(-1)
    assert.deepEqual(message.content.slice(-3),attachments)
    assert.doesNotMatch(JSON.stringify(projected),/receiptId|base64|\.\.\/dir|Buffer/)
  }
})

test('text models and failed image decoding retain exact file bytes without high frequency permission reads',async()=>{
  for(const params of [{image:false},{invalid:true}]){
    const {ctx,agent,written}=host(params)
    let guards=0
    const large={...doc,data:Buffer.alloc(3*1024*1024,1)}
    const batch=await receiveMedia(incoming(png,large),signal(),noop)
    const staged=await stageMedia(ctx,batch,signal(),()=>guards++,agent)
    assert.deepEqual(staged.attachments.map(f=>f.type),['file','file'])
    assert.deepEqual(written.map(w=>w.bytes),[png.data,large.data])
    assert.ok(guards<10)
  }
})

test('unavailable downloads do not hide a caption or disclose failure details, cancellation still stops the turn',async()=>{
  const {agent,ctx}=host()
  const failure={media:{async receive(){throw Error('sensitive url')}}}
  const batch=await receiveMedia(failure,signal(),noop)
  const {parts,projection}=await stageMedia(ctx,batch,signal(),noop,agent)
  assert.deepEqual(parts,[])
  assert.deepEqual(projection,{mediaFailed:true})
  const answer=channelPrompt({entry:{name:'青禾'},identity:{},audience:'direct',notes:[],history:[],
    prompt:'帮我确认一下',...projection},'p','m')
  assert.ok(answer.system.includes(missingMedia))
  assert.equal(answer.messages[0].content[0].text,'帮我确认一下')
  assert.doesNotMatch(JSON.stringify(answer),/sensitive/)
  const live=new AbortController()
  await assert.rejects(receiveMedia({media:{async receive(){live.abort();throw Error()}}},live.signal,noop),/abort/i)
  await assert.rejects(receiveMedia(incoming(doc),signal(),()=>{throw Error('revoked')}),/revoked/)
  assert.deepEqual(await receiveMedia(incoming(...Array(9).fill(doc)),signal(),noop),{inbound:[]})
})

test('a modified or reordered attachment cannot authorize delivery even when text and RPC identity match',async()=>{
  const image={type:'image',attachment:{attachmentId:'a',name:'a.png',bytes:8}}
  const file={type:'file',attachment:{attachmentId:'b',name:'b.txt',bytes:42}}
  for(const tail of [[image,file],[file,image],[file],[image,file,image],
    [image,{...file,attachment:{...file.attachment,attachmentId:'other'}}],
    [image,{...file,attachment:{...file.attachment,name:'other'}}]]){
    const events=new EventEmitter()
    const ctx={on(event,fn){events.on(event,fn);return ()=>events.off(event,fn)}}
    const agent={session:{},inbox:{nextTurn:[]}}
    const send=(type,data)=>events.emit('session/event',agent.session,{type,data,surfaceOp:'append'})
    const message={source:{kind:'user',rpcId:'mine'},id:'m',content:[{type:'text',text:'看图'},...tail]}
    const watch=observeReply(ctx,agent,'看图',m=>m.source.rpcId==='mine',noop,[image,file])
    send('turn/start',{turn:1})
    events.emit('agent/inbox/claimed',{agent,turn:1,message})
    send('user/message',message)
    send('assistant/message',{turn:1,message:{source:{kind:'model'},content:[{type:'text',text:'已看'}]}})
    send('turn/end',{turn:1,reason:{kind:'completed'}})
    const result=await watch.complete
    assert.equal(!!result,tail.length===2 && tail[0]===image && tail[1]===file)
    watch.dispose()
  }
})
