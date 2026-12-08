import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { httpError } from './http.js'
import { isUpload, maxImageBytes, type Entry, type Preferences, type Snapshot } from './shared-state.js'

type Fields = Record<string, unknown>
interface Row {
  entry: string
  prefs: string
  version: number
  session: string | null
  ready: number
}
const groups = ['female', 'male', 'child', 'boy', 'girl']

function record(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, '伙伴资料格式无效。')
  return value as Fields
}
export function partnerId(value: unknown): string {
  if (typeof value !== 'string' || !/^new-[a-z0-9-]{5,65}$/.test(value)) throw httpError(400, '伙伴编号无效。')
  return value
}

function entryFor(input: unknown): Entry {
  const raw = record(input)
  const id = partnerId(raw.id)
  if (
    !groups.includes(String(raw.group)) ||
    typeof raw.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.length > 20
  )
    throw httpError(400, '伙伴的分组或名字无效。')
  const entry: Entry = { id, group: raw.group as Entry['group'], name: raw.name.trim() }
  if (typeof raw.role === 'string') entry.role = raw.role.slice(0, 32)
  if (typeof raw.bio === 'string') entry.bio = raw.bio.slice(0, 180)
  if (raw.appearance === 'upload') {
    if (!isUpload(raw.portrait)) throw httpError(400, '上传卡面编号无效。')
    entry.appearance = 'upload'
    entry.portrait = raw.portrait
    entry.cutout = raw.cutout === true
  } else {
    entry.appearance = 'random'
    if (raw.portrait !== undefined) {
      const match = /^(male|female|boy|girl)-(\d\d)$/.exec(String(raw.portrait))
      const children = ['boy', 'girl']
      if (
        !match ||
        (entry.group === 'child' ? !children.includes(match[1]!) : match[1] !== entry.group) ||
        Number(match[2]) < 1 ||
        Number(match[2]) > (children.includes(match[1]!) ? 10 : 20)
      )
        throw httpError(400, '随机卡面编号无效。')
      entry.portrait = String(raw.portrait)
    }
    entry.cutout = true
  }
  if (
    id.startsWith('new-review-') &&
    Number.isInteger(raw.reviewLevel) &&
    Number(raw.reviewLevel) >= 1 &&
    Number(raw.reviewLevel) <= 5
  )
    entry.reviewLevel = Number(raw.reviewLevel)
  return entry
}

function settings(value: unknown): Preferences {
  const raw = record(value),
    result: Preferences = {}
  if (typeof raw.mood === 'boolean') result.mood = raw.mood
  if (['review', 'automatic', 'paused'].includes(String(raw.memoryMode))) result.memoryMode = raw.memoryMode
  if (['violet', 'blue', 'olive'].includes(String(raw.spaceTheme))) result.spaceTheme = raw.spaceTheme
  if (raw.identity) {
    const identity = record(raw.identity)
    result.identity = Object.fromEntries(
      ['drive', 'voice', 'boundary']
        .filter((k) => typeof identity[k] === 'string')
        .map((k) => [k, (identity[k] as string).slice(0, 100)])
    )
  }
  if (raw.corrections)
    result.corrections = Object.fromEntries(
      Object.entries(record(raw.corrections))
        .filter(([key, text]) => /^[a-zA-Z0-9-]{1,80}$/.test(key) && typeof text === 'string')
        .map(([key, text]) => [key, (text as string).slice(0, 240)])
    )
  if (raw.channels) {
    const channels = record(raw.channels)
    result.channels = Object.fromEntries(
      ['qq', 'wechat', 'matrix', 'mattermost']
        .filter((k) => channels[k])
        .map((k) => {
          const channel = record(channels[k])
          if (
            !['指定联系人', '指定工作空间'].includes(String(channel.scope)) ||
            !['独立会话', '延续主会话'].includes(String(channel.continuity))
          )
            throw httpError(400, '渠道配置无效。')
          return [k, { scope: channel.scope, continuity: channel.continuity }]
        })
    )
  }
  return result
}

function mergePrefs(base: Preferences, changes: Preferences): Preferences {
  const result = { ...base, ...changes }
  for (const key of ['channels', 'corrections', 'identity']) {
    if (base[key] && changes[key]) result[key] = { ...record(base[key]), ...record(changes[key]) }
  }
  return result
}

