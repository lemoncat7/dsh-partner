import { useEffect, useRef, useState } from 'react'
import documentTemplate from '../dist/interface.html'
import { forgetConversation, knownConversations, parseChatIdentity, type ChatIdentity } from './native-chat.js'
import { isUpload, putUpload, readPortrait, removeUpload } from './portrait-store.js'

declare const DISPLAY_NAME: string
declare const CARD_REVIEW_BUILD: boolean

const storageKey = '@lemoncat7/dsh-companions/ui/v1'
const maxStateSize = 128_000

function addReviewPartners(raw: string): string {
  const state = JSON.parse(raw || '{}') as {
    first?: string | null
    created?: Array<{ id?: string; name?: string }>
    cardReviewAdded?: boolean
  } | null
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.cardReviewAdded) return raw
  const roster = Array.isArray(state.created) ? state.created : []
  const review = [
    { id:'new-review-beichen', name:'北辰', group:'male', reviewLevel:2, bio:'收集沿途的地形与天气，习惯把每一条路画进手记。' },
    { id:'new-review-xianyue', name:'弦月', group:'female', reviewLevel:5, bio:'把夜晚的星图画成笔记，喜欢记住人们说过的小事。' },
    { id:'new-review-lili', name:'栗栗', group:'child', reviewLevel:3, bio:'在草坡上收集叶片，也会为每一次小小的发现做一张标本卡。' },
  ]
  const added = review
    .filter(partner=>!roster.some(existing=>existing?.id===partner.id))
    .map(partner=>({
      ...partner, appearance:'random',
      name:roster.some(existing=>existing?.name===partner.name) ? partner.name + '（试卡）' : partner.name,
    }))
  const created = [...roster,...added]
  const next = {...state,created,first:state.first ?? created[0]?.id ?? null,cardReviewAdded:true}
  const stored = JSON.stringify(next)
  if (stored.length > maxStateSize) return raw
  localStorage.setItem(storageKey,stored)
  return JSON.stringify({...next,reviewFocus:added.find(partner=>partner.id==='new-review-xianyue')?.id})
}

interface RosterEntry { id: string; portrait?: string }
interface RosterState {
  created: RosterEntry[]
  first?: string | null
  preferences?: Record<string,Record<string,unknown>>
  edits?: Record<string,unknown>
}

function prunePortrait(state: RosterState, previous: string | undefined): void {
  if (isUpload(previous) && !state.created.some(row => row.portrait === previous)) {
    void removeUpload(previous).catch(() => {})
  }
}

async function storeEditorPartner(entry: RosterEntry, creating: boolean, expected: string | undefined, identity: unknown, image: Blob | undefined): Promise<void> {
  if (!entry || typeof entry.id !== 'string' || !/^new-[a-z0-9-]{5,65}$/.test(entry.id)) throw Error('伙伴资料无效。')
  const uploaded = image !== undefined && isUpload(entry.portrait) ? entry.portrait : undefined
  if (image !== undefined) {
    if (!uploaded) throw Error('上传图片与卡面不匹配。')
    await putUpload(uploaded,image)
  }
  try {
    // Read after writing the image so edits from other panels survive a slow upload.
    const state: RosterState = JSON.parse(localStorage.getItem(storageKey) || '{}')
    state.created ??= []
    const index = state.created.findIndex(row => row.id === entry.id)
    const previous = state.created[index]?.portrait
    if (!creating && index >= 0 && previous !== expected) throw Error('卡面已在另一窗口修改，请重新打开面板。')
    if (creating && index < 0) state.created.push(entry)
    else if (!creating && index >= 0) state.created[index] = {...state.created[index],...entry}
    else throw Error('伙伴名册已变化，请重新打开面板。')
    state.first ??= entry.id
    if (identity) {
      state.preferences ??= {}
      const prefs = state.preferences[entry.id] ??= {}
      prefs.identity = identity
    }
    const raw = JSON.stringify(state)
    if (raw.length > maxStateSize) throw Error('伙伴资料超过存储上限。')
    localStorage.setItem(storageKey,raw)
    prunePortrait(state,previous)
  } catch (error) {
    if (uploaded) await removeUpload(uploaded).catch(() => {})
    throw error
  }
}

function updateSelectionOrPreferences(id: string, changes?: Record<string,unknown>): void {
  const state: RosterState = JSON.parse(localStorage.getItem(storageKey) || '{}')
  const index = state.created?.findIndex(row => row.id === id) ?? -1
  if (index < 0) return
  if (changes) {
    state.preferences ??= {}
    const prefs = state.preferences[id] ??= {}
    for (const key of ['corrections','channels','mood','memoryMode','spaceTheme']) {
      if (!Object.hasOwn(changes,key)) continue
      prefs[key] = key === 'corrections' || key === 'channels'
        ? {...prefs[key] as object,...changes[key] as object} : changes[key]
    }
  } else {
    state.first = id
    state.created.unshift(...state.created.splice(index,1))
  }
  const raw = JSON.stringify(state)
  if (raw.length <= maxStateSize) localStorage.setItem(storageKey,raw)
}

