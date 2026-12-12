const test = require('node:test')
const assert = require('node:assert/strict')
const { createBrowserAgent, canonicalRecipe, validateRecipe, verifyRecipe, agentVersion } = require('../dist')
const { extract, projectNetwork, runScript, summarizeKeys } = require('../dist/core/extraction')
const { publicKeys, recipe, signed } = require('./fixtures.cjs')
const script = {
  enabled: true, entry: 'readFields', maxExecutionMs: 120, selectors: ['#test'], outputFields: ['result'],
  code: 'function readFields(reader) { return { result: Number(reader.querySelector("#test").textContent) + reader.fields.count, secret: "private" } }'
}
test('Ed25519 binds the complete payload including scripts and host policy', () => {
  const p = recipe({ readOnlySandboxScript: script })
  const valid = signed(p)
  const pinned = verifyRecipe(valid, publicKeys, agentVersion)
  assert(Object.isFrozen(pinned.collectors.overview))
  assert.equal(canonicalRecipe(Object.fromEntries(Object.entries(valid).reverse())), canonicalRecipe(p))
  for (const invalid of [
    p, { ...valid, platform: 'other' }, { ...valid, host: { minIntervalMs: 11 } },
    { ...valid, readOnlySandboxScript: { ...script, code: script.code + ' ' } },
    { ...valid, signature: { ...valid.signature, alg: 'none' } },
    { ...valid, signature: { ...valid.signature, keyId: 'unknown' } },
    { ...valid, signature: { ...valid.signature, sig: valid.signature.sig + '=' } }
  ]) assert.throws(() => verifyRecipe(invalid, publicKeys, agentVersion), /SIGNATURE/)
  assert.throws(() => verifyRecipe(signed(recipe({minAgentVersion:'24.0.0'})), publicKeys, agentVersion), /UPGRADE_REQUIRED/)
})
test('invalid recipes fail closed, including missing business policy', () => {
  const missing = recipe()
  delete missing.observation
  assert.throws(() => validateRecipe(missing), /HEALTH_POLICY_REQUIRED/)
  assert.throws(() => validateRecipe(recipe({ observation: { minSuccessRate: 0 } })), /VISION_POLICY_REQUIRED/)
  assert.throws(() => validateRecipe(recipe({readOnlySandboxScript: {...script,maxExecutionMs:801}})), /SCRIPT_BUDGET_DENIED/)
  assert.throws(() => validateRecipe(recipe({allowedDomains:['*.example.test']})))
  const bad = recipe()
  bad.collectors.overview.networkMatchers[0].method = 'POST'
  assert.throws(() => validateRecipe(bad))
  for (const mapping of ['$.token', '$.x.api_key', '$.constructor', '$.passwd', '$.mobile', '$.__proto__']) {
    const p = recipe()
    p.collectors.overview.networkMatchers[0].jsonMappings.key = mapping
    assert.throws(() => validateRecipe(p), /PRIVATE_FIELD_DENIED/)
  }
})
test('agent pins host keys, emits rejection diagnostics and refuses downgrade and version conflicts', async () => {
  const events = []
  const pins = { ...publicKeys }
  const agent = createBrowserAgent({ dataRoot: __dirname, minIntervalMs: 1, publicKeys: pins, onEvent: e => events.push(e) })
  delete pins.test
  await assert.rejects(agent.loadSignedRecipe(recipe()), /SIGNATURE_REQUIRED/)
  assert.equal(events[0].type, 'recipe.rejected')
  assert.deepEqual(await agent.loadSignedRecipe(signed()), { ok: true, version: '1.0.0' })
  await agent.loadSignedRecipe(signed())
  await assert.rejects(agent.loadSignedRecipe(signed(recipe({ version: '0.9.9' }))), /DOWNGRADE/)
  await assert.rejects(agent.loadSignedRecipe(signed(recipe({ host: { minIntervalMs: 5 } }))), /CONFLICT/)
  await agent.loadSignedRecipe(signed(recipe({ version: '1.0.1' })))
  await agent.dispose()
  await assert.rejects(agent.loadSignedRecipe(signed()), /AGENT_CLOSED/)
})
test('WASM compartment only receives approved text. Host network, cookies, events and process are inaccessible', async () => {
  const output = await runScript(script, { '#test': ['4'], other: ['private'] }, { count: 3 })
  assert.deepEqual({...output}, { result: 7 })
  for (const attempt of [
    'fetch("https://outside.example")', 'document.cookie="write"', 'reader.querySelector("#test").click()',
    'reader.querySelector("#test").submit()', 'reader.querySelector("#test").dispatchEvent({})',
    'location.href="https://outside.example"', 'localStorage.setItem("key","x")', 'new XMLHttpRequest()',
    'new WebSocket("wss://outside.example")', 'process.exit()', 'reader.fields.count=42', 'while (true) {}'
  ]) {
    const code = 'function readFields(reader){' + attempt + '; return {result:1}}'
    await assert.rejects(runScript({...script,code,maxExecutionMs:30},{'#test':['4']},{count:3}), /SANDBOX_REJECTED/)
  }
})
test('network has priority, 0 is known, AX fallback, missing fields stay null, credentials never returned', async () => {
  const c = recipe().collectors.overview
  const data = { data: { orders: 0, metrics: [{ amount: 8 }], password: 'redacted' }, token: 'redacted' }
  const network = projectNetwork(c,'/api/overview','GET',data)
  assert.deepEqual({...network.fields}, { orders:0, amount:8 })
  assert(!JSON.stringify(summarizeKeys(data)).includes('password'))
  const result = await extract(c,{orders:0},{ text:'Orders: 4', values:{'#units':['123']},accessibility:'Amount: 56' },0.5)
  assert.deepEqual({...result.fields},{orders:0,units:'123',amount:'56',likes:null})
  assert.deepEqual({...result.sources},{orders:'network',units:'dom',amount:'accessibility'})
  assert.equal(result.diagnostics.successRate,0.75)
  const missing = await extract(c,{},{text:'',values:{}},0.5)
  assert.equal(missing.diagnostics.code,'FIELD_EXTRACTION_LOW')
  assert.equal(missing.diagnostics.successRate,0)
  const exact = await extract(c,{likes:0,orders:0},{text:'',values:{}},0.5)
  assert.equal(exact.diagnostics.code,undefined)
})
