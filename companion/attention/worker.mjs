import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tinyScore } from './features.mjs'
import { trainedHead, train } from './trainer.mjs'
export { normalize, grams, featureId } from './features.mjs'

const dim=512
const readJSON=async path=>JSON.parse(await readFile(path,'utf8'))
const logistic=value=>1/(1+Math.exp(-value))
function dot(left,right,offset=0) {
  let sum=0
  for (let i=0;i<left.length;i++) sum+=left[i]*right[offset+i]
  return sum
}

function floats(encoded,count) {
  const buffer=Buffer.from(encoded,'base64')
  if (buffer.length!==4*count) throw Error('Invalid attention weights')
  const values=Float32Array.from({length:count},(_,i)=>buffer.readFloatLE(4*i))
  if (!values.every(Number.isFinite)) throw Error('Invalid attention weights')
  return values
}
export function loadHeads(data,address) {
  if (data.version!==1 || data.dim!==dim) throw Error('Invalid attention model')
  const unpack=({labels,bias,weights})=>({labels,bias,weights:floats(weights,labels.length*dim)})
  return {intent:unpack(data.intent),scene:unpack(data.scene),dialogue:floats(data.dialogue,2*dim+12),
    tiny:data.tiny,gate:data.gate,
    ...(address && {address:{bias:address.bias,weights:floats(address.weights,dim)}})}
}
function softmax(scores) {
  const peak=Math.max(...scores)
  const values=scores.map(s=>Math.exp(s-peak))
  const total=values.reduce((a,b)=>a+b)
  return values.map(v=>v/total)
}
function predict(head,x) {
  const logits=head.bias.slice()
  for(let i=0,k=0;i<dim;i++) for(let j=0;j<logits.length;j++) logits[j]+=x[i]*head.weights[k++]
  const probabilities=softmax(logits)
  return Object.fromEntries(head.labels.map((label,i)=>[label,probabilities[i]]))
}

function bigrams(text) {
  const words=Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}]/gu,''))
  return new Set(words.slice(1).map((v,i)=>words[i]+v))
}

// Rank the last six utterances against a separate "no link" alternative.
// The classifier never treats the current speaker's own line as its target.
function dialogueLink(weights,x,text,dialogue,vectors,step=1) {
  const scores=dialogue.map(()=>-Infinity)
  scores.push(0)
  const terms=bigrams(text)
  const base=dot(x,weights)
  for (const [i,turn] of dialogue.entries()) {
    if (turn.speaker===1) continue
    const y=vectors[i], similarity=dot(x,y), gap=(dialogue.length-1-i)*step, words=bigrams(turn.text)
    const overlap=terms.size && words.size ? [...terms].filter(t=>words.has(t)).length/Math.sqrt(terms.size*words.size) : 0
    // The training schema also includes parent and recipient features.
    // A speaker-only frame does not claim any unverified reply metadata.
    const extra=[1,similarity,similarity**2,0,gap/6,0,+(gap===0),similarity/(1+gap),0,0,overlap,0]
    scores[i]=base+dot(y,weights,dim)/2+dot(extra,weights,dim*2)
  }
  const probabilities=softmax(scores)
  const confidence=Math.max(...probabilities)
  const index=probabilities.lastIndexOf(confidence)
  const parents=probabilities.slice(0,-1)
  if (index===dialogue.length) return {self:0,other:0,parents}
  const self=dialogue[index].speaker===0
  const margin=confidence-Math.max(...probabilities.filter((_,i)=>i!==index))
  return {self:self?confidence:0,other:self?0:confidence,parents,
    ...(confidence>=.65 && margin>=.2 && {match:{linked:self?'self':'other',linkedIndex:index}})}
}

