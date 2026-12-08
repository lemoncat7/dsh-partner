declare const PORTRAIT_LIBRARY: { revision: string; groups: Record<string,number> }

const dbName = '@lemoncat7/dsh-companions/portraits'
const table = 'images'
const maxBytes = 2 * 1024 * 1024
let opening: Promise<IDBDatabase> | undefined

function database(): Promise<IDBDatabase> {
  if (opening) return opening
  opening = new Promise<IDBDatabase>((resolve,reject) => {
    const request = indexedDB.open(dbName,1)
    request.onupgradeneeded = () => request.result.createObjectStore(table)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); opening = undefined }
      resolve(db)
    }
  }).catch(error => { opening = undefined; throw error })
  return opening
}

async function access<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  return new Promise((resolve,reject) => {
    const tx = db.transaction(table,mode)
    const request = action(tx.objectStore(table))
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error ?? request.error)
  })
}

export function isUpload(id: unknown): id is string {
  return typeof id === 'string' && /^upload-[0-9a-f]{32}$/.test(id)
}

export async function putUpload(id: string, image: Blob): Promise<void> {
  if (!isUpload(id) || !(image instanceof Blob) || !['image/webp','image/png'].includes(image.type) ||
      !image.size || image.size > maxBytes) throw Error('卡面文件无效，请重新选择图片。')
  await access('readwrite',store => store.add(image,id))
}

export async function removeUpload(id: string): Promise<void> {
  if (isUpload(id)) await access('readwrite',store => store.delete(id))
}

function cataloguePath(id: string): string {
  const match = /^([a-z]+)-(\d{2})$/.exec(id)
  const group = match?.[1] ?? ''
  const number = Number(match?.[2])
  if (!Object.hasOwn(PORTRAIT_LIBRARY.groups,group) || number < 1 || number > PORTRAIT_LIBRARY.groups[group]!) {
    throw Error('未知的卡面编号。')
  }
  return 'companion/portraits/' + group + '/' + match![2] + '.webp'
}

export async function readPortrait(id: string, signal: AbortSignal): Promise<Blob> {
  const uploaded = isUpload(id)
  const path = uploaded ? '' : cataloguePath(id)
  const key = uploaded ? id : PORTRAIT_LIBRARY.revision + '/' + id
  const cached: unknown = await access('readonly',store => store.get(key)).catch(() => undefined)
  if (cached instanceof Blob) return cached
  if (uploaded) throw Error('在此浏览器中找不到这张上传的卡面，请重新上传。')
  const revision = PORTRAIT_LIBRARY.revision
  const sources = [
    'https://cdn.jsdelivr.net/gh/lemoncat7/dsh-partner@' + revision + '/' + path,
    'https://raw.githubusercontent.com/lemoncat7/dsh-partner/' + revision + '/' + path,
  ]
  for (const url of sources) {
    signal.throwIfAborted()
    try {
      const response = await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),
        credentials:'omit',referrerPolicy:'no-referrer'})
      if (!response.ok) continue
      const file = await response.blob()
      if (!file.size || file.size > maxBytes) continue
      const header = await file.slice(0,12).arrayBuffer()
      const tag = new TextDecoder('ascii').decode(header)
      if (!tag.startsWith('RIFF') || !tag.endsWith('WEBP')) continue
      const blob = file.type === 'image/webp' ? file : file.slice(0,file.size,'image/webp')
      // A truncated response can still have a valid WebP header. Only cache decodable files.
      if (typeof createImageBitmap === 'function') (await createImageBitmap(blob)).close()
      await access('readwrite',store => store.put(blob,key)).catch(() => undefined)
      return blob
    } catch { signal.throwIfAborted() }
  }
  throw Error('卡图库暂时无法连接，请重试。')
}
