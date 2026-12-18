import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import documentTemplate from '../dist/interface.html'
import { parseChatIdentity, type ChatIdentity } from './native-chat.js'
import { readPortrait } from './portrait-store.js'
import { clientId, encodeImage, readHistory, readMind, readOwnerPhoto, readSession, readState, writeState } from './api-client.js'
import { loadRoster } from './migrate-browser.js'
import { apiPath, isPartnerId } from './shared-state.js'

declare const DISPLAY_NAME: string
type Loaded = Awaited<ReturnType<typeof loadRoster>>

function interfaceDocument(loaded: Loaded): string {
  const state = JSON.stringify({ ...loaded.state, reviewFocus: loaded.reviewFocus })
  const values: Record<string, unknown> = { __PANEL_STATE__: state, __CHAT_LINKS__: loaded.state.links }
  return documentTemplate.replace(/"(__PANEL_STATE__|__CHAT_LINKS__)"/g, (_, key: string) =>
    JSON.stringify(values[key]).replaceAll('<', '\\u003c')
  )
}

// The sandbox can ask to install a checked commit. The host owns the source,
// the last check result and the confirmation that authorizes the POST.
function engineHandler(lifetime: AbortSignal) {
  let candidate: string | undefined
  let pending: AbortController | undefined
  return async (port: MessagePort, op: unknown, commit: unknown) => {
    if (op !== 'status' && op !== 'check' && op !== 'install') throw Error('未知的引擎操作。')
    if (pending && !pending.signal.aborted) throw Error('引擎正在处理上一次请求，请稍后重试。')
    if (op !== 'status' && navigator.userActivation?.isActive === false)
      throw Error('请在 Anima Brain 页面手动操作。')
    const checked = candidate
    if (op === 'install') {
      if (!checked || commit !== checked) throw Error('请重新检查更新并核对提交。')
      if (!window.confirm([
        '确认给所有伙伴更新 Anima Brain？',
        '官方仓库 https://github.com/spearsheep/anima-brain',
        'main 提交 ' + checked,
        '同伴服务器将下载并运行该提交的 Python 源码。验证失败时保留当前版本。',
      ].join('\n'))) return { cancelled: true }
    }
    candidate = undefined
    const controller = new AbortController()
    pending = controller
    const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(op === 'install' ? 315000 : 40000)])
    port.onmessage = () => controller.abort()
    try {
      const result = await writeState('engine', op === 'install' ? { op, commit: checked } : { op }, signal)
      signal.throwIfAborted()
      const { active, latest } = result as { active?: { commit?: string }; latest?: { commit?: string } }
      if (op === 'check' && result.available === true && active?.commit &&
          typeof latest?.commit === 'string' && /^[0-9a-f]{40}$/.test(latest.commit) && latest.commit !== active.commit)
        candidate = latest.commit
      return result
    } finally {
      if (pending === controller) pending = undefined
    }
  }
}

