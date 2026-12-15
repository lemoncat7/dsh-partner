import type { IncomingMessage, ServerResponse } from 'node:http'

type Peer = { principal: { kind: string }; signal: AbortSignal }
export interface WebServer {
  register(route: {
    kind: 'prefix'
    path: string
    handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): Promise<void>
  }): () => void
}
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}
export function httpError(status: number, message: string): Error {
  return new RequestError(status, message)
}
export interface Connection {
  admit(
    request: IncomingMessage
  ): { rejection: number } | { peer: Peer }
}
export async function readObject(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += data.length
    if (size > limit) throw httpError(413, '请求内容过大。')
    chunks.push(data)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {}
  throw httpError(400, '请求内容无效。')
}
export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}
export function sendError(res: ServerResponse, reason: unknown): void {
  const known = reason instanceof RequestError
  sendJson(res, known ? reason.status : 500, { error: known ? reason.message : '服务器未能完成操作，请重试。' })
}
