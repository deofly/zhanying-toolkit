// Opt-in integration smoke. The test adapter fulfills every authorized GET from local fixtures.
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm, readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { ProfileManager, findBrowser } = require('../dist/core/profile-manager')
const { PageObserver } = require('../dist/core/observer')
const { recipe, dashboard, signed, publicKeys } = require('./fixtures.cjs')
const { verifyRecipe, agentVersion } = require('../dist')

test('native Chrome: only fixture URLs, separate profiles, passive JSON, DOM, blocked writes, video and challenge', { timeout: 60_000 }, async t=>{
  const root = await mkdtemp(join(__dirname,'.real-'))
  const manager = new ProfileManager(root)
  const executable = await findBrowser({ executablePath: process.env.BROWSER_AGENT_EXECUTABLE })
  const controller = new AbortController()
  const instances = []
  t.after(async()=>{
    controller.abort()
    for (const { observer,runtime } of instances) {
      await observer.stop().catch(()=>{})
      await runtime.close()
    }
    await rm(root,{recursive:true,force:true})
  })
  assert(executable,'Chrome or Edge is required for this optional integration test')
  const input = recipe()
  Object.assign(input.collectors.overview,{
    settleMs:250, readOnlyFilterNav:{ '7d':{ selector:'#week',label:'7 days' } }
  })
  input.collectors.overview.domFallback.selectors={units:'#units', identity:'#id'}
  const verified = verifyRecipe(signed(input),publicKeys,agentVersion)
  async function start(id){
    const runtime = await manager.launch(id,'site',verified.allowedDomains,executable,()=>{},controller.signal)
    const pending = new Map()
    const blocked = []
    let challenge = false
    const adapter = {
      listen(fn) {
        return runtime.page.listen((method,params)=>{
          if (method==='Fetch.requestPaused') pending.set(params.requestId, params.request)
          fn(method,params)
        })
      },
      call(method,params) {
        if(method==='Fetch.failRequest') blocked.push(pending.get(params.requestId)?.method)
        if(method!=='Fetch.continueRequest') return runtime.page.call(method,params)
        const request=pending.get(params.requestId)
        const {pathname}=new URL(request.url)
        const html='<!doctype html><body><h1>Orders: 6</h1><p id="units">7</p><p id="id"></p>' +
          '<video style="display:block;background:#234567;width:320px;height:180px"></video>' +
          '<div role="tablist"><span id="week" role="tab" aria-controls="weekly">7 days</span></div>' +
          '<div id="weekly" hidden role="tabpanel">Orders: 16</div>' +
          (challenge?'<b id="test-captcha">verification</b>':'') +
          '<script>if (!localStorage.getItem("test-id")) localStorage.setItem("test-id",' + JSON.stringify(id) + ');' +
          'document.querySelector("#id").textContent=localStorage.getItem("test-id");' +
          'fetch("/api/overview");fetch("/rejected",{method:"POST"}).catch(()=>{})</script></body>'
        const payload=pathname==='/api/overview'? JSON.stringify({data:{orders:12,metrics:[{amount:43}]}}) : pathname==='/overview'?html:''
        return runtime.page.call('Fetch.fulfillRequest',{
          requestId:params.requestId,responseCode:200,
          responseHeaders:[{name:'Content-Type',value:pathname==='/api/overview'?'application/json':'text/html; charset=utf-8'}],
          body:Buffer.from(payload).toString('base64')
        })
      }
    }
    const observer = new PageObserver(adapter,verified,()=>{})
    instances.push({observer,runtime})
    await observer.init()
    await observer.navigate(dashboard,controller.signal)
    await wait(220)
    const port = (await readFile(join(root,'profiles',id,'DevToolsActivePort'),'utf8')).split('\n')[0]
    const collect = params=>observer.collect(id,'overview',params,controller.signal,()=>{})
    const snapshot=await collect({wantFrame:true})
    assert.equal(snapshot.fields.identity,id)
    assert.equal(snapshot.fields.units,'7')
    assert.equal(snapshot.fields.orders,12)
    assert.equal(snapshot.sources.orders,'network')
    assert.equal(snapshot.fields.amount,43)
    assert.equal(snapshot.frameChanged,true)
    assert(snapshot.frameBase64?.length)
    assert(blocked.includes('POST'))
    assert.equal((await collect({wantFrame:true})).frameChanged,false)
    assert.equal((await collect({period:'7d'})).fields.orders,'16')
    return {port,runtime,observer,trigger:async()=>{
      challenge=true
      await observer.navigate(dashboard,controller.signal)
      await wait(100)
      assert.equal((await observer.check()).state,'captcha_required')
      await assert.rejects(collect({wantFrame:true}),/captcha_required/)
    }}
  }
  const first = await start('alpha')
  const second = await start('bravo')
  assert.notEqual(first.port,second.port)
  await first.trigger()
  assert.equal((await second.observer.check()).state,'logged_in')
  t.diagnostic('MV3 loopback connected: '+second.runtime.extensionConnected())
})

