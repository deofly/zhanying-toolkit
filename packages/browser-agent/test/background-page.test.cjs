const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm, writeFile, readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { createBrowserAgent, browserAgentCapabilities } = require('../dist')
const { recipe, signed, publicKeys, dashboard } = require('./fixtures.cjs')

const opts = {skip:process.platform==='win32', timeout:10_000}
const protect = { preserveCurrentPage:true }
function config(version = '1.0.0') {
  const data = recipe({version})
  data.collectors.overview.domFallback.selectors.location = '#location'
  data.collectors.live = structuredClone(data.collectors.overview)
  delete data.collectors.live.entryUrl
  data.collectors.report = {
    ...data.collectors.overview, entryUrl: dashboard + '/report', refreshOnCollect:true,
    periodUrls:{'7d':dashboard+'/week'}
  }
  data.collectors.interrupt = {...data.collectors.report,entryUrl:dashboard+'/interrupt',settleMs:4000}
  return data
}
async function fixture(t) {
  const root = await mkdtemp(join(__dirname,'.background-'))
  const id = 'watch'
  const events = []
  const plugin = createBrowserAgent({
    dataRoot:root, publicKeys, minIntervalMs:1, executablePath:join(__dirname,'protocol-browser.cjs'),
    onEvent:e=>events.push(e)
  })
  t.after(async () => { await plugin.dispose(); await rm(root,{recursive:true,force:true}) })
  await plugin.loadSignedRecipe(signed(config()))
  const session = await plugin.ensureSession(id,{platform:'site',openUrl:dashboard})
  assert.equal(session.authState,'logged_in')
  const files = join(root,'profiles',id)
  return {
    plugin,id,events,
    collect:(key,params,signal)=>plugin.collectOnce(id,key,params,signal),
    audit:()=>readFile(join(files,'audit'),'utf8'),
    state:(value,background = false)=>writeFile(join(files,background?'background-state':'state'),value)
  }
}

test('protected collection is opt-in and the public capability is immutable', async () => {
  assert.equal(require('../dist/sdk').browserAgentCapabilities,browserAgentCapabilities)
  assert.equal(browserAgentCapabilities.preserveCurrentPage,true)
  assert(Object.isFrozen(browserAgentCapabilities))
  assert.equal((await import('../dist/index.mjs')).browserAgentCapabilities,browserAgentCapabilities)
})

test('signed reports reuse one guarded secondary target without changing the main video or frame history',opts,async t=>{
  const f = await fixture(t)
  const first=await f.collect('live',{wantFrame:true,...protect})
  const report=await f.collect('report',protect)
  const week=await f.collect('report',{period:'7d',...protect})
  const last=await f.collect('live',{wantFrame:true})
  assert.equal(first.fields.location,'/overview')
  assert.equal(report.fields.location,'/overview/report')
  assert.equal(week.fields.location,'/overview/week')
  assert.equal(last.fields.location,first.fields.location)
  assert.equal(last.frameChanged,false)
  assert.deepEqual(last.newDanmaku,[])
  const audit=await f.audit()
  assert.equal(audit.match(/Target.createTarget/g).length,1)
  assert.equal(audit.match(/Page.navigate  active/g).length,1)
  assert.equal(audit.match(/Page.navigate  background-1/g).length,2)
  assert(audit.indexOf('Fetch.enable  background-1') < audit.indexOf('Page.navigate  background-1'))
  assert.match(audit,/Fetch.failRequest write background-1/)
  assert.match(audit,/Fetch.failRequest external background-1/)
  assert(!audit.includes('Page.bringToFront'))
  await f.plugin.loadSignedRecipe(signed(config('1.0.1')))
  assert.match(await f.audit(),/Target.closeTarget  browser background-1/)
  assert.equal((await f.collect('report',protect)).version,'1.0.1')
  await f.plugin.closeSession(f.id)
  assert.match(await f.audit(),/Target.closeTarget  browser background-2/)
})

test('old callers still use the main page, but failed protected requests never fall back to it',opts,async t=>{
  const f=await fixture(t)
  await f.state('create-failed')
  await assert.rejects(f.collect('report',protect),/CDP_REQUEST_FAILED/)
  await assert.rejects(f.collect('report',{preserveCurrentPage:'yes'}),/INVALID_PARAMETERS/)
  await assert.rejects(f.collect('report',{...protect,period:'30d'}),/PERIOD_UNSUPPORTED/)
  assert.equal((await f.collect('live')).fields.location,'/overview')
  assert.equal((await f.collect('report')).fields.location,'/overview/report')
  assert.equal((await f.collect('live')).fields.location,'/overview/report')
})

