// Older profiles did not have a switch. A saved preference remains active
// until explicitly disabled. Never put this private text in a public prompt.
export function replyInstructions(identity?: {chatStyle?:string; chatStyleEnabled?:boolean}) {
  return identity?.chatStyleEnabled===false ? undefined : identity?.chatStyle?.trim() || undefined
}

export const styleConditions='response_style 是表达习惯。只参考符合当前语境的项。response 是接话偏好，avoid 是要避开的表达。'
export const responseStyleGuide=styleConditions+'example 只示范语气，别把示例中的事、称呼或台词接进当前对话。先看对方这次说了什么，按你的性子直接回，话说完就停。'

// DSH can still reply while memory is paused or the SDK is unavailable.
export function localReplyStyle(instructions?:string) {
  return instructions ? '聊天偏好：'+instructions : ''
}
