import { useEffect, useRef, useState } from 'react'
import documentTemplate from '../dist/interface.html'
import { parseChatIdentity, type ChatIdentity } from './native-chat.js'
import { readPortrait } from './portrait-store.js'
import { clientId, encodeImage, readState, writeState } from './api-client.js'
import { loadRoster } from './migrate-browser.js'
import { apiPath } from './shared-state.js'

declare const DISPLAY_NAME: string
type Loaded = Awaited<ReturnType<typeof loadRoster>>

function interfaceDocument(loaded: Loaded): string {
  const state = JSON.stringify({ ...loaded.state, reviewFocus: loaded.reviewFocus })
  const values: Record<string, unknown> = { __PANEL_STATE__: state, __CHAT_LINKS__: loaded.state.links }
  return documentTemplate.replace(/"(__PANEL_STATE__|__CHAT_LINKS__)"/g, (_, key: string) =>
    JSON.stringify(values[key]).replaceAll('<', '\\u003c')
  )
}

export function CompanionsPanel({
  openChat,
}: {
  openChat: (identity: ChatIdentity, signal: AbortSignal) => Promise<void>
}): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const [content, setContent] = useState<{ html: string; revision: number; notice?: string }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const lifetime = new AbortController()
    void loadRoster(lifetime.signal).then(
      (loaded) => {
        if (!lifetime.signal.aborted)
          setContent({
            html: interfaceDocument(loaded),
            revision: loaded.state.revision,
            ...(loaded.notice ? { notice: loaded.notice } : {}),
          })
      },
      (reason) => {
        if (!lifetime.signal.aborted) setError(reason.message || '读取服务器名册失败。')
      }
    )
    return () => lifetime.abort()
  }, [retry])
  useEffect(() => {
    if (!ready || !content) return
    const invalidate = () =>
      frame.current?.contentWindow?.postMessage({ type: 'dsh-companions:invalidate' }, '*')
    const feed =
      typeof EventSource === 'function'
        ? new EventSource(apiPath + '/events?since=' + content.revision)
        : undefined
    if (feed)
      feed.onmessage = (event) => {
        if (JSON.parse(event.data).source !== clientId) invalidate()
      }
    const visible = () => {
      if (!document.hidden && (!feed || feed.readyState !== feed.OPEN)) invalidate()
    }
    window.addEventListener('online', invalidate)
    document.addEventListener('visibilitychange', visible)
    return () => {
      feed?.close()
      window.removeEventListener('online', invalidate)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [content, ready])
  useEffect(() => {
    const lifetime = new AbortController()
    const signal = lifetime.signal
    const receive = (event: MessageEvent) => {
      const peer = frame.current?.contentWindow
      if (!peer || event.source !== peer || event.origin !== 'null') return
      const m = event.data
      if (typeof m?.request !== 'string' || m.request.length > 64) return
      const reply = (type: string, payload: object) => {
        if (!signal.aborted)
          peer.postMessage({ type: 'dsh-companions:' + type, request: m.request, ...payload }, '*')
      }
      if (m.type === 'dsh-companions:portrait') {
        async function handle(): Promise<object> {
          if (m.action === 'get' && typeof m.id === 'string' && m.id.length <= 48)
            return { image: await readPortrait(m.id, signal) }
          if (m.action === 'state') return { state: await readState(signal) }
          if (m.action === 'save-partner')
            return writeState(
              'save',
              {
                entry: m.entry,
                creating: m.creating === true,
                version: m.version,
                identity: m.identity,
                ...(m.image instanceof Blob ? { image: await encodeImage(m.image) } : {}),
              },
              signal
            )
          if (m.action === 'pin' || m.action === 'preferences')
            return writeState(m.action, { id: m.id, changes: m.changes }, signal)
          throw Error('未知的相伴操作。')
        }
        void handle().then(
          (payload) => reply('portrait-result', payload),
          (reason) => reply('portrait-result', { error: reason.message || '服务器保存失败，请重试。' })
        )
      } else if (m.type === 'dsh-companions:remove') {
        void writeState('remove', { id: m.id }, signal).then(
          () => reply('remove-result', {}),
          (reason) => reply('remove-result', { error: reason.message })
        )
      } else if (m.type === 'dsh-companions:talk') {
        const identity = parseChatIdentity(m.identity)
        if (!identity) reply('talk-result', { error: '伙伴资料无效。' })
        else
          void openChat(identity, signal).catch((reason) =>
            reply('talk-result', { error: reason.message || '无法打开 DSH 会话，请重试。' })
          )
      }
    }
    window.addEventListener('message', receive)
    return () => {
      lifetime.abort()
      window.removeEventListener('message', receive)
    }
  }, [openChat])
  if (error)
    return (
      <p role="alert" style={{ padding: 20 }}>
        {error}{' '}
        <button
          onClick={() => {
            setError('')
            setRetry((v) => v + 1)
          }}
        >
          重试
        </button>
      </p>
    )
  if (!content)
    return (
      <p role="status" style={{ padding: 20 }}>
        正在读取相伴名册…
      </p>
    )
  return (
    <>
      {content.notice && (
        <p role="status">
          {content.notice}{' '}
          <button
            onClick={() => {
              setContent(undefined)
              setReady(false)
              setRetry((v) => v + 1)
            }}
          >
            重试导入
          </button>
        </p>
      )}
      <iframe
        ref={frame}
        title={DISPLAY_NAME}
        sandbox="allow-scripts allow-forms"
        srcDoc={content.html}
        onLoad={() => setReady(true)}
        style={{
          display: 'block',
          border: 0,
          flex: '1 1 0%',
          width: '100%',
          height: '100%',
          minHeight: 0,
          background: '#f5f1ed',
        }}
      />
    </>
  )
}
