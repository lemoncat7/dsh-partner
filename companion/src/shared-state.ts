export const apiPath = '/api/companions/v1'
export const maxImageBytes = 2 * 1024 * 1024
export const legacyRosterKey = '@lemoncat7/dsh-companions/ui/v1'
export const legacyChatKey = '@lemoncat7/dsh-companions/chat/v1'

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
export interface Snapshot {
  database: string
  revision: number
  first: string | null
  created: Array<Entry & { version: number }>
  preferences: Record<string, Preferences>
  links: string[]
  missingUploads: string[]
}

export function isUpload(id: unknown): id is string {
  return typeof id === 'string' && /^upload-[0-9a-f]{32}$/.test(id)
}
