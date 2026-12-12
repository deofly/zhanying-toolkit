'use strict'
{
  let scheduled = false
  const changed = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      chrome.runtime.sendMessage('changed').catch(() => {})
    })
  }
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['hidden','class','src','open','aria-hidden']
  })
  document.addEventListener('visibilitychange', changed)
  window.addEventListener('pageshow', changed)
  changed()
}
