export const apiPath = '/api/companions/v1'
export const maxImageBytes = 2 * 1024 * 1024
export const legacyRosterKey = '@lemoncat7/dsh-companions/ui/v1'
export const legacyChatKey = '@lemoncat7/dsh-companions/chat/v1'

export function isPartnerId(id: unknown): id is string {
  return typeof id === 'string' && /^new-[a-z0-9-]{5,65}$/.test(id)
}
export const publicRoomId = 'room-public'
export function isRoomId(id: unknown): id is string {
  return id === publicRoomId || typeof id === 'string' && /^room-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)
}

export interface Entry {
  id: string
  group: 'female' | 'male' | 'child' | 'boy' | 'girl'
  name: string
  role?: string
  bio?: string
  appearance?: 'random' | 'upload'
  portrait?: string
  cutout?: boolean
  reviewLevel?: number
}
export type Preferences = Record<string, unknown>
export interface JournalTurn {
  seq: number
  at: number
  source: 'direct' | 'group' | 'main'
  channel?: import('./channel-types.js').Platform
  prompt: string
  reply: string
  noteIds?: string[]
}
export type JournalPage = { available: boolean; turns: JournalTurn[]; before?: number }
export interface RecentTurn {
  channel?: import('./channel-types.js').Platform
  seq: number
  at: number
  prompt: string
  reply?: string
  repliedAt?: number
  progress?: { at: number; total: number; completed: number; active?: string; finished?: string; next?: string }
}

export interface Snapshot {
  database: string
  portraitRevision?: string
  revision: number
  first: string | null
  created: Array<Entry & { version: number; mind?: ReturnType<import('./mind.js').Minds['summary']> }>
  preferences: Record<string, Preferences>
  links: string[]
  missingUploads: string[]
}

export function isUpload(id: unknown): id is string {
  return typeof id === 'string' && /^upload-[0-9a-f]{32}$/.test(id)
}
