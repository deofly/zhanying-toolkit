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
