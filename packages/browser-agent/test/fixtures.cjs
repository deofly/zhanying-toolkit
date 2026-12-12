const { generateKeyPairSync, sign } = require('node:crypto')
const { canonicalRecipe } = require('../dist')

const pair = generateKeyPairSync('ed25519')
const publicKeys = { test: pair.publicKey.export({ type: 'spki', format: 'pem' }) }
const vision = { minWidth: 140, minHeight: 120, maxWidth: 840, jpegQuality: 62, diffThreshold: 4 }
const dashboard = 'https://panel.example.test/overview'
function recipe(overrides = {}) {
  return {
    recipeId: 'fixture', platform: 'site', minAgentVersion: '0.1.0', version: '1.0.0',
    host: { minIntervalMs: 10 }, allowedDomains: ['panel.example.test'],
    observation: { minSuccessRate: 0.5, vision: { ...vision } },
    authDetection: {
      loginUrlPatterns: ['/login'], authenticatedUrlPatterns: ['/overview'],
      captchaSelectors: ['#test-captcha'], captchaTextRegex: 'Confirm identity'
    },
    collectors: {
      overview: {
        strategy: 'network_and_dom_and_video',
        entryUrl: dashboard,
        networkMatchers: [
          { method: 'GET', urlPattern: '/api/overview', jsonMappings: { orders: '$.data.orders', amount: '$.data.metrics[0].amount' } },
          { method: 'WS', urlPattern: '/stream', jsonMappings: { likes: '$.count' } }
        ],
        domFallback: { metricsRegexMap: { orders: 'Orders: ([0-9]+)', amount: 'Amount: ([0-9]+)' }, selectors: { units: '#units' } },
        danmakuNetworkPattern: '/stream', danmakuJsonPath: '$.messages', danmakuDomSelectors: ['.row'],
        videoSelector: 'video', offlineTextRegex: 'ended'
      }
    },
    ...overrides
  }
}
function signed(payload = recipe()) {
  const sig = sign(null, Buffer.from(canonicalRecipe(payload)), pair.privateKey).toString('base64')
  return { ...payload, signature: { keyId: 'test', alg: 'Ed25519', sig } }
}
module.exports = { publicKeys, recipe, signed, vision, dashboard }
