import { ApiError, encodeImage, readState, writeState } from './api-client.js'
import { legacyUpload } from './portrait-store.js'
import {
  isUpload,
  legacyChatKey,
  legacyRosterKey,
  type Entry,
  type Preferences,
  type Snapshot,
} from './shared-state.js'

declare const CARD_REVIEW_BUILD: boolean
const migrationKey = '@lemoncat7/dsh-companions/server-import/v1'
interface LegacyState {
  first?: string
  created?: Entry[]
  preferences?: Record<string, Preferences>
  cardReviewAdded?: boolean
}
const reviewEntries: Entry[] = [
  {
    id: 'new-review-beichen',
    name: '北辰',
    group: 'male',
    reviewLevel: 2,
    bio: '收集沿途的地形与天气，习惯把每一条路画进手记。',
  },
  {
    id: 'new-review-xianyue',
    name: '弦月',
    group: 'female',
    reviewLevel: 5,
    bio: '把夜晚的星图画成笔记，喜欢记住人们说过的小事。',
  },
  {
    id: 'new-review-lili',
    name: '栗栗',
    group: 'child',
    reviewLevel: 3,
    bio: '在草坡上收集叶片，也会为每一次小小的发现做一张标本卡。',
  },
]

export async function loadRoster(
  signal: AbortSignal
): Promise<{ state: Snapshot; reviewFocus?: string; notice?: string }> {
  let state = await readState(signal)
  let raw: string, chat: string, previous: string | null
  try {
    raw = localStorage.getItem(legacyRosterKey) || ''
    chat = localStorage.getItem(legacyChatKey) || ''
    previous = localStorage.getItem(migrationKey)
  } catch {
    return { state }
  }
  if (!raw && !chat && !CARD_REVIEW_BUILD) return { state }
  const marker = JSON.stringify([state.database, raw, chat, CARD_REVIEW_BUILD])
  if (marker === previous) return { state }
  let legacy: LegacyState, links: Record<string, string>
  try {
    legacy = JSON.parse(raw || '{}') ?? {}
    links = JSON.parse(chat || '{}') ?? {}
  } catch {
    return { state, notice: '旧浏览器资料格式异常。服务器名册已打开，原始资料仍保留在此浏览器。' }
  }
  const rows = Array.isArray(legacy.created) ? [...legacy.created] : []
  let reviewFocus: string | undefined
  if (CARD_REVIEW_BUILD && !legacy.cardReviewAdded) {
    const added = reviewEntries.filter(
      (x) => !rows.some((r) => r.id === x.id) && !state.created.some((r) => r.id === x.id)
    )
    rows.push(...added)
    reviewFocus = added.find((r) => r.id === 'new-review-xianyue')?.id
  }
  const first = rows.findIndex((row) => row?.id === legacy.first)
  if (first > 0) rows.unshift(...rows.splice(first, 1))
  const problems = new Set<string>()
  let batch: object[] = [],
    size = 0
  async function flush() {
    if (!batch.length) return
    try {
      await writeState('import', { rows: batch }, signal)
    } catch (error) {
      if (!(error instanceof ApiError) || ![400, 409].includes(error.status)) throw error
      // An incompatible historical record must not keep valid neighbours out.
      for (const row of batch) {
        try {
          await writeState('import', { rows: [row] }, signal)
        } catch (reason) {
          if (!(reason instanceof ApiError) || ![400, 409].includes(reason.status)) throw reason
          problems.add('有旧记录未能导入，已保留浏览器中的原始资料。')
        }
      }
    }
    batch = []
    size = 0
  }
  try {
    for (const entry of rows) {
      signal.throwIfAborted()
      if (!entry || typeof entry.id !== 'string') {
        problems.add('部分旧记录缺少伙伴编号。')
        continue
      }
      const existing = state.created.find((r) => r.id === entry.id)
      let image: string | undefined
      if (isUpload(entry.portrait) && (!existing || state.missingUploads.includes(entry.portrait))) {
        const blob = await legacyUpload(entry.portrait).catch(() => undefined)
        if (blob) image = await encodeImage(blob)
      }
      const row = { entry, preferences: legacy.preferences?.[entry.id], session: links[entry.id], image }
      const bytes = new Blob([JSON.stringify(row)]).size
      if (size + bytes > 2_800_000 || batch.length === 128) await flush()
      batch.push(row)
      size += bytes
    }
    await flush()
  } catch (error) {
    signal.throwIfAborted()
    problems.add(error instanceof Error ? error.message : '旧资料导入中断。')
  }
  if (rows.length) state = await readState(signal)
  if (rows.some((r) => r?.portrait && state.missingUploads.includes(r.portrait)))
    problems.add('部分旧卡面缺少原图。请在曾经上传的浏览器打开相伴，或在伙伴身份中重新上传。')
  if (!problems.size) {
    // Keep originals and image Blobs available for interrupted upgrades and rollback.
    try {
      localStorage.setItem(migrationKey, marker)
    } catch {}
  }
  return {
    state,
    ...(reviewFocus ? { reviewFocus } : {}),
    ...(problems.size ? { notice: [...problems].join(' ') } : {}),
  }
}
