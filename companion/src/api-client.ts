import { apiPath, type JournalPage, type RecentTurn, type Snapshot } from './shared-state.js'

export const clientId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
  b.toString(16).padStart(2, '0')
).join('')

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

async function request(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(apiPath + '/' + path, { credentials: 'same-origin', cache: 'no-store', ...init })
  if (!response.ok || response.redirected) {
    const data = await response.json().catch(() => undefined)
    throw new ApiError(response.status, data?.error ?? '无法访问服务器上的同伴名册，请检查 DSH 连接后重试。')
  }
  return response
}
export async function readState(signal: AbortSignal): Promise<Snapshot> {
  return (await request('state', { signal })).json()
}
export async function readMind(id: string, signal: AbortSignal, brief=false): Promise<Record<string, unknown>> {
  return (await request('mind/' + encodeURIComponent(id) + (brief?'?brief=1':''), { signal })).json()
}
export async function readSession(id: string, signal: AbortSignal): Promise<{ turns: RecentTurn[] }> {
  return (await request('session/' + encodeURIComponent(id), { signal })).json()
}
export async function readHistory(kind: 'recent'|'history', id: string, before: number | undefined, signal: AbortSignal): Promise<JournalPage> {
  const cursor = before === undefined ? '' : '?before=' + encodeURIComponent(String(before))
  return (await request(kind+'/' + encodeURIComponent(id) + cursor, { signal })).json()
}
export async function writeState(
  action: string,
  value: object,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const response = await request(action, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-dsh-companions-request': '1',
      'x-companions-client': clientId,
    },
    body: JSON.stringify(value),
  })
  return response.json()
}
export async function uploadedPortrait(id: string, signal: AbortSignal): Promise<Blob> {
  return (await request('images/' + encodeURIComponent(id), { signal })).blob()
}
export async function readOwnerPhoto(id: string, signal: AbortSignal): Promise<Blob> {
  return (await request('owner-photo/' + encodeURIComponent(id), { signal })).blob()
}
export async function encodeImage(image: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1]!)
    reader.onerror = () => reject(Error('读取卡面失败，请重新选择图片。'))
    reader.readAsDataURL(image)
  })
}