test('a secondary challenge pauses main collection and focus stays on the page requiring human verification',opts,async t=>{
  const f=await fixture(t)
  await f.state('captcha',true)
  await assert.rejects(f.collect('report',protect),/captcha_required/)
  await assert.rejects(f.collect('live',{wantFrame:true}),/captcha_required/)
  await f.plugin.focusWindow(f.id)
  await f.plugin.loadSignedRecipe(signed(config('1.0.1')))
  assert.equal(await f.plugin.getAuthState(f.id),'captcha_required')
  await assert.rejects(f.collect('live'),/captcha_required/)
  assert(f.events.some(e=>e.type==='session.captcha_required'))
  const audit=await f.audit()
  assert.match(audit,/Page.bringToFront  background-1/)
  assert(!audit.includes('Page.bringToFront  active'))
  assert(!audit.includes('Page.captureScreenshot'))
  await f.state('live',true)
  assert.equal(await f.plugin.getAuthState(f.id),'logged_in')
  assert.equal((await f.collect('live')).fields.location,'/overview')
  await f.state('login',true)
  await assert.rejects(f.collect('live'),/unauthenticated/)
  assert(f.events.some(e=>e.type==='session.auth_required'))
})

test('primary verification interrupts an in-flight secondary read before its settle delay completes',opts,async t=>{
  const f=await fixture(t)
  const start=Date.now()
  await assert.rejects(f.collect('interrupt',protect))
  assert(Date.now()-start<3000)
  assert.equal(await f.plugin.getAuthState(f.id),'captcha_required')
  assert.match(await f.audit(),/Page.bringToFront  active/)
  assert(!((await f.audit()).includes('Page.bringToFront  background')))
})

test('protected watchers honor suspension, and closing a queued session prevents late results',opts,async t=>{
  const f=await fixture(t)
  const received=[]
  let notify
  const initial=new Promise(resolve=>{notify=resolve})
  const watcher=await f.plugin.startWatcher(f.id,{...protect,collectorKey:'report',intervalMs:1000},event=>{
    received.push(event)
    notify()
  })
  await initial
  assert.equal(received[0].result.fields.location,'/overview/report')
  await f.state('captcha',true)
  await f.plugin.getAuthState(f.id)
  assert.equal(received.at(-1).type,'paused')
  watcher.stop()
  await f.state('live',true)
  await f.plugin.getAuthState(f.id)
  const blocked=f.collect('interrupt',protect)
  const queued=f.collect('report',protect)
  const results=Promise.allSettled([blocked,queued])
  await delay(20)
  await f.plugin.dispose()
  assert((await results).every(r=>r.status==='rejected'))
  assert.match(await f.audit(),/Target.closeTarget  browser background-1/)
})

test('same-domain policy changes retain Fetch protection and clear projections; MCP reads can preserve the main tab', opts, async t => {
  const {createMcpHandler}=require('../dist/mcp')
  const f=await fixture(t)
  assert((await f.plugin.networkCaptureSample(f.id)).length)
  const before=(await f.audit()).length
  const next=config('1.0.1')
  next.collectors.report.networkMatchers[0].jsonMappings={updatedOrders:'$.data.orders'}
  await f.plugin.loadSignedRecipe(signed(next))
  assert.deepEqual(await f.plugin.networkCaptureSample(f.id),[])
  const api=createMcpHandler(f.plugin,{sessionId:f.id,authorize:()=>true})
  const reply=await api.request({jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'browser_collect_structured',arguments:{collectorKey:'report',preserveCurrentPage:true}
  }})
  assert.equal(JSON.parse(reply.result.content[0].text).fields.updatedOrders,8)
  assert.equal((await f.collect('live')).fields.location,'/overview')
  const samples=await f.plugin.networkCaptureSample(f.id)
  assert(samples.some(s=>s.keys.includes('data.orders')))
  assert(!JSON.stringify(samples).match(/https:|untrusted|password|token|redacted/))
  assert(!((await f.audit()).slice(before).includes('Fetch.disable  active')))
  api.close()
})
