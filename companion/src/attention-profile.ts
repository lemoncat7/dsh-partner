import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type Fit = {weights:string;samples:number;correct:number;total:number}
export type Trained = Fit & {at:number;signature:string}
const hashes=new WeakMap<string[],string>()

// groupCharacter reuses the public projection until the persona changes.
export function signature(topics:string[]) {
  let key=hashes.get(topics)
  if(!key) {
    key=createHash('sha256').update(JSON.stringify(['bge-1.0.0-fit-1',topics])).digest('hex')
    hashes.set(topics,key)
  }
  return key
}

function valid(fit:Fit) {
  const size=4*512*Float32Array.BYTES_PER_ELEMENT
  if(!fit || typeof fit.weights!=='string' || fit.weights.length!==4*Math.ceil(size/3) ||
     ![fit.samples,fit.correct,fit.total].every(Number.isSafeInteger) ||
     fit.samples<1 || fit.total<1 || fit.correct>fit.total || fit.correct*2<fit.total)return false
  const bytes=Buffer.from(fit.weights,'base64')
  if(bytes.length!==size)return false
  for(let i=0;i<bytes.length;i+=4)if(!Number.isFinite(bytes.readFloatLE(i)))return false
  return true
}

// Load at most once per role. Ordinary group messages never write model data.
export class AttentionProfiles {
  private readonly cache=new Map<string,Trained|undefined>()
  private initialized:boolean
  constructor(private readonly db:DatabaseSync) {
    this.initialized=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_attention'").get()
  }
  private get(id:string) {
    if(!this.initialized)return
    if(!this.cache.has(id)) {
      const row=this.db.prepare('SELECT data FROM companion_attention WHERE partner=?').get(id)
      let fit:Trained|undefined
      if(row)try {
        const item=JSON.parse(String(row.data))
        if(valid(item) && Number.isSafeInteger(item.at) && typeof item.signature==='string')fit=item
      } catch {}
      this.cache.set(id,fit)
    }
    return this.cache.get(id)
  }
  active(id:string,topics:string[]) {
    const fit=this.get(id)
    return fit && fit.signature===signature(topics)?fit:undefined
  }
  status(id:string,topics:string[]) {
    const fit=this.get(id)
    if(!fit)return
    const {at,samples,correct,total}=fit
    return {at,samples,correct,total,stale:fit.signature!==signature(topics)}
  }
  save(id:string,topics:string[],fit:Fit) {
    if(!valid(fit))throw Error('Invalid classifier')
    if(!this.initialized) {
      this.db.exec('CREATE TABLE IF NOT EXISTS companion_attention(partner TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,data TEXT NOT NULL)')
      this.initialized=true
    }
    const {weights,samples,correct,total}=fit
    const item={weights,samples,correct,total,at:Date.now(),signature:signature(topics)}
    this.db.prepare('INSERT INTO companion_attention VALUES(?,?) ON CONFLICT(partner) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(item))
    this.cache.set(id,item)
  }
  reset(id:string) {
    if(this.initialized)this.db.prepare('DELETE FROM companion_attention WHERE partner=?').run(id)
    this.cache.delete(id)
  }
  forget(id:string){this.cache.delete(id)}
}
