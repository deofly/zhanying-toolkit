'use strict'
importScripts('bridge.js')
let socket
let pending = false
function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return
  socket = new WebSocket(bridge.endpoint, bridge.protocol)
  socket.onopen = () => {
    chrome.action.setBadgeText({ text: 'RO' })
    chrome.action.setBadgeBackgroundColor({ color: '#186454' })
    if (pending) notify()
  }
  socket.onclose = () => chrome.action.setBadgeText({ text: '' })
}
function notify() {
  connect()
  if (socket.readyState === WebSocket.OPEN) {
    pending = false
    socket.send('changed')
  } else pending = true
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message === 'changed' && sender.id === chrome.runtime.id && sender.frameId === 0 && sender.tab) notify()
})
chrome.webRequest.onCompleted.addListener(notify, {urls: bridge.hosts, types: ['main_frame','xmlhttprequest','websocket']})
chrome.tabs.onActivated.addListener(notify)
chrome.action.onClicked.addListener(notify)
connect()
