import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { maxImageBytes } from './shared-state.js'

declare const PORTRAIT_REVISION: string
declare const PORTRAIT_HASHES: Record<string, string>

export async function localPortraits(workspacePath: string) {
  const root = join(workspacePath, '.companions', 'portraits', PORTRAIT_REVISION)
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return
  return {
    revision: PORTRAIT_REVISION,
    async read(key: string, signal: AbortSignal) {
      const [revision, id, ...rest] = key.split('/')
      if (revision !== PORTRAIT_REVISION || !id || rest.length || !Object.hasOwn(PORTRAIT_HASHES, id)) return
      const path = join(root, id.replace('-', '/') + '.webp')
      const file = await lstat(path).catch(() => undefined)
      if (!file?.isFile() || file.size > maxImageBytes) return
      const bytes = await readFile(path, { signal }).catch(() => undefined)
      if (bytes && createHash('sha256').update(bytes).digest('base64') === PORTRAIT_HASHES[id]) return bytes
    },
  }
}