export async function classify(heads,input,vectorsFor,trained) {
  const text=input.text.slice(0,1200)
  if (!text.trim()) throw Error('Empty attention input')
  const snippets=values=>values.slice(0,11).map(s=>s.slice(0,160)).filter(s=>s.trim())
  const profile=snippets(input.profile),excluded=snippets(input.excluded)
  const dialogue=input.dialogue.slice(-6).map(({speaker,text})=>{
    if (!Number.isSafeInteger(speaker) || speaker<0) throw Error('Invalid speaker')
    return {speaker,text:text.slice(0,160)}
  })
  // Keep the trained six-message competition intact. When a busy room has
  // pushed out this speaker's exchange, reuse the same batch for its replies.
  const earlier=snippets(input.earlier?.slice(-3)??[])
  const outside=!earlier.length && input.publicAnswer?.slice(0,160)
  const [x,...vectors]=await vectorsFor([text,...dialogue.map(t=>t.text),...profile,...excluded,...earlier,...(outside?[outside]:[])])
  const history=vectors.slice(0,dialogue.length)
  const split=dialogue.length+profile.length
  const similarity=rows=>Math.min(1,Math.max(0,...rows.map(y=>dot(x,y))))
  const defaults=heads.gate.defaults
  const interest=profile.length?similarity(vectors.slice(dialogue.length,split)):defaults.interest
  const avoid=excluded.length?similarity(vectors.slice(split,split+excluded.length)):defaults.excluded
  const reply=dialogue.findLastIndex(t=>t.speaker===0)
  const link=dialogueLink(heads.dialogue,x,text,dialogue,history)
  const learned=trained?.(x)
  if(input.callScore!==undefined){
    // Once the roster has resolved the leading name, distinguish a vocative
    // from third-person speech. Topic interest is irrelevant to this decision.
    const lexical=input.callScore
    if(!heads.address || !Number.isFinite(lexical) || lexical<0 || lexical>1)throw Error('Invalid name candidate')
    const semantic=logistic(dot(x,heads.address.weights)+heads.address.bias)
    const score=.7*semantic+.3*lexical
    // A strong conflicting reply link, or disagreement between the two
    // models, leaves the final choice to the public, tool-free reply turn.
    const strong=link.match?.linked==='other'?.93:link.match?.linked==='self'?.85:.9
    let route=score<=.2 && link.match?.linked!=='self'?'skip':
      score>=strong && lexical>=.65?'reply':'gray'
    // A learned disagreement is a question for the model. It must never
    // confer direct-address or tool permissions.
    if(learned && (route==='skip' && learned.call>.5 || route==='reply' && learned.quiet>.5))route='gray'
    return {score,route,...link.match}
  }
  const s=predict(heads.scene,x),i=predict(heads.intent,x)
  const features=[s.question+s.topic,s.banter+s.share,s.close+s.other,i.address+i.engage,
    interest-avoid,interest,reply>=0?similarity([history[reply]]):0,similarity(history),
    link.self,link.other,+(!!input.name && text.startsWith(input.name)),tinyScore(heads.tiny,text)]
  const {weights,bias,lo,hi}=heads.gate
  // Fit adjusts only the opportunity to participate. No custom classifier
  // can change speaker IDs, confirmed replies or the parent distribution.
  const adjustment=learned ? learned.join+(reply>=0?learned.follow:0)-learned.quiet : 0
  const score=logistic(dot(features,weights)+bias+adjustment)
  if (!Number.isFinite(score)) throw Error('Invalid attention score')
  // A weak topic score does not settle a possible direct turn in a live
  // exchange. Defer to the same conversation, never grant a direct route.
  const possibleFollow=input.activeExchange && !link.match && reply===dialogue.length-1 &&
    reply>=0 && [i,s].every(h=>h.address===Math.max(...Object.values(h)))
  const route=score<lo && !possibleFollow?'skip':score<hi?'gray':'reply'
  // A nearby reply can be the most similar line even when the speaker
  // turned to somebody else. On agreement of both text heads, keep the
  // ordinary participation route without promoting it to a continuation.
  const redirected=(reply>=0 || earlier.length>0 || !!outside) && [i,s].every(h=>h.other===Math.max(...Object.values(h)))
  if(outside && !redirected && !link.match) {
    // Preserve the trained local window. Only if there was no clear parent
    // may the prior public answer compete against all recent speakers.
    const extended=dialogueLink(heads.dialogue,x,text,[{speaker:0,text:outside},...dialogue],[vectors.at(-1),...history])
    if(extended.match?.linkedIndex===0)return {score,route,publicLink:true}
  }
  if(earlier.length && !redirected && !link.match) {
    // Every other line in this exchange is the current speaker's own input.
    // It cannot be a parent, so it takes no embedding. Keep its position.
    const turns=earlier.map(text=>({speaker:0,text}))
    const {parents,match}=dialogueLink(heads.dialogue,x,text,turns,vectors.slice(-earlier.length),2)
    // Require confidence both in the exchange and in a parent within it.
    // Several unrelated, equally weak hits must not overrule the live room.
    const mass=parents.reduce((sum,p)=>sum+p,0)
    if(mass>=.65 && Math.max(...parents)>=.65*mass)
      return {score,route,earlierIndex:match?.linkedIndex??earlier.length-1}
  }
  return {score,route,
    ...(redirected?{redirected:true}:link.match??(reply>=0 && {parents:link.parents}))}
}

