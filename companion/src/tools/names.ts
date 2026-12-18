// Only this name is registered with DSH. The keys below are private operations.
export const companionEntry='companions'
export const toolNames = {
  background:'background',
  concerns:'concerns',
  bilibili:'bilibili',
  qq:'qq',
  reflect:'reflect',
  resend:'resend',
  voice:'voice',
} as const
export type CompanionToolName = keyof typeof toolNames
type Fields=Record<string,unknown>
type Request={action:'list'} | {action:'describe';tool:CompanionToolName} |
  {action:'call';tool:CompanionToolName;arguments:Fields}
const object=(v:unknown):v is Fields=>!!v && typeof v==='object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null)

// Use the same envelope at admission, execution, delegation and history review.
// Parsing an operation never confers its grant.
export function companionRequest(raw:unknown):Request|undefined {
  if (!object(raw) || !Object.hasOwn(raw,'action')) return
  const {action,tool}=raw
  const count=Object.keys(raw).length
  if (action==='list' && count===1) return {action}
  if (!Object.hasOwn(raw,'tool') || typeof tool!=='string' || !Object.hasOwn(toolNames,tool)) return
  if (action==='describe' && count===2) return {action,tool:tool as CompanionToolName}
  if (action==='call' && count===3 && Object.hasOwn(raw,'arguments') && object(raw.arguments))
    return {action,tool:tool as CompanionToolName,arguments:raw.arguments}
}

// The only transferable operations are actual service calls. Discovery,
// reflection, voice, concerns and handoff always stay in the parent.
export function channelOperation(name:string,args:unknown) {
  if (name!==companionEntry) return
  const request=companionRequest(args)
  if (request?.action==='call' && (request.tool===toolNames.qq || request.tool===toolNames.bilibili) &&
      request.arguments.action==='call') return request.tool
}

// The old spelling is read only when inspecting persisted assistant messages.
// In particular, a call to any other operation is not a memory annotation.
export function isReflection(call:{name:string;arguments?:unknown}) {
  if (call.name==='companions_reflect') return true
  if (call.name!==companionEntry) return false
  try {
    const raw=typeof call.arguments==='string'?JSON.parse(call.arguments):call.arguments
    const request=companionRequest(raw)
    return request?.action==='call' && request.tool===toolNames.reflect
  } catch { return false }
}