test('native Chrome SDK keeps the main tab and interrupts both tabs on a verification page', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(__dirname,'.real-'))
  const executable = await findBrowser({executablePath:process.env.BROWSER_AGENT_EXECUTABLE})
  assert(executable)
  const {createBrowserAgent} = require('../dist')
  const pages=[], blocked=[], signals=[], focused=[], guards=[], statuses=[]
  let challenge=false
  const launch=ProfileManager.prototype.launch
  function offline(page,role) {
    pages.push(page)
    const pending = new Map()
    return {
      ...page,
      listen(fn) {
        return page.listen((method,params)=>{
          if(method==='Fetch.requestPaused')pending.set(params.requestId,params.request)
          if(method==='Network.responseReceived'&&params.response.status===401)statuses.push(new URL(params.response.url).pathname)
          fn(method,params)
        })
      },
      call(method,params){
        if(method==='Fetch.disable'||method==='Fetch.enable')guards.push(method)
        if(method==='Page.bringToFront')focused.push(role)
        if(method==='Fetch.failRequest')blocked.push([role,pending.get(params.requestId)?.method])
        if(method!=='Fetch.continueRequest')return page.call(method,params)
        const request=pending.get(params.requestId)
        const pathname=new URL(request.url).pathname
        let payload=''
        if(pathname==='/overview' || pathname==='/overview/report'){
          payload='<!doctype html><body><p id="location">'+pathname+'</p>'+
            '<video style="display:block;background:#ff8000;width:320px;height:180px"></video>'+
            (challenge && role==='report'?'<b id="test-captcha">Confirm identity</b>':'')+
            '<script>fetch("/rejected",{method:"POST"}).catch(()=>{})</script></body>'
        }
        if(pathname==='/overview/sign-in')payload='<body>登录已失效，请扫码登录<canvas></canvas></body>'
        if(pathname==='/overview/expired')payload='<body><script>fetch("/api/overview/denied")</script></body>'
        if(pathname==='/overview/other')payload='<body><script>fetch("/metrics/denied")</script></body>'
        return page.call('Fetch.fulfillRequest',{
          requestId:params.requestId,responseCode:pathname.endsWith('/denied')?401:200,
          responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],
          body:Buffer.from(payload).toString('base64')
        })
      }
    }
  }
  // Apply the local request adapter before the first navigation on either target.
  t.mock.method(ProfileManager.prototype,'launch',async function(...args){
    const runtime=await launch.apply(this,args)
    return {
      ...runtime,page:offline(runtime.page,'main'),
      openBackgroundPage:async()=>offline(await runtime.openBackgroundPage(),'report')
    }
  })
  const agent=createBrowserAgent({dataRoot:root,publicKeys,executablePath:executable,minIntervalMs:1,onEvent:e=>signals.push(e)})
  t.after(async()=>{await agent.dispose();await rm(root,{recursive:true,force:true})})
  const data=recipe()
  data.collectors.overview.domFallback.selectors={location:'#location'}
  data.collectors.live=structuredClone(data.collectors.overview)
  delete data.collectors.live.entryUrl
  data.collectors.report={...data.collectors.overview,entryUrl:dashboard+'/report',refreshOnCollect:true,settleMs:150}
  for(const suffix of ['sign-in','expired','other']){
    data.collectors[suffix]={...data.collectors.overview,entryUrl:dashboard+'/'+suffix}
  }
  await agent.loadSignedRecipe(signed(data))
  const initial=await agent.ensureSession('verify',{platform:'site',openUrl:dashboard})
  assert.equal(initial.authState,'logged_in')
  const duringUpdate=guards.length
  await agent.loadSignedRecipe(signed({...data,version:'1.0.1'}))
  assert.deepEqual(guards.slice(duringUpdate),[],'hot swap must leave request interception in place')
  for(const [suffix,expected] of [['other','logged_in'],['expired','unauthenticated'],['sign-in','unauthenticated']]){
    await agent.ensureSession('verify',{platform:'site',openUrl:dashboard+'/'+suffix})
    await wait(150)
    assert.equal(await agent.getAuthState('verify'),expected)
  }
  assert.deepEqual(statuses,['/metrics/denied','/api/overview/denied'])
  assert(signals.some(s=>s.type==='session.auth_required'))
  await agent.ensureSession('verify',{platform:'site',openUrl:dashboard})
  assert.equal(await agent.getAuthState('verify'),'logged_in')
  focused.length=0
  const first=await agent.collectOnce('verify','live',{wantFrame:true})
  const report=await agent.collectOnce('verify','report',{preserveCurrentPage:true})
  const second=await agent.collectOnce('verify','live',{wantFrame:true})
  assert.equal(first.fields.location,'/overview')
  assert.equal(report.fields.location,'/overview/report')
  assert.equal(second.fields.location,'/overview')
  assert.equal(second.frameChanged,false)
  assert.equal(pages.length,2)
  assert.deepEqual(focused,[])
  assert(blocked.some(([role,method])=>role==='report'&&method==='POST'))
  assert(blocked.some(([role,method])=>role==='main'&&method==='POST'))
  assert.equal((await pages[0].call('Page.getFrameTree')).frameTree.frame.url,dashboard)
  assert.equal((await pages[0].call('Runtime.evaluate',{expression:'document.visibilityState'})).result.value,'visible')
  challenge=true
  await assert.rejects(agent.collectOnce('verify','report',{preserveCurrentPage:true}),/captcha_required/)
  assert.equal(await agent.getAuthState('verify'),'captcha_required')
  assert(focused.includes('report'))
  assert(!focused.includes('main'))
  assert(signals.some(e=>e.type==='session.captcha_required'))
  await assert.rejects(agent.collectOnce('verify','live',{wantFrame:true}),/captcha_required/)
  assert.equal((await pages[0].call('Page.getFrameTree')).frameTree.frame.url,dashboard)
  t.diagnostic('Two independent targets, one browser profile, blocked POST on both, background challenge focused')
})

test('native Chrome restores the loopback extension when the same managed profile restarts', {timeout:60_000}, async t => {
  const root = await mkdtemp(join(__dirname,'.real-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const exe = await findBrowser({executablePath:process.env.BROWSER_AGENT_EXECUTABLE})
  assert(exe)
  const manager = new ProfileManager(root)
  const connected = []
  for(const domains of [['alpha.invalid'],['bravo.invalid','charlie.invalid'],['alpha.invalid']]){
    const runtime = await manager.launch('restart','site',domains,exe,()=>{},new AbortController().signal)
    try {
      for(let i=0;i<50 && !runtime.extensionConnected();i++)await wait(100)
      connected.push(runtime.extensionConnected())
    } finally { await runtime.close() }
  }
  t.diagnostic('MV3 connected on three starts: '+connected.join(', '))
  if(connected.some(Boolean) || process.env.BROWSER_AGENT_REQUIRE_MV3==='1')
    assert.deepEqual(connected,[true,true,true])
})
