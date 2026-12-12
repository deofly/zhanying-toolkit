const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm, mkdir, writeFile, access, symlink } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { allowedUrl, assertNavigation, classifyAuth, mayContinueRequest, TabQueue, checkSessionId } = require('../dist/core')
const { createBrowserAgent } = require('../dist')
const { ProfileManager } = require('../dist/core/profile-manager')
const { signed, publicKeys, recipe, dashboard } = require('./fixtures.cjs')
const { allowedDomains, authDetection } = recipe()
const auth = overrides => classifyAuth({url: dashboard, text: '', login: false, captcha: false, errorPage: false, ...overrides},authDetection,allowedDomains)
test('exact hosts, secure transport, GET only, no private networks or credentialed navigation', () => {
  assert.equal(mayContinueRequest({url:dashboard,method:'GET'},allowedDomains),true)
  for (const method of ['POST','DELETE','PUT','PATCH','OPTIONS','CONNECT','HEAD']) {
    assert.equal(mayContinueRequest({url:dashboard,method},allowedDomains),false)
  }
  for (const url of [
    'https://panel.example.test.evil.test','https://malicious.test@panel.example.test','javascript:alert(1)',
    'https://panel.example.test@evil.test','https://panel.example.test:9999','https://127.0.0.1/','http://panel.example.test',
    'data:text/html,foo','https://foo.panel.example.test/'
  ]) assert.equal(allowedUrl(url, allowedDomains),false)
  assert.throws(() => assertNavigation(dashboard + '?api_token=test',allowedDomains),/URL_DENIED/)
  assert.equal(allowedUrl('https://127.0.0.1',['127.0.0.1']),false)
})
test('challenge, login, timeout, wrong host and error pages never report authenticated', () => {
  assert.equal(auth({}),'logged_in')
  for (const data of [{ text:'Confirm identity' },{ captcha:true },{text:'短信验证码'}]) assert.equal(auth(data),'captcha_required')
  for (const data of [
    { text:'ERR_TIMED_OUT' },{ errorPage:true },{login:true},{httpStatus:500},{url:'chrome-error://chromewebdata/'},
    {url:'https://panel.example.test/login?redirect=/overview'},{url:'https://panel.example.test/?next=/overview'},
    {url:'https://outside.test/overview'}
  ]) assert.equal(auth(data),'unauthenticated')
})
test('per-session FIFO, interval, queued cancellation, active cancellation and late-result rejection', async () => {
  const queue = new TabQueue(12)
  const canceled = new AbortController()
  let doneAt = 0
  const first = queue.run(async () => {await wait(10); doneAt=performance.now();return 'first'})
  const second = queue.run(async () => {assert.fail('cancelled task was executed')},canceled.signal)
  const third = queue.run(async () => {assert(performance.now()-doneAt >= 10);return 'third'})
  canceled.abort()
  await assert.rejects(second,/aborted/i)
  assert.deepEqual(await Promise.all([first,third]),['first','third'])
  let started
  const startedPromise = new Promise(resolve => {started=resolve})
  const late = queue.run(async () => {started();await wait(10);return 'late'})
  await startedPromise
  const closing = queue.stop()
  await assert.rejects(late,/SESSION_CLOSED/)
  await closing
  await assert.rejects(queue.run(async () => {}),/SESSION_CLOSED/)
})
test('promote via rename and destroy only owned profiles, reject traversal, symlinks and collisions', async t => {
  const root = await mkdtemp(join(__dirname,'.profiles-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  for (const name of ['','..','../store','/tmp/path','a\\\\b','has.dot','nul','COM1']) assert.throws(() => checkSessionId(name),/INVALID_SESSION_ID/)
  const manager = new ProfileManager(root)
  const profiles=join(root,'profiles')
  await mkdir(profiles)
  const original=join(profiles,'draft')
  await mkdir(original)
  await assert.rejects(manager.destroy('draft'),/UNOWNED_PROFILE/)
  await writeFile(join(original,'.zhanying-owner.json'),JSON.stringify({id:'draft',platform:'site',cached:true}))
  await writeFile(join(original,'canary'),'owned')
  await mkdir(join(profiles,'existing'))
  await assert.rejects(manager.promote('draft','existing'),/PROFILE_EXISTS/)
  await manager.promote('draft','active')
  assert.equal((await manager.owner('active')).cached,true)
  await access(join(profiles,'active','canary'))
  await assert.rejects(access(original))
  if (process.platform!=='win32') {
    await symlink(join(profiles,'active'),join(profiles,'link'))
    await assert.rejects(manager.destroy('link'),/UNSAFE_PROFILE/)
  }
  await manager.destroy('active')
  assert.equal(await manager.owner('active'),undefined)
  await manager.destroy('active')
})
test('missing browser is diagnostic, no profile is cloned and unsigned recipes never launch', async t => {
  const root = await mkdtemp(join(__dirname,'.missing-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const agent = createBrowserAgent({dataRoot:root,publicKeys,minIntervalMs:1,executablePath:join(root,'missing')})
  t.after(() => agent.dispose())
  await assert.rejects(agent.ensureSession('session',{platform:'site'}),/SIGNED_RECIPE_REQUIRED/)
  await agent.loadSignedRecipe(signed())
  await assert.rejects(agent.ensureSession('session',{platform:'site',openUrl:'https://other.test'}),/URL_DENIED/)
  assert.equal((await agent.ensureSession('session',{platform:'site'})).authState,'browser_missing')
  assert.equal(await agent.getAuthState('session'),'browser_missing')
  await assert.rejects(agent.collectOnce('session','overview'),/SESSION_OFFLINE/)
})