function removeStoredPartner(id: string): void {
  const raw = localStorage.getItem(storageKey)
  if (!raw) return
  const state = JSON.parse(raw) as RosterState | null
  if (!state || !Array.isArray(state.created)) return
  const previous = state.created.find(row => row?.id === id)?.portrait
  state.created = state.created.filter(partner => partner?.id !== id)
  if (state.first === id) state.first = state.created[0]?.id ?? null
  delete state.preferences?.[id]
  delete state.edits?.[id]
  localStorage.setItem(storageKey,JSON.stringify(state))
  prunePortrait(state,previous)
}

function interfaceDocument(): string {
  let state = ''
  try {
    state = localStorage.getItem(storageKey) || ''
    if (CARD_REVIEW_BUILD && state.length <= maxStateSize) state = addReviewPartners(state)
  } catch {}
  const json = JSON.stringify(state.length <= maxStateSize ? state : '').replaceAll('<', '\\u003c')
  return documentTemplate.replace('"__PANEL_STATE__"', () => json)
    .replace('"__CHAT_LINKS__"',() => JSON.stringify(knownConversations()))
}

/** Mount the bundled UI in its own document, with only its own storage bridge. */
export function CompanionsPanel({openChat}: {openChat: (identity: ChatIdentity, signal: AbortSignal) => Promise<void>}): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const [content,setContent] = useState<string>()
  const loaded = useRef(false)
  useEffect(() => {
    if (loaded.current) return
    loaded.current = true
    setContent(interfaceDocument())
  }, [])
  useEffect(() => {
    const lifetime = new AbortController()
    const openingConversations = new Map<string,number>()
    const receive = (event: MessageEvent) => {
      const peer = frame.current?.contentWindow
      if (!peer || event.source !== peer || event.origin !== 'null') return
      const message = event.data
      if (message?.type === 'dsh-companions:portrait' && typeof message.request === 'string' && message.request.length <= 64) {
        const reply = (payload: object) => {
          if (!lifetime.signal.aborted) peer.postMessage({type:'dsh-companions:portrait-result',request:message.request,...payload},'*')
        }
        if (message.action === 'get' && typeof message.id === 'string' && message.id.length <= 48) {
          void readPortrait(message.id,lifetime.signal).then(image => reply({image}),error => reply({error:error.message}))
        } else if (message.action === 'save-partner') {
          void storeEditorPartner(message.entry,message.creating === true,message.previous,message.identity,message.image)
            .then(() => reply({}),error => reply({error:error.message || '无法保存卡面，请重试。'}))
        }
        return
      }
      if (message?.type === 'dsh-companions:pin' || message?.type === 'dsh-companions:preferences') {
        try { updateSelectionOrPreferences(message.id,message.type === 'dsh-companions:preferences' ? message.changes : undefined) } catch {}
        return
      }
      if (message?.type === 'dsh-companions:remove' && typeof message.id === 'string' &&
          /^new-[a-z0-9-]{5,65}$/.test(message.id) && typeof message.request === 'string' && message.request.length <= 48) {
        let error: string | undefined
        if (openingConversations.has(message.id)) {
          error = '这个伙伴的对话正在打开，稍后可重试。'
        } else {
          try {
            removeStoredPartner(message.id)
            forgetConversation(message.id)
          } catch {
            error = '无法保存删除结果，请重试。'
          }
        }
        peer.postMessage({type:'dsh-companions:remove-result',request:message.request,error},'*')
        return
      }
      if (message?.type !== 'dsh-companions:talk' || typeof message.request !== 'string' || message.request.length > 48) return
      const identity = parseChatIdentity(message.identity)
      if (!identity) {
        peer.postMessage({type:'dsh-companions:talk-result',request:message.request,error:'伙伴资料无效。'},'*')
        return
      }
      openingConversations.set(identity.id,(openingConversations.get(identity.id) ?? 0) + 1)
      void openChat(identity,lifetime.signal).catch(error => {
        if (lifetime.signal.aborted) return
        const reason = error instanceof Error && error.message.length <= 150 ? error.message : '无法打开 DSH 会话，请重试。'
        peer.postMessage({type:'dsh-companions:talk-result',request:message.request,error:reason},'*')
      }).finally(() => {
        const count = openingConversations.get(identity.id) ?? 1
        if (count === 1) openingConversations.delete(identity.id)
        else openingConversations.set(identity.id,count - 1)
      })
    }
    window.addEventListener('message', receive)
    return () => { lifetime.abort(); window.removeEventListener('message', receive) }
  }, [openChat])
  if (!content) return <></>
  return <iframe ref={frame} title={DISPLAY_NAME} sandbox="allow-scripts allow-forms" srcDoc={content}
    style={{ display:'block', border:0, flex:'1 1 0%', width:'100%', height:'100%', minHeight:0, background:'#f5f1ed' }}
  />
}
