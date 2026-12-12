#!/usr/bin/env node
// Local protocol fixture. Never opens a real site.
const { WebSocketServer } = require('ws')
const { readFileSync, writeFileSync, appendFileSync, existsSync } = require('node:fs')
const { join, basename } = require('node:path')
const { encode } = require('jpeg-js')
const arg = prefix => process.argv.find(v => v.startsWith(prefix)).slice(prefix.length)
const profile = arg('--user-data-dir=')
if (arg('--remote-debugging-address=') !== '127.0.0.1' || arg('--remote-debugging-port=') !== '0') process.exit(2)
const extension = arg('--load-extension=')
const manifest = JSON.parse(readFileSync(join(extension,'manifest.json')))
if (manifest.host_permissions.includes('<all_urls>')) process.exit(3)
const portFile = join(profile,'DevToolsActivePort')
const path = '/devtools/browser/abcd-1234'
const server = new WebSocketServer({host:'127.0.0.1',port:0,path})
server.on('listening',() => writeFileSync(portFile,server.address().port + '\n' + path))
const frame = encode({width:160,height:128,data:Buffer.alloc(160*128*4,127)},62).data.toString('base64')
const pages = new Map([['active','about:blank']])
let nextTab=0
const probe=(sessionId) => join(profile,sessionId==='active'?'state':'background-state')
const state = id => existsSync(probe(id)) ? readFileSync(probe(id),'utf8') : 'live'
server.on('connection',socket=>{
  const send = message => socket.send(JSON.stringify(message))
  socket.on('message',raw=>{
    const { id,method,params,sessionId } = JSON.parse(raw)
    const emit = (method,params) => send({sessionId,method,params})
    let url = pages.get(sessionId??'active')
    appendFileSync(join(profile,'audit'),method + ' ' + (params?.requestId || '') + ' ' + (sessionId??'browser') + ' ' + (params?.targetId || params?.url || '') + '\n')
    const result = value => send({ id,result:value })
    switch(method){
      case 'Target.getTargets': return result({targetInfos:[{url,type:'page',targetId:'tab'}]})
      case 'Target.createTarget': {
        if (params.background!==true || params.url!=='about:blank') process.exit(8)
        if (state('active')==='create-failed') return send({id,error:{code:1}})
        const targetId = 'background-' + (++nextTab)
        pages.set(targetId,params.url)
        return result({targetId})
      }
      case 'Target.closeTarget': {
        pages.delete(params.targetId)
        return result({success:true})
      }
      case 'Target.attachToTarget': return result({sessionId:params.targetId==='tab'?'active':params.targetId})
      case 'Page.getFrameTree': return result({frameTree:{frame:{id:'main',loaderId:'page',url}}})
      case 'Page.navigate':{
        url = params.url
        pages.set(sessionId,url)
        if (url.endsWith('/interrupt')) {
          setTimeout(()=>{
            writeFileSync(probe('active'),'captcha')
            send({sessionId:'active',method:'Runtime.bindingCalled',params:{name:'__zhanyingChanged',payload:'changed'}})
          },50)
        }
        const req = { frameId:'main',loaderId:'page' }
        emit('Network.requestWillBeSent',{...req,type:'Document',request:{url,method:'GET'}})
        emit('Network.responseReceived',{...req,type:'Document',response:{url,status:200}})
        emit('Page.frameNavigated',{})
        emit('Fetch.requestPaused',{requestId:'read', request:{url,method:'GET'}})
        emit('Fetch.requestPaused',{requestId:'write',request:{url,method:'POST'}})
        emit('Fetch.requestPaused',{requestId:'external',request:{url:'https://external.test/other',method:'GET'}})
        const endpoint='https://panel.example.test/api/overview?token=untrusted'
        emit('Network.requestWillBeSent',{...req,type:'Fetch',requestId:'metrics',request:{url:endpoint,method:'GET'}})
        emit('Network.responseReceived',{...req,type:'Fetch',requestId:'metrics',response:{url:endpoint,status:200}})
        emit('Network.loadingFinished',{requestId:'metrics',encodedDataLength:123})
        emit('Network.webSocketCreated',{requestId:'socket',url:'wss://panel.example.test/stream'})
        emit('Network.webSocketFrameReceived',{requestId:'socket',response:{opcode:1,payloadData:JSON.stringify({count:0,messages:['one','two']})}})
        return result({loaderId:'page'})
      }
      case 'Network.getResponseBody':
        return result({body:JSON.stringify({data:{orders:8,metrics:[{amount:4}]},token:'untrusted',password:'redacted'}),base64Encoded:false})
      case 'Page.createIsolatedWorld':return result({executionContextId:20})
      case 'Runtime.evaluate': {
        if(params.contextId!==20 || !params.returnByValue) process.exit(7)
        const status = state(sessionId)
        const text = status==='ended'?'ended': 'Orders: 6 Amount: 2'
        return result({result:{ value:{
          probe:{ url,text,captcha:status==='captcha',login:status==='login',errorPage:status==='error',ready:true },
          text, pixelRatio:1, videos:[{rect:{x:20,y:0,width:160,height:128},paused:status==='paused'}],
          values:{'#units':[basename(profile)],'#location':[new URL(url).pathname]},danmaku:['two','three']
        }}})
      }
      case 'Page.captureScreenshot': return result({data:frame})
      case 'Accessibility.getFullAXTree':return result({nodes:[
        {nodeId:'1',role:{value:'document'},name:{value:'redacted'}},
        {parentId:'1',nodeId:'2',role:{value:'section'},name:{value:'private'}},
        {parentId:'1',nodeId:'3',role:{value:'textbox'},name:{value:'token'}}]})
      case 'Browser.close': result({}); return setTimeout(()=>process.exit(0),5)
      default:return result({})
    }
  })
})
