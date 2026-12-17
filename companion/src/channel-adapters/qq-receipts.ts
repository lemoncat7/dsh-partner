import type { Incoming } from '../channel-types.js'

// Segments share one logical answer. Keep protocol IDs off Incoming and
// out of model inputs. Only the runtime can confirm the entire delivery.
const sent=new WeakMap<Incoming,string[]>()

export function recordQQPart(event:Incoming,id:string,first:boolean) {
  if(!event.groupId)return
  if(first)sent.set(event,[id])
  else sent.get(event)?.push(id)
}

export function takeQQParts(event:Incoming) {
  const ids=sent.get(event)
  sent.delete(event)
  return ids
}
