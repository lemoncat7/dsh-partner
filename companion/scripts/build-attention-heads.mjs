// Maintainer tool. Pass the offline experiment directory containing
// bge-heads/*.json, calibrated.json and bge-frames-simulation.json.
// No training takes place in the plugin.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalize, grams, featureId } from '../attention/worker.mjs'

const source=process.argv[2]
if (!source) throw Error('Usage: node scripts/build-attention-heads.mjs <experiment-directory>')
const read=path=>JSON.parse(readFileSync(path,'utf8'))
const dir=new URL('../attention/heads/',import.meta.url)
function tiny() {
  const positive=new Set(['address','engage','question','share','banter','topic'])
  const examples=new Map(),features=new Map(),seen=new Set()
  for (const path of ['training.json','scene-training.json']) {
    for (const {text,label} of read(new URL('../../ops/attention/'+path,import.meta.url))) {
      const k=normalize(text),y=Number(positive.has(label))
      if (examples.has(k) && examples.get(k)!==y) throw Error('Conflicting training labels')
      examples.set(k,y)
    }
  }
  const rows=Array.from(examples,([text,y])=>({y,x:Array.from(grams(text),gram=>{
    if (!features.has(gram)) features.set(gram,features.size)
    return features.get(gram)
  })}))
  const w=new Float64Array(features.size)
  let bias=0,seed=7901
  for (let epoch=0;epoch<36;epoch++) {
    const step=1.2/(1+epoch/9)
    for (let i=rows.length-1;i>0;i--) {
      seed=(Math.imul(1664525,seed)+1013904223)>>>0
      const j=seed%(i+1)
      const temp=rows[i];rows[i]=rows[j];rows[j]=temp
    }
    for (const {x,y} of rows) {
      let sum=0
      for (const i of x) sum+=w[i]
      const scale=Math.sqrt(x.length||1)
      const error=(y-1/(1+Math.exp(-bias-sum/scale)))*step
      bias+=error*.02
      for (const i of x) w[i]+=error/scale
    }
    for (let i=0;i<w.length;i++) w[i]*=1-.02*step
  }
  const weights={}
  for (const [gram,i] of features) {
    const key=featureId(gram)
    if (seen.has(key)) throw Error('Character feature collision')
    seen.add(key)
    weights[key]=+w[i].toFixed(8)
  }
  return {bias,weights}
}
function pack(weights,count) {
  if (weights.length!==count || !weights.every(Number.isFinite)) throw Error('Invalid weights')
  const bytes=Buffer.alloc(count*4)
  weights.forEach((w,i)=>bytes.writeFloatLE(w,i*4))
  return bytes.toString('base64')
}
const head=name=>read(join(source,'bge-heads',name+'.json'))
function linear(name,count) {
  const {weights,labels,bias,encoder,pooling}=head(name)
  if (encoder!=='Xenova/bge-small-zh-v1.5' || pooling!=='CLS-L2' || labels.length!==count ||
      bias.length!==count || !bias.every(Number.isFinite) || weights.some(row=>row.length!==count))
    throw Error('Invalid BGE head')
  return {labels,bias,weights:pack(weights.flat(),512*count)}
}
const {w,b,modes:{equal:{lo,hi}}}=read(join(source,'calibrated.json'))['bge+tiny']
if (w.length!==12 || !w.every(Number.isFinite) || !Number.isFinite(b) || !(0<lo && lo<hi && hi<1))
  throw Error('Invalid attention calibration')
// Missing preference lists should contribute the average feature value,
// not a strong negative score. Use only the calibration training split.
const frames=read(join(source,'bge-frames-simulation.json')).results
function mean(key) {
  const values=frames.map(row=>row.result[key])
  if (!values.length || !values.every(v=>Number.isFinite(v) && v>=0 && v<=1)) throw Error('Invalid calibration feature')
  return values.reduce((sum,v)=>sum+v,0)/values.length
}
const defaults={interest:mean('interest'),excluded:mean('excluded')}
const result={version:1,dim:512,intent:linear('head',5),scene:linear('scene-head',8),
  dialogue:pack(head('dialogue-head').weights,1036),tiny:tiny(),gate:{weights:w,bias:b,lo,hi,defaults}}
mkdirSync(dir,{recursive:true})
writeFileSync(new URL('bge.json',dir),JSON.stringify(result)+'\n')
