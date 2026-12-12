const test = require('node:test')
const assert = require('node:assert/strict')
const { createMcpHandler } = require('../dist/mcp')

const msg = (id, method, params) => ({id,method,jsonrpc:'2.0',params})
const call = (id,name,args) => msg(id,'tools/call',{name,arguments:args})
test('MCP exposes only five scoped reads and rejects session substitution or arbitrary tool arguments', async () => {
  const calls=[]
  const agent={
    async getAuthState(id){calls.push(id);return 'logged_in'},
    async collectOnce(id,key,params){
      calls.push(id)
      return { collectorKey:key, frameBase64:'AAAA', fields:{ n:1 }, requested:params.wantFrame }
    }
  }
  const api = createMcpHandler(agent,{sessionId:'fixed',authorize:()=>true})
  const init = await api.request(msg(1,'initialize',{protocolVersion:'2025-03-26'}))
  assert.equal(init.result.protocolVersion,'2025-03-26')
  const list = (await api.request(msg(2,'tools/list'))).result.tools
  assert.equal(list.length,5)
  assert(list.every(t=>t.annotations.readOnlyHint))
  const status=await api.request(call(3,'browser_session_status'))
  assert.equal(JSON.parse(status.result.content[0].text).authState,'logged_in')
  for(const [name,args] of [
    ['browser_session_status',{sessionId:'other'}],['browser_collect_structured',{collectorKey:'view',url:'https://outside.test'}],
    ['browser_capture_video_roi',{collectorKey:'view',period:'invalid'}],['browser_execute_js',{}]
  ]) assert.equal((await api.request(call(4,name,args))).error.code,-32602)
  const structured=await api.request(call(5,'browser_collect_structured',{collectorKey:'view'}))
  assert(!JSON.stringify(structured).includes('AAAA'))
  const image=await api.request(call(6,'browser_capture_video_roi',{collectorKey:'view'}))
  assert.deepEqual(image.result.content[1],{type:'image',mimeType:'image/jpeg',data:'AAAA'})
  assert.deepEqual(calls,['fixed','fixed','fixed'])
  api.close()
})
test('MCP discards output on revoked scope and canceled calls',async()=>{
  let authorized=true
  const api=createMcpHandler({async networkCaptureSample(){authorized=false;return ['hidden']}},{sessionId:'s',authorize:()=>authorized})
  const revoked=await api.request(call(1,'browser_network_capture_sample'))
  assert.equal(revoked.result.isError,true)
  assert(!JSON.stringify(revoked).includes('hidden'))
  let enter
  const started=new Promise(resolve=>{enter=resolve})
  const other=createMcpHandler({
    async collectOnce(_id,_key,_params,signal){
      enter()
      return new Promise(resolve=>signal.addEventListener('abort',()=>resolve({fields:{status:'late'}})))
    }
  },{sessionId:'s',authorize:()=>true})
  const result=other.request(call(2,'browser_collect_structured',{collectorKey:'view'}))
  await started
  await other.request(msg(undefined,'notifications/cancelled',{requestId:2}))
  const cancelled=await result
  assert(cancelled.result.isError)
  assert(!JSON.stringify(cancelled).includes('late'))
  other.close()
})

test('MCP host can require a protected background page and invalid preserve flags are rejected', async () => {
  const calls=[]
  const api=createMcpHandler({ async collectOnce(_id,_key,params){calls.push(params);return {fields:{}}} },
    {sessionId:'session',preserveCurrentPage:true,authorize:()=>true})
  const args={collectorKey:'report',preserveCurrentPage:false}
  await api.request(call(1,'browser_collect_structured',args))
  await api.request(call(2,'browser_capture_video_roi',args))
  assert.deepEqual(calls.map(p=>p.preserveCurrentPage),[true,true])
  const bad=await api.request(call(3,'browser_collect_structured',{...args,preserveCurrentPage:'true'}))
  assert.equal(bad.error.code,-32602)
  assert.equal(calls.length,2)
  api.close()
})