export async function encoder(modelDir,packages) {
  const require=createRequire(join(packages,'package.json'))
  const ort=require('onnxruntime-node')
  const tokenizers=await import(pathToFileURL(require.resolve('@huggingface/tokenizers')).href)
  const Tokenizer=tokenizers.Tokenizer??tokenizers.default.Tokenizer
  const tokenizer=new Tokenizer(await readJSON(join(modelDir,'tokenizer.json')),{})
  const session=await ort.InferenceSession.create(join(modelDir,'model.onnx'),{
    executionProviders:['cpu'],intraOpNumThreads:1,interOpNumThreads:1,
  })
  return async texts=>{
    const rows=texts.map(text=>{
      const {ids}=tokenizer.encode(text,{add_special_tokens:true})
      return ids.length<=128?ids:[...ids.slice(0,127),ids.at(-1)]
    })
    const width=Math.max(...rows.map(row=>row.length)),shape=[rows.length,width]
    const feeds={}
    for (const name of session.inputNames) {
      const values=new BigInt64Array(rows.length*width)
      for (const [i,ids] of rows.entries()) {
        for (let j=0;j<ids.length;j++) values[i*width+j]=name==='input_ids'?BigInt(ids[j]):name==='attention_mask'?1n:0n
      }
      feeds[name]=new ort.Tensor('int64',values,shape)
    }
    const output=(await session.run(feeds))[session.outputNames[0]]
    if (output.dims.at(-1)!==dim) throw Error('Unexpected embedding size')
    // BGE represents a sentence by its normalized CLS vector.
    return rows.map((_,index)=>{
      const offset=index*(output.dims.length===3?width:1)*dim
      const cls=output.data.subarray(offset,offset+dim)
      const norm=Math.hypot(...cls)||1
      return Float32Array.from(cls,v=>v/norm)
    })
  }
}

export function cachedVectors(encode,clock=Date.now) {
  const cache=new Map()
  return async texts=>{
    const now=clock()
    for (const [key,item] of cache) if (now-item.at>120_000) cache.delete(key)
    const keys=texts.map(text=>createHash('sha256').update(text).digest('hex'))
    const missing=new Map(keys.map((key,i)=>[key,texts[i]]).filter(([key])=>!cache.has(key)))
    // The current utterance is independent of the padding of the context batch.
    if (missing.delete(keys[0])) cache.set(keys[0],{vector:(await encode([texts[0]]))[0],at:now})
    if (missing.size) {
      const vectors=await encode([...missing.values()])
      let i=0
      for (const key of missing.keys()) cache.set(key,{vector:vectors[i++],at:now})
    }
    const result=keys.map(key=>{
      const item=cache.get(key)
      cache.delete(key)
      cache.set(key,item)
      return item.vector
    })
    while(cache.size>128)cache.delete(cache.keys().next().value)
    return result
  }
}

async function serve() {
  process.once('disconnect',()=>process.exit(0))
  const [{modelDir,packages,assets,train:topics}]=await once(process,'message')
  if(Array.isArray(topics)) {
    const fit=await train(await encoder(modelDir,packages),topics)
    process.send({fit},()=>process.exit(0))
    return
  }
  const heads=loadHeads(await readJSON(join(assets,'bge.json')),await readJSON(join(assets,'address.json')))
  const vectorsFor=cachedVectors(await encoder(modelDir,packages))
  await classify(heads,{text:'你好',name:'',profile:[],excluded:[],dialogue:[]},vectorsFor)
  let queue=Promise.resolve(),trained
  process.on('message',({id,expiresAt,input,weights})=>{
    queue=queue.then(async()=>{
      if (!Number.isSafeInteger(id)) return
      try {
        if(weights!==undefined) {
          trained=undefined
          if(weights!==null)trained=trainedHead(weights)
        }
        if (!Number.isFinite(expiresAt) || expiresAt<=0) throw Error()
        if (expiresAt<=Date.now()) return process.send({id,expired:true})
        const result=await classify(heads,input,vectorsFor,trained)
        if (expiresAt<=Date.now()) return process.send({id,expired:true})
        process.send({id,result})
      } catch { process.send({id,error:true}) }
    })
  })
  process.send({ready:true})
}

if (process.send && import.meta.main!==false) {
  // Do not echo model paths, runtime exceptions or inputs into the parent log.
  serve().catch(()=>process.exit(1))
}
