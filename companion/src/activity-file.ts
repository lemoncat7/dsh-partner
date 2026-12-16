import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { isPartnerId } from './shared-state.js'

const reserved=/^(?:node_modules|__pycache__|companions-anima|storage-v1|#recycle|@eadir|\$recycle\.bin|desktop\.ini|thumbs\.db|passwd|shadow|authorized_keys|known_hosts|ssh_host_.+_key|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?)$/iu
const confidential=/(?:密码|密钥|私钥|令牌|凭据|(?:^|[._ -])(?:auth|credentials?|tokens?|secrets?|cookies?|passwords?|api[-_]?keys?|env)(?:$|[._ -])|\.(?:pem|key|p12|pfx|jks|kdbx|keystore|db|sqlite3?)(?:$|[.-]))/iu
const invalid=()=>Error('仅可关注本同伴专属目录中的普通文件。')

export function validWatchPath(path:string):boolean {
  if (typeof path!=='string' || !path || path.length>360 || [...path].length>180) return false
  return path.split('/').every(segment=>{
    const part=segment.normalize('NFKC').toLowerCase()
    return !!part && part.trim()===part && !part.startsWith('.') && !part.endsWith('.') &&
      !/[\p{C}\p{Zl}\p{Zp}\\/:*?"<>|]|%(?:00|2e|2f|5c)/iu.test(part) &&
      !isPartnerId(part) && !reserved.test(part) && !confidential.test(part)
  })
}

// No content reads, directory scans or background file watchers. Never let a
// missing or replaced partner directory look like an intentional deletion.
export async function readActivityFile(workspace:string,partner:string,subject:string,signal:AbortSignal) {
  signal.throwIfAborted()
  if (!workspace || !isAbsolute(workspace) || !isPartnerId(partner) || !validWatchPath(subject)) throw invalid()
  const path=join(workspace,partner,subject),parent=dirname(path)
  const metadata=async()=>{
    try {
      if (await realpath(parent)!==parent) throw invalid()
      signal.throwIfAborted()
      const file=await lstat(path,{bigint:true}).catch(error=>{
        if (error.code==='ENOENT') return
        throw error
      })
      if (file && (!file.isFile() || file.nlink!==1n)) throw invalid()
      const expected=file?path:parent
      if (await realpath(expected)!==expected) throw invalid()
      return file
    } catch {
      signal.throwIfAborted()
      throw invalid()
    }
  }
  const file=await metadata()
  signal.throwIfAborted()
  if (!file) throw Object.assign(Error('关注的文件不存在。'),{code:'ENOENT'})
  // Include inode and creation/change times to recognize atomic replacement
  // and restoration even when a copy keeps the old size and mtime.
  const fingerprint=createHash('sha256').update(JSON.stringify([partner,subject,
    ...[file.dev,file.ino,file.size,file.birthtimeNs,file.mtimeNs,file.ctimeNs].map(String)])).digest('hex')
  const modified=new Date(Number(file.mtimeMs)).toISOString().slice(0,19).replace('T',' ')
  return {fingerprint,text:'大小 '+file.size+' 字节，修改于 '+modified+' UTC。'}
}
