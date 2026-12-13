'use strict'
{
  let frame
  let scheduled = false
  const send = () => {
    scheduled = false
    frame = undefined
    chrome.runtime.sendMessage('changed').catch(() => {})
  }
  const changed = () => {
    if (document.hidden && frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
      scheduled = false
    }
    if (scheduled) return
    scheduled = true
    if (document.hidden) queueMicrotask(send)
    else frame = requestAnimationFrame(send)
  }
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['hidden','class','style','src','open','aria-hidden']
  })
  document.addEventListener('visibilitychange', changed)
  window.addEventListener('pageshow', changed)
  changed()
}
