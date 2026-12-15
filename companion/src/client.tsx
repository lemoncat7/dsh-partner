import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { registerMainPanel } from '../../src/main-panel-compat.js'
import { activatePluginWorkspace, observePluginWorkspace } from '../../src/workspace-ownership.js'
import { nativeChat, type ChatIdentity } from './native-chat.js'
import { readableQQNotices } from './qq-notice.js'
import { registerMentions } from './mentions.js'

declare const PLUGIN_ID: string
declare const DISPLAY_NAME: string
declare const PANEL_CHUNK: string
declare const require: { async(path: string): Promise<unknown> }

type PanelProps = { openChat: (identity: ChatIdentity, signal: AbortSignal) => Promise<void> }
type PanelModule = { CompanionsPanel: (props: PanelProps) => JSX.Element }
let panelModule: Promise<PanelModule> | undefined

function loadPanel(): Promise<PanelModule> {
  return panelModule ??= require.async(PANEL_CHUNK).then(value => {
    const module = value as Partial<PanelModule>
    if (typeof module?.CompanionsPanel !== 'function') throw new Error('界面模块加载失败')
    return { CompanionsPanel: module.CompanionsPanel }
  }).catch(error => {
    panelModule = undefined
    throw error
  })
}

function Panel(props: PanelProps): JSX.Element {
  const [loaded, setLoaded] = useState<PanelModule>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let mounted = true
    void loadPanel().then(
      value => { if (mounted) setLoaded(value) },
      () => { if (mounted) setFailed(true) },
    )
    return () => { mounted = false }
  }, [retry])

  if (loaded) return <loaded.CompanionsPanel {...props} />
  if (failed) return <p role="alert" style={{ padding: 20 }}>
    {DISPLAY_NAME}加载失败。<button type="button" onClick={() => { setFailed(false); setRetry(value => value + 1) }}>重试</button>
  </p>
  return <p role="status" style={{ padding: 20 }}>正在加载{DISPLAY_NAME}…</p>
}

export const inject = ['slots', 'layout', 'uiWorkspace']

export function apply(ctx: Context): void {
  ctx.inject?.(['inputTriggers'], scoped => {
    scoped.effect(() => registerMentions(scoped))
  })
  let dispose: (() => void) | undefined
  const legacyLayout = typeof (ctx.layout as { selectPanel?: unknown }).selectPanel !== 'function'

  const close = () => {
    const remove = dispose
    dispose = undefined
    remove?.()
  }
  const openChat = nativeChat(ctx, close)
  const open = () => {
    if (dispose) { close(); return }
    activatePluginWorkspace(PLUGIN_ID)
    dispose = registerMainPanel(ctx, PLUGIN_ID, -3, () => <Panel openChat={openChat} />, close)
  }

  ctx.effect(() => {
    const releaseNotices = readableQQNotices()
    const stop = observePluginWorkspace(PLUGIN_ID, close)
    return () => { releaseNotices?.(); stop(); close() }
  })
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'companions', order: -119,
  }, ({ wide }) => <button
    type="button"
    title={DISPLAY_NAME}
    aria-label={DISPLAY_NAME}
    onClick={event => {
      const opening = dispose === undefined
      const drawer = event.currentTarget.closest('[data-shortcut-modal="sidebar"][aria-modal="true"]')
      open()
      if (opening && legacyLayout && drawer) ctx.layout.toggleSidebar()
    }}
    style={{
      display: 'flex', alignItems: 'center', gap: 9, justifyContent: wide ? 'flex-start' : 'center',
      minHeight: 36, width: '100%', padding: wide ? '0 9px' : 0,
      background: 'transparent', color: 'inherit', border: 0, borderRadius: 8, cursor: 'pointer',
    }}
  >
    <span aria-hidden="true" style={{ width: 9, height: 9, rotate: '45deg', border: '1px solid currentColor', flex: '0 0 auto' }} />
    {wide && <span>{DISPLAY_NAME}</span>}
  </button>))
}
