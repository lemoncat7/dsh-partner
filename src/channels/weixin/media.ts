import { createDecipheriv } from 'node:crypto'
import type { PartnerInboundAttachment } from '../../channel-message.js'
import { PARTNER_MEDIA_MAX_BYTES, safeMediaName } from '../../channel-message.js'
import type { WeixinRawItem, WeixinCdnMedia } from './types.js'

const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

export async function receiveWeixinMedia(item: WeixinRawItem, signal?: AbortSignal): Promise<PartnerInboundAttachment | undefined> {
  return prepareWeixinMedia(item)?.(signal)
}

// Resolve the CDN descriptor before admitting a message. The returned reader
// captures just this attachment and makes no request until explicitly called.
export function prepareWeixinMedia(item: WeixinRawItem) {
  const image = item.type === 2 ? item.image_item : undefined
  const file = item.type === 4 ? item.file_item : undefined
  const media: WeixinCdnMedia | undefined = image?.media ?? file?.media
  if (!media) return
  const url = media.full_url?.trim() || (media.encrypt_query_param ? `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}` : '')
  if (!url) return
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !trustedWeixinHost(parsed.hostname))
    throw new Error('微信附件下载地址不可信')
  if (image?.aeskey && !/^[0-9a-f]{32}$/i.test(image.aeskey)) throw new Error('微信图片密钥无效')
  const key = image?.aeskey ? Buffer.from(image.aeskey, 'hex') : media.aes_key ? decodeAesKey(media.aes_key) : undefined
  const filename = image?.filename || file?.file_name || file?.filename
  const contentType = file?.content_type
  const isImage = !!image
  return async (signal?: AbortSignal, maxBytes = PARTNER_MEDIA_MAX_BYTES): Promise<PartnerInboundAttachment> => {
    const data = await readMedia(parsed, key, signal, maxBytes)
    if (isImage) {
      const mediaType = imageType(data)
      const extension = imageExtension(mediaType)
      return { kind: 'image', data, name: safeMediaName(filename || '微信图片', `微信图片${extension}`, extension), mediaType }
    }
    return { kind: 'file', data, name: safeMediaName(filename || '微信文件.bin'), ...(contentType ? { mediaType: contentType } : {}) }
  }
}

async function readMedia(url: URL, key: Buffer | undefined, signal: AbortSignal | undefined, maxBytes: number): Promise<Buffer> {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PARTNER_MEDIA_MAX_BYTES)
    throw new Error('微信附件超过 64 MB 限制')
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', ...(signal && { signal }) })
  // AES-ECB with PKCS#7 padding adds a full block for an aligned input.
  const maxWire = key ? (Math.floor(maxBytes / 16) + 1) * 16 : maxBytes
  const declared = Number(response.headers.get('content-length') || 0)
  if (response.status !== 200 || !response.body || declared > maxWire) {
    await response.body?.cancel()
    throw new Error('微信附件下载失败或超过大小限制')
  }
  const decipher = key && createDecipheriv('aes-128-ecb', key, null)
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    signal?.throwIfAborted()
    bytes += chunk.byteLength
    if (bytes > maxWire) throw new Error('微信附件超过 64 MB 限制')
    chunks.push(decipher ? decipher.update(chunk) : chunk)
  }
  signal?.throwIfAborted()
  if (decipher) chunks.push(decipher.final())
  const data = Buffer.concat(chunks)
  if (!data.length || data.length > maxBytes) throw new Error('微信附件为空或超过 64 MB 限制')
  return data
}

function decodeAesKey(value: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{22}(?:==)?|[A-Za-z0-9+/]{43}=?)$/.test(value)) throw new Error('微信附件 AES 密钥格式无效')
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-f]{32}$/i.test(decoded.toString('latin1'))) return Buffer.from(decoded.toString('latin1'), 'hex')
  throw new Error('微信附件 AES 密钥格式无效')
}

function trustedWeixinHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com') || host === 'wechat.com' || host.endsWith('.wechat.com')
}

function imageType(data: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' {
  const value = Buffer.from(data.subarray(0, 12))
  if (value.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff) return 'image/jpeg'
  if (value.subarray(0, 6).toString('ascii') === 'GIF87a' || value.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif'
  if (value.subarray(0, 4).toString('ascii') === 'RIFF' && value.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  throw new Error('微信图片格式不受支持')
}

function imageExtension(mediaType: string): string {
  return mediaType === 'image/png' ? '.png' : mediaType === 'image/jpeg' ? '.jpg' : mediaType === 'image/gif' ? '.gif' : '.webp'
}
