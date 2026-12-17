import { basename } from 'node:path'
import { parseBiliSettings, biliSettings, type BiliSettings } from '../../../src/channels/bilibili/catalog.js'
import { httpError } from '../http.js'
import { visitLegacy } from '../legacy-import.js'
import { history, type Binding } from './store.js'

const valid=(value:unknown):value is string=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value)
const invalid=()=>httpError(409,'无法核对旧伙伴的 B 站配置，请重新读取。')

// Only the saved allow-list and opt-in choices travel. An old channel ID,
// UID, job or authorization cannot become a new grant.
export async function legacy(workspace:string,signal:AbortSignal,selected?:unknown) {
  if (selected!==undefined && !valid(selected)) throw httpError(400,'请选择原伙伴。')
  const items:Array<{id:string;name:string;history:ReturnType<typeof history>}&BiliSettings>=[]
  const seen=new Set<string>()
  try {
    await visitLegacy(workspace,selected,signal,({companions,channels},_root,id)=>{
      if (!Array.isArray(companions) || !Array.isArray(channels) || companions.length>(id?1:128)) throw invalid()
      for (const person of companions) {
        if (selected && person.id!==selected) continue
        if (!valid(person.id) || (id && id!==person.id) || seen.has(person.id) || typeof person.name!=='string') throw invalid()
        seen.add(person.id)
        const rows=channels.filter(c=>c?.companionId===person.id && c.platform==='bilibili')
        if (rows.length>1) throw invalid()
        if (!rows.length) continue
        const row=rows[0]
        const settings=parseBiliSettings(row.bilibili??biliSettings())
        items.push({id:person.id,name:person.name.slice(0,100),...settings,history:history(row.bilibiliActivity)})
      }
    },true)
  } catch {
    signal.throwIfAborted()
    throw invalid()
  }
  signal.throwIfAborted()
  return items
}

// Check a potentially overlapping opt-in only when binding the account or
// enabling autonomous interaction. No scan occurs in normal conversations.
export async function checkAutomation(workspace:string,c:Binding,signal:AbortSignal) {
  if (basename(workspace)!=='dsh-companions' || !c.enabled || !c.accountId ||
      !c.privateActions || !c.autonomousActions || !c.enabledActions.includes('hot')) return
  const writes=['like','comment'].filter(op=>c.enabledActions.includes(op))
  if (!writes.length) return
  let conflict=false
  try {
    await visitLegacy(workspace,undefined,signal,({channels})=>{
      if (!Array.isArray(channels)) throw invalid()
      for (const row of channels) {
        if (row?.platform!=='bilibili' || row.accountId!==c.accountId || !row.enabled) continue
        const old=parseBiliSettings(row.bilibili??biliSettings())
        if (old.autonomousActions && old.privateActions && writes.some(op=>old.enabledActions.includes(op))) conflict=true
      }
    },true)
  } catch {
    signal.throwIfAborted()
    throw invalid()
  }
  if (conflict) throw httpError(409,'旧伙伴仍在用此账号自主互动，请先关闭其中一边的 B 站自主活动。')
}
