// DSH's native notice puts the producer's package name before the useful
// summary. On a phone that leaves zero pixels for the actual conversation.
// Keep its disclosure button and body intact. Only mark our own private notices.
export function readableQQNotices() {
  if(typeof document==='undefined' || !document.body || typeof MutationObserver==='undefined')return
  const style=document.createElement('style')
  style.textContent=`
    [data-disclosure-row][data-companion-qq] {
      height:auto; min-height:32px; padding-block:5px; align-items:baseline;
    }
    [data-companion-qq] [data-context-source],
    [data-companion-qq] :has(> [data-context-source]) > :not([data-context-summary]) {display:none}
    [data-companion-qq] [data-context-summary] {
      color:var(--dsw-alias-label-primary,inherit); white-space:pre-wrap;
      overflow-wrap:anywhere; line-height:1.65; min-width:0;
    }
  `
  document.head.append(style)
  const selector='[data-context-source]'
  const mark=(source:Element)=>{
    if(source.textContent!=='plugin:@lemoncat7/dsh-companions')return
    const summary=source.parentElement?.querySelector('[data-context-summary]')?.textContent
    const row=source.closest('[data-disclosure-row]')
    if(row && summary && /^(?:QQ (?:私聊|群) · 已送达|同伴留言 · |持续关注 · )/u.test(summary))row.setAttribute('data-companion-qq','')
  }
  const scan=(root:Element)=>{
    if(root.matches(selector))mark(root)
    else if(root.childElementCount)root.querySelectorAll(selector).forEach(mark)
  }
  const observer=new MutationObserver(records=>{
    for(const record of records)for(const node of record.addedNodes)
      if(node instanceof HTMLElement)scan(node)
  })
  scan(document.body)
  observer.observe(document.body,{childList:true,subtree:true})
  return ()=>{
    observer.disconnect()
    style.remove()
    document.querySelectorAll('[data-companion-qq]').forEach(row=>row.removeAttribute('data-companion-qq'))
  }
}
