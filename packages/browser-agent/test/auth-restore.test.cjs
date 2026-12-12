const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { classifyAuth, findBrowser } = require('../dist/core')
const { PassiveNetwork } = require('../dist/core/network')
const { createBrowserAgent, validateRecipe } = require('../dist')
const { dashboard, recipe, signed, publicKeys } = require('./fixtures.cjs')

test('expired login text and custom sign-in prompts cannot report an authenticated dashboard', () => {
  const { allowedDomains, authDetection } = recipe()
  const probe = text => classifyAuth({url:dashboard,text,login:false,captcha:false,errorPage:false},authDetection,allowedDomains)
  for(const prompt of ['登录已失效，请扫码登录','扫码登录','登录状态已过期，请重新登录','请使用手机扫码登录','短信登录','欢迎使用\n二维码登录']){
    assert.equal(probe(prompt),'unauthenticated',prompt)
  }
  assert.equal(probe('帮助中心：如何扫码登录？'), 'logged_in')
  assert.equal(probe('顾客留言：扫码登录成功了吗？'), 'logged_in')
  assert.equal(probe('请扫码登录\n人机验证'), 'captcha_required')
  authDetection.loginTextRegex = 'Please sign in again'
  assert.equal(probe('Please sign in again to continue.'),'unauthenticated')
  authDetection.loginTextRegex = '[broken'
  assert.throws(()=>validateRecipe(recipe({authDetection})),/INVALID_PATTERN/)
})

test('only signed business GETs invalidate auth. Unrelated responses and unattributed frames do not affect it',async()=>{
  const events=[], reads=[]
  const page={
    async call(method,p){
      if (method==='Page.getFrameTree') return {frameTree:{frame:{id:'main'}}}
      if (method==='Network.getResponseBody'){
        reads.push(p.requestId)
        return {base64Encoded:false,body:JSON.stringify({data:{orders:0},secret:'local-fixture'})}
      }
      return {}
    }
  }
  const network=new PassiveNetwork(page,recipe(),()=>assert.fail('unexpected request error'),v=>events.push(v))
  await network.init()
  await network.arm()
  let sequence=0
  const request=(url,status,type='Fetch',frameId='main',method='GET')=>{
    const tracking={frameId,loaderId:'active',type,requestId:String(sequence++)}
    network.handle('Network.requestWillBeSent',{...tracking,request:{url,method}})
    network.handle('Network.responseReceived',{...tracking,response:{url,status}})
    network.handle('Network.loadingFinished',{...tracking,encodedDataLength:55})
  }
  const endpoint='https://panel.example.test/api/overview'
  request(dashboard,200,'Document')
  request(endpoint,200)
  assert.equal((await network.take('overview')).fields.orders,0)
  assert(!JSON.stringify(network.sample()).includes('secret'))
  request('https://external.example.test/api/overview',401)
  request('https://panel.example.test/analytics',401)
  request(endpoint,401,'Fetch','subframe')
  request(endpoint,401,'XHR','main','POST')
  request(endpoint,401,'Image')
  assert.deepEqual(events,[])
  assert.equal(network.authorizationExpired,false)
  request(endpoint,401,'XHR')
  assert.equal(network.authorizationExpired,true)
  assert.deepEqual(events,[true])
  assert.deepEqual(network.sample(),[])
  await network.manual()
  request('https://panel.example.test/analytics',200)
  assert.equal(network.authorizationExpired,true)
  request(endpoint,200)
  assert.equal(network.authorizationExpired,false)
  assert.deepEqual(events,[true,false])
  await network.arm()
  request(endpoint,401)
  assert.equal(network.authorizationExpired,true)
  request(dashboard,200,'Document')
  assert.equal(network.authorizationExpired,false)
  assert.equal(reads.length,1,'suspended traffic must never have its body read')
})

test('an installed managed browser restores an offline profile after restart without invoking the installer',
  {skip:process.platform==='win32'}, async t=>{
    const root=await mkdtemp(join(tmpdir(),'managed-offline-'))
    let installed=false, downloads=0
    const protocol=join(__dirname,'protocol-browser.cjs')
    const options={
      dataRoot:root,publicKeys,minIntervalMs:1,executablePath:join(root,'missing-browser'),
      resolveCachedBrowser:async()=>installed?protocol:undefined,
      resolveBundledBrowser:async()=>{downloads++;installed=true;return protocol}
    }
    const first=createBrowserAgent(options), second=createBrowserAgent(options)
    t.after(async()=>{await first.dispose();await second.dispose();await rm(root,{recursive:true,force:true})})
    assert.equal(await first.getAuthState('project'),'browser_missing')
    assert.equal(downloads,0)
    await first.loadSignedRecipe(signed())
    const opened=await first.ensureSession('project',{platform:'site',openUrl:dashboard})
    assert.equal(opened.authState,'logged_in')
    await first.dispose()
    assert.equal(await second.getAuthState('project'),'offline_cached')
    await second.loadSignedRecipe(signed())
    assert.equal((await second.ensureSession('project',{platform:'site',openUrl:dashboard})).authState,'logged_in')
    assert.equal(downloads,1)
    assert.equal(await findBrowser({...options,executablePath:root}),protocol,'a directory is not a browser')
    assert.equal(await findBrowser({...options,executablePath:process.execPath}),process.execPath)
  })
