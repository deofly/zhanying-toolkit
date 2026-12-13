const test = require('node:test')
const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { runInNewContext } = require('node:vm')
const { setImmediate: tick } = require('node:timers/promises')
const { installChangeSignal } = require('../dist/core/dom')
const { PageObserver } = require('../dist/core/observer')
const { recipe, dashboard } = require('./fixtures.cjs')

// Simulate a document that stops painting with a frame callback still queued.
for (const source of ['isolated world', 'extension']) {
  test(source + ' can signal a verification change before a hidden tab repaints', async () => {
    let script, changed
    const sent = [], frames = new Map(), events = new Map()
    const target = { addEventListener: (name, callback) => events.set(name, callback) }
    const env = {
      document: { ...target, documentElement: {}, hidden: false, visibilityState: 'visible' },
      window: { ...target }, location: new URL(dashboard),
      MutationObserver: class {
        constructor(callback) { changed = callback }
        observe() {}
        disconnect() {}
      },
      requestAnimationFrame: f => { const id = frames.size + 1; frames.set(id,f); return id },
      cancelAnimationFrame: id => frames.delete(id),
      queueMicrotask, AbortController,
      __zhanyingChanged: marker => sent.push(marker),
      chrome: { runtime: { sendMessage: async marker => sent.push(marker) } }
    }
    env.window.top = env.window
    if (source === 'extension') script = await readFile(join(__dirname, '../dist/extension/content-observer.js'), 'utf8')
    else await installChangeSignal({
      async call(method, params) {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') script = params.source
        return {}
      }
    }, recipe().allowedDomains)
    runInNewContext(script, env)
    changed()
    changed()
    assert.equal(frames.size, 1)
    env.document.hidden = true
    env.document.visibilityState = 'hidden'
    events.get('visibilitychange')?.()
    await tick()
    sent.length = 0
    changed()
    await tick()
    assert.deepEqual(sent, ['changed'])
    assert.equal(frames.size, 0)
    env.document.hidden = false
    env.document.visibilityState = 'visible'
    changed()
    changed()
    assert.equal(frames.size, 1)
  })
}

test('a change while an earlier check is in flight triggers one trailing check', async t => {
  const hold = Promise.withResolvers()
  const started = Promise.withResolvers()
  let signal, reads = 0
  const calls = []
  const page = {
    listen(fn) { signal = () => fn('Runtime.bindingCalled',{name:'__zhanyingChanged',payload:'changed'}); return ()=>{} },
    async call(method) {
      if (method === 'Page.getFrameTree') return {frameTree:{frame:{id:'main',url:dashboard}}}
      if (method === 'Page.createIsolatedWorld') return {executionContextId:1}
      if (method === 'Runtime.evaluate') {
        const number=++reads
        if (number === 2) {started.resolve(); await hold.promise}
        return {result:{value:{probe:{url:dashboard,captcha:number>2,login:false,ready:true,text:'',errorPage:false}}}}
      }
      return {}
    }
  }
  const observer = new PageObserver(page, recipe(), ()=>{}, (_,state) => calls.push(state))
  t.after(async()=>{hold.resolve();await observer.stop()})
  assert.equal((await observer.check()).state,'logged_in')
  signal()
  await started.promise
  signal()
  signal()
  hold.resolve()
  await tick()
  assert.deepEqual(calls,['captcha_required'])
  assert.equal(reads,3)
})

if (process.platform !== 'win32') test('only the generated extension rotates on same-profile restart and stale host grants are removed', async t => {
  const { mkdtemp, readdir, writeFile, rm } = require('node:fs/promises')
  const { ProfileManager } = require('../dist/core/profile-manager')
  const root = await mkdtemp(join(__dirname, '.refresh-'))
  const manager = new ProfileManager(root)
  const profile = join(root,'profiles','same')
  const extension = join(profile,'.zhanying-observer')
  const generations = new Set()
  t.after(() => rm(root,{recursive:true,force:true}))
  for (const hosts of [['one.example.test'],['two.example.test','three.example.test'],['four.example.test']]) {
    const runtime = await manager.launch('same','site',hosts,join(__dirname,'protocol-browser.cjs'),()=>{},new AbortController().signal)
    try {
      const folders = await readdir(extension)
      assert.equal(folders.length,1)
      assert(!generations.has(folders[0]))
      generations.add(folders[0])
      const manifest=JSON.parse(await readFile(join(extension,folders[0],'manifest.json'),'utf8'))
      assert.deepEqual(manifest.host_permissions,hosts.map(host=>'https://'+host+'/*'))
      assert.deepEqual(manifest.content_scripts[0].matches,manifest.host_permissions)
      if (generations.size === 1) await writeFile(join(profile,'preference'),'keep')
      else assert.equal(await readFile(join(profile,'preference'),'utf8'),'keep')
    } finally { await runtime.close() }
    assert.deepEqual(await readdir(extension),[])
  }
})