function imageBytes(value: unknown): { bytes: Buffer; mime: string } {
  if (typeof value !== 'string' || value.length > Math.ceil(maxImageBytes / 3) * 4)
    throw httpError(413, '卡面文件过大。')
  const bytes = Buffer.from(value, 'base64')
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if ((!webp && !png) || bytes.length > maxImageBytes) throw httpError(400, '卡面图片无效。')
  return { bytes, mime: webp ? 'image/webp' : 'image/png' }
}

export class Roster {
  private readonly db: DatabaseSync
  readonly database: string
  readonly listeners = new Set<(revision: number, source: string) => void>()

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS partners (id TEXT PRIMARY KEY, position INTEGER NOT NULL, entry TEXT NOT NULL, prefs TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, session TEXT, ready INTEGER NOT NULL DEFAULT 0, portrait TEXT);
      CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS retired (id TEXT PRIMARY KEY);
    `)
    let meta = this.db.prepare('SELECT id FROM meta WHERE singleton=1').get()
    if (!meta) {
      this.db.prepare('INSERT OR IGNORE INTO meta VALUES(1,?,0)').run(randomUUID())
      meta = this.db.prepare('SELECT id FROM meta WHERE singleton=1').get()
    }
    this.database = String(meta!.id)
  }
  close(): void {
    this.db.close()
  }
  get revision(): number {
    return Number(this.db.prepare('SELECT revision FROM meta').get()!.revision)
  }
  private row(id: string): Row | undefined {
    return this.db
      .prepare('SELECT entry,prefs,version,session,ready FROM partners WHERE id=?')
      .get(id) as unknown as Row | undefined
  }
  private require(id: string): Row {
    const row = this.row(id)
    if (!row) throw httpError(409, '这位伙伴已被删除，请关闭弹窗查看最新名册。')
    return row
  }
  snapshot(): Snapshot {
    const state: Snapshot = {
      database: this.database,
      revision: this.revision,
      first: null,
      created: [],
      preferences: {},
      links: [],
      missingUploads: [],
    }
    const rows = this.db
      .prepare(
        'SELECT id,entry,prefs,version,ready,portrait,EXISTS(SELECT 1 FROM images WHERE images.id=partners.portrait) AS hasImage FROM partners ORDER BY position,id'
      )
      .all()
    for (const row of rows) {
      const id = String(row.id)
      state.created.push({ ...JSON.parse(String(row.entry)), version: Number(row.version) })
      state.preferences[id] = JSON.parse(String(row.prefs))
      if (row.ready) state.links.push(id)
      if (isUpload(row.portrait) && !row.hasImage) state.missingUploads.push(row.portrait)
    }
    state.first = state.created[0]?.id ?? null
    return state
  }
  image(id: string) {
    if (!isUpload(id)) throw httpError(400, '卡面编号无效。')
    const row = this.db.prepare('SELECT bytes,mime FROM images WHERE id=?').get(id)
    if (!row) throw httpError(404, '服务器还没有收到这张卡面，请在原浏览器打开相伴或重新上传。')
    return { bytes: row.bytes as Uint8Array, mime: String(row.mime) }
  }
  private transaction<T>(source: string, work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    let value: T, revision: number | undefined
    try {
      const count = () => this.db.prepare('SELECT total_changes() AS n').get()!.n
      const before = count()
      value = work()
      if (count() !== before) {
        this.db.exec('UPDATE meta SET revision=revision+1')
        revision = this.revision
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (revision !== undefined) for (const listener of this.listeners) listener(revision, source)
    return value
  }
  private prune(previous: unknown): void {
    if (isUpload(previous))
      this.db
        .prepare('DELETE FROM images WHERE id=? AND NOT EXISTS (SELECT 1 FROM partners WHERE portrait=?)')
        .run(previous, previous)
  }
  private saveEntry(body: Fields, importing: boolean): { version: number; missing?: boolean } {
    const entry = entryFor(body.entry)
    const image = body.image === undefined ? undefined : imageBytes(body.image)
    const id = entry.id
    if (this.db.prepare('SELECT 1 FROM retired WHERE id=?').get(id)) {
      if (importing) return { version: 0 }
      throw httpError(409, '这位伙伴已被删除。')
    }
    const row = this.row(id)
    const prev: Entry | undefined = row && JSON.parse(row.entry)
    const prefs: Preferences = row ? JSON.parse(row.prefs) : {}
    const nextPrefs = importing
      ? mergePrefs(settings(body.preferences ?? {}), prefs)
      : body.identity
        ? mergePrefs(prefs, settings({ identity: body.identity }))
        : prefs
    const data = JSON.stringify(entry),
      opts = JSON.stringify(nextPrefs)
    if (!importing) {
      const identical = row?.entry === data && row.prefs === opts
      // A lost HTTP response can be retried with the same partner and portrait.
      const conflict = body.creating ? row && !identical : !row || (row.version !== body.version && !identical)
      if (conflict) throw httpError(409, '伙伴资料已在另一处更改。请关闭编辑框，再打开查看最新资料。')
    }
    // An imported browser only fills a missing portrait for its own matching card.
    const portrait = importing && prev ? prev.portrait : entry.portrait
    const canSupply = image && isUpload(portrait) && portrait === entry.portrait
    if (image && !canSupply && !importing) throw httpError(400, '卡面与图片不匹配。')
    if (canSupply) {
      const existing = this.db.prepare('SELECT bytes FROM images WHERE id=?').get(portrait)
      if (!existing) this.db.prepare('INSERT INTO images VALUES(?,?,?)').run(portrait, image.mime, image.bytes)
      else if (!Buffer.from(existing.bytes as Uint8Array).equals(image.bytes))
        throw httpError(409, '相同卡面编号已关联另一张图片。')
    }
    const missing = isUpload(portrait) && !this.db.prepare('SELECT 1 FROM images WHERE id=?').get(portrait)
    if (missing && !importing && prev?.portrait !== portrait) throw httpError(400, '请重新选择需要上传的卡面。')
    if (!row) {
      this.db
        .prepare(
          'INSERT INTO partners(id,position,entry,prefs,portrait) VALUES(?,(SELECT COALESCE(MAX(position),0)+1 FROM partners),?,?,?)'
        )
        .run(id, data, opts, portrait ?? null)
    } else if (!importing && (row.entry !== data || row.prefs !== opts)) {
      this.db
        .prepare('UPDATE partners SET entry=?,prefs=?,portrait=?,version=version+1 WHERE id=?')
        .run(data, opts, portrait ?? null, id)
      if (prev?.portrait !== portrait) this.prune(prev?.portrait)
    } else if (importing && opts !== row.prefs)
      this.db.prepare('UPDATE partners SET prefs=? WHERE id=?').run(opts, id)
    if (
      importing &&
      !row?.session &&
      typeof body.session === 'string' &&
      /^[a-zA-Z0-9_-]{1,160}$/.test(body.session)
    )
      this.db.prepare('UPDATE partners SET session=?,ready=1 WHERE id=?').run(body.session, id)
    return { version: this.require(id).version, ...(missing ? { missing: true } : {}) }
  }
  change(action: string, body: Fields, source: string): object {
    if (action === 'save') return this.transaction(source, () => this.saveEntry(body, false))
    if (action === 'import') {
      const rows = Array.isArray(body.rows) ? body.rows : [body]
      if (rows.length > 128) throw httpError(400, '一次最多可导入 128 位伙伴。')
      return this.transaction(source, () => {
        for (const item of rows) this.saveEntry(record(item), true)
        return {}
      })
    }
    const id = partnerId(body.id)
    return this.transaction(source, () => {
      if (action === 'remove') {
        const row = this.row(id)
        if (row) {
          this.db.prepare('DELETE FROM partners WHERE id=?').run(id)
          this.db.prepare('INSERT OR IGNORE INTO retired VALUES(?)').run(id)
          this.prune(JSON.parse(row.entry).portrait)
        }
      } else if (action === 'preferences') {
        const row = this.require(id)
        const prefs = JSON.stringify(mergePrefs(JSON.parse(row.prefs), settings(body.changes)))
        if (prefs !== row.prefs) this.db.prepare('UPDATE partners SET prefs=? WHERE id=?').run(prefs, id)
      } else if (action === 'pin') {
        this.require(id)
        this.db
          .prepare(
            'UPDATE partners SET position=(SELECT MIN(position)-1 FROM partners) WHERE id=? AND position>(SELECT MIN(position) FROM partners)'
          )
          .run(id)
      } else throw httpError(404, '未知的相伴操作。')
      return {}
    })
  }
  reserveChat(id: string, source: string) {
    return this.transaction(source, () => {
      const row = this.require(id)
      const session = row.session ?? randomUUID()
      if (!row.session) this.db.prepare('UPDATE partners SET session=? WHERE id=?').run(session, id)
      return { session, ready: Boolean(row.ready), name: (JSON.parse(row.entry) as Entry).name }
    })
  }
  finishChat(id: string, session: string, source: string): void {
    this.transaction(source, () => {
      this.require(id)
      this.db.prepare('UPDATE partners SET session=?,ready=1 WHERE id=?').run(session, id)
    })
  }
}
