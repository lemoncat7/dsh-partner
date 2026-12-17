// Stable names are part of DSH's stored conversations and generated PTC SDK.
export const toolNames = {
  background:'companions_background',
  concerns:'companions_concerns',
  bilibili:'companions_bilibili',
  qq:'companions_qq',
  reflect:'companions_reflect',
  voice:'companions_voice_reply',
} as const
export type CompanionToolName = typeof toolNames[keyof typeof toolNames]

// The same operations bypass the foreground work budget and stay on the
// parent. An explicitly queued channel action can carry a scoped child grant.
export const parentTools:ReadonlySet<string>=new Set([
  toolNames.background,toolNames.concerns,toolNames.reflect,toolNames.voice,
])