export function CompanionsPanel({
  openChat,
}: {
  openChat: (identity: ChatIdentity, signal: AbortSignal) => Promise<void>
}): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const portraitRevision = useRef<string | undefined>(undefined)
  const [content, setContent] = useState<{ html: string; revision: number; notice?: string }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [ready, setReady] = useState(false)
  const [qr,setQr]=useState<{value:string;done:(image:string)=>void}>()
  useEffect(() => {
    const lifetime = new AbortController()
    void loadRoster(lifetime.signal).then(
      (loaded) => {
        if (lifetime.signal.aborted) return
        portraitRevision.current = loaded.state.portraitRevision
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
    const engine = engineHandler(signal)
    let trial: AbortController | undefined
    const receive = (event: MessageEvent) => {
      const peer = frame.current?.contentWindow
      if (!peer || event.source !== peer || event.origin !== 'null') return
      const m = event.data
      // A dedicated port lets checks be cancelled and gives installs more
      // time than the 30 second portrait and roster request channel.
      const port = event.ports[0]
      if (m?.type === 'dsh-companions:engine' && port) {
        void engine(port, m.op, m.commit).then(
          (data) => port.postMessage(data),
          (reason) => port.postMessage({ error: reason.name === 'TimeoutError'
            ? '引擎响应超时，请重新读取当前状态。' : reason.message || '引擎请求失败，请重试。' })
        ).finally(() => port.close())
        return
      }
      if (typeof m?.request !== 'string' || m.request.length > 64) return
      const reply = (type: string, payload: object) => {
        if (!signal.aborted)
          peer.postMessage({ type: 'dsh-companions:' + type, request: m.request, ...payload }, '*')
      }
      if (m.type === 'dsh-companions:portrait') {
        async function handle(): Promise<object> {
          if (m.action === 'get' && typeof m.id === 'string' && m.id.length <= 48)
            return { image: await readPortrait(m.id, signal, portraitRevision.current) }
          if (m.action==='owner-photo' && isPartnerId(m.id))
            return { image: await readOwnerPhoto(m.id, signal) }
          if (m.action === 'state') return { state: await readState(signal) }
          if (m.action === 'session' && typeof m.id === 'string') return readSession(m.id, signal)
          if ((m.action === 'recent' || m.action === 'history') && typeof m.id === 'string' && (m.before === undefined || Number.isSafeInteger(m.before)))
            return readHistory(m.action, m.id, m.before, signal)
          if (m.action === 'mind' && typeof m.id === 'string') return readMind(m.id, signal, m.brief===true)
          if (m.action==='trial-stop') {
            trial?.abort()
            return {}
          }
          if (m.action==='trial') {
            if (trial && !trial.signal.aborted) throw Error('已有正在进行的试聊。')
            const {name,group,bio,role,prompt,audience,identity,habitsFor}=m
            const controller=trial=new AbortController()
            try {
              return await writeState('trial',{name,group,bio,role,prompt,audience,identity,
                ...(audience==='direct' && isPartnerId(habitsFor) && {habitsFor})},
                AbortSignal.any([signal,controller.signal]))
            } finally { if (trial===controller) trial=undefined }
          }
          if (m.action==='continuity') {
            const {op,id,channel,version}=m
            return writeState('continuity',{op,id,channel,version},signal)
          }
          if (m.action==='rooms') {
            const {op,id,version,name,members,relay,confirm}=m
            return writeState('rooms',{op,id,version,name,members,relay,confirm},signal)
          }
          if (m.action==='legacy') {
            const {op,id,token,name,group,withMemory,confirm}=m
            return writeState('legacy',{op,id,token,name,group,withMemory,confirm},signal)
          }
          if (m.action==='tts' && isPartnerId(m.id)) {
            const {id,op,channel,profile,profileId,version,voice,enabled,text,legacyId,expectedUpdatedAt}=m
            return writeState('tts',{id,op,channel,profile,profileId,version,voice,enabled,text,legacyId,expectedUpdatedAt},signal)
          }
          if (m.action==='bilibili' && isPartnerId(m.id)) {
            const {id,op,revision,legacyId,enabled,privateActions,autonomousActions,enabledActions}=m
            const result=await writeState('bilibili',{id,op,revision,legacyId,enabled,privateActions,autonomousActions,enabledActions},signal)
            const account=result.account as {url?:string}|undefined
            if (account?.url) {
              const {url:value,...info}=account
              const qrImage=await new Promise<string>(done=>setQr({value,done}))
              return {...result,account:{...info,qrImage}}
            }
            return result
          }
          if (m.action==='channels' && typeof m.id==='string') {
            if (['qq-history','voices','sticker-count','retry-attention','download-attention','train-attention','reset-attention'].includes(m.op)) return writeState('channels',{
              id:m.id,op:m.op,version:m.version,channel:m.channel,...(m.op==='voices' && {groupId:m.groupId}),
            },signal)
            if (m.op==='native') return writeState('channels',{
              id:m.id,op:'native',version:m.version,channel:m.channel,nativeDirect:m.nativeDirect,
            },signal)
            const {id,op,version,channel,baseUrl,token,targetId,senderId,allowDirect,mirrorDirect,mentionSender,groupReplies,
              groups,relayGroups,followGroups,respondGroups,attentionGroups,communityGroups,shareDirect,loginId}=m
            const qq=channel==='qq' && ['save','test','policy'].includes(op)?{
              allGroups:m.allGroups,facesEnabled:m.facesEnabled,groupStickersEnabled:m.groupStickersEnabled,collectStickers:m.collectStickers,replyVoiceEnabled:m.replyVoiceEnabled,
              replyVoiceGroupId:m.replyVoiceGroupId,voiceCharacter:m.voiceCharacter,
              autonomousActions:m.autonomousActions,enabledActions:m.enabledActions,qzoneVisibility:m.qzoneVisibility,
            }:{}
            if (op==='policy') return writeState('channels',{id,op,version,channel,allowDirect,mirrorDirect,mentionSender,groupReplies,
              groups,relayGroups,followGroups,respondGroups,attentionGroups,communityGroups,...qq,offline:m.offline},signal)
            let occupied:string[]|undefined
            if (op==='enable') {
              // The old plugin is optional. Only compare bot identifiers on
              // explicit activation; never forward its contact list or grants.
              const legacy=await fetch('/partner-local/v1/channels/status',{
                credentials:'same-origin',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])
              })
              if (legacy.ok && legacy.headers.get('content-type')?.includes('application/json')) {
                const status=await legacy.json() as {channels?:{platform?:string;accountId:string;enabled:boolean}[]}
                occupied=status.channels?.filter(row=>row.enabled && (row.platform??'weixin')===(channel==='wechat'?'weixin':channel))
                  .map(row=>row.accountId)
              } else if (!legacy.ok && legacy.status!==404) throw Error('暂时无法确认旧伙伴的渠道状态，请稍后重试。')
            }
            const result=await writeState('channels',{id,op,version,channel,baseUrl,token,targetId,senderId,allowDirect,mirrorDirect,mentionSender,groupReplies,
              groups,relayGroups,followGroups,respondGroups,attentionGroups,communityGroups,shareDirect,loginId,occupied,...qq},signal)
            if (op!=='qr' || typeof result.qrContent!=='string') return result
            const value=result.qrContent
            const qrImage=await new Promise<string>(done=>setQr({value,done}))
            return {loginId:result.loginId,qrImage}
          }
          if (m.action === 'journal' && typeof m.id === 'string') {
            const {id, op, date, version, text} = m
            return writeState('journal', {id, op, date, version, text}, signal)
          }
          if (m.action === 'change-mind' && typeof m.id === 'string') {
            const {id, op, version, text, kind, noteId, mood, enabled, policy, replace, lifetime: noteLifetime, sleep, wake, zone, days, letter} = m
            return writeState('mind', {id, op, version, text, kind, styleKind:m.styleKind, styleWhen:m.styleWhen, noteId, mood, enabled, policy, replace, lifetime: noteLifetime, sleep, wake, zone, days, letter, brief:m.brief===true,
              action:m.activityAction, activityVersion:m.activityVersion, minutes:m.minutes, watchId:m.watchId, subject:m.subject, modes:m.modes, qqGrant:m.qqGrant, toSession:m.toSession,
              mode:m.mode, targets:m.targets, interval:m.interval, auto:m.auto, notify:m.notify, pinned:m.pinned}, signal)
          }
          if (m.action === 'save-partner')
            return writeState(
              'save',
              {
                entry: m.entry,
                creating: m.creating === true,
                ...(m.creating === true ? { memoryMode: 'paused' } : {}),
                version: m.version,
                identity: m.identity,
                ...(m.image instanceof Blob ? { image: await encodeImage(m.image) } : {}),
                ...(m.ownerPhoto===null ? { ownerPhoto:null } :
                  m.ownerPhoto instanceof Blob ? { ownerPhoto:await encodeImage(m.ownerPhoto) } : {}),
              },
              signal
            )
          if (m.action === 'pin' || m.action === 'preferences')
            return writeState(m.action, { id: m.id, changes: m.changes }, signal)
          throw Error('未知的同伴操作。')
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
        正在读取同伴名册…
      </p>
    )
  return (
    <>
      {qr && <QRCodeSVG value={qr.value} size={228} marginSize={4} style={{display:'none'}} ref={svg=>{
        if (!svg) return
        const clone=svg.cloneNode(true) as SVGElement
        clone.removeAttribute('style')
        qr.done('data:image/svg+xml;charset=utf-8,'+encodeURIComponent(new XMLSerializer().serializeToString(clone)))
        setQr(undefined)
      }}/>}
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
      {/* The legacy hanging ornament occupies the host overlay above all iframe
          dialogs. Suppress only its closed visual controls while this panel is
          mounted. Leave announcements and the host overlay layer in place. */}
      <style>{`aside.dsh-partner-pendant:not(:has(.dsh-partner-pendant-inbox)) > :not(.dsh-partner-pendant-announcement) { visibility: hidden }`}</style>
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
          background: '#101114',
        }}
      />
    </>
  )
}
