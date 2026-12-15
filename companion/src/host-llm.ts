import { createRequire } from 'node:module'

export type HostLlm = Pick<typeof import('@deepseek-ai/dsh-llm'),'BlockAssembler'|'isAgentLoopRequest'|'createUserMessage'>
let sdk: HostLlm | undefined

// The loop marker lives in a host-owned WeakSet. Bundling a second copy
// would never match. A missing marker must never grant access to a profile.
export function hostLlm(): HostLlm | undefined {
  if (sdk) return sdk
  try {
    const host = createRequire(import.meta.url)('@deepseek-ai/dsh-llm') as HostLlm
    if (typeof host.isAgentLoopRequest === 'function' && typeof host.BlockAssembler === 'function') return sdk = host
  } catch {}
}
