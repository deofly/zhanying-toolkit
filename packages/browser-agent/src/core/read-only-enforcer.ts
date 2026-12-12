import { isIP } from 'node:net'
import { RE2JS } from 're2js'
import { AgentError, type AuthDetection, type BrowserAuthState } from '../contracts'

const forbiddenKey = /(?:pass(?:word|wd)|secret|cookie|auth(?:orization)?|token|credential|sessionid|apikey|privatekey|accesskey|csrf|xsrf|otp|phone|mobile|email|address|身份证|手机号|密码|验证码)/i
export function isSafeField(key: string) {
  return /^[a-zA-Z_][\w-]{0,95}$/.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key)
    && !forbiddenKey.test(key.replace(/[_-]/g, ''))
}
export function cleanText(value: string) {
  return value
    .replace(/(?:https?|wss?):\/\/\S+/gi, '[url]')
    .replace(/(?:bearer|basic)\s+\S+|(?:cookie|password|secret|token|api[-_]?key|authorization|密码|验证码)\s*[:：=]?\s*\S+/gi, '[redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-zA-Z]+|[a-zA-Z0-9_+/=-]{25,}|\b1[3-9]\d{9}\b/g, '[redacted]')
}
export function validDomain(domain: string) {
  if (typeof domain !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)
      || /(?:^|\.)(?:localhost|local|internal|lan)$/.test(domain) || isIP(domain)) return false
  return new URL('https://' + domain).hostname === domain
}
export function allowedUrl(raw: string, domains: readonly string[], websocket = false) {
  try {
    const url = new URL(raw)
    if (url.protocol !== (websocket ? 'wss:' : 'https:') || url.port || url.username || url.password ||
        !domains.includes(url.hostname) || !validDomain(url.hostname)) return false
    return true
  } catch { return false }
}
export function assertNavigation(raw: string, domains: readonly string[]) {
  if (!allowedUrl(raw, domains)) throw new AgentError('URL_DENIED')
  const url = new URL(raw)
  for (const key of url.searchParams.keys()) {
    if (forbiddenKey.test(key.replace(/[_-]/g, ''))) throw new AgentError('URL_DENIED')
  }
}
export function mayContinueRequest(request: { url: string; method: string }, domains: readonly string[]) {
  return request.method === 'GET' && allowedUrl(request.url, domains)
}
export function patternMatch(pattern: string, value: string) {
  return RE2JS.compile(pattern).matcher(value).find()
}
export interface AuthProbe {
  url: string
  text: string
  captcha: boolean
  login: boolean
  errorPage: boolean
  httpStatus?: number
}
// Require a complete login prompt or a standalone login label, not an incidental mention in help text.
function loginPrompt(text: string) {
  if (/(?:登录(?:状态)?(?:已)?(?:失效|过期)|会话(?:已)?过期)[，,。！!：:\s]*(?:请)?(?:重新)?(?:扫码|扫描二维码)?登录/u.test(text)) return true
  return text.split(/[\r\n]/).some(line =>
    /^(?:请(?:使用\S+?)?(?:重新)?(?:扫码|扫描二维码|使用短信)?登录|扫码登录|手机号登录|短信登录|二维码登录|重新登录)[。！!：:]*$/u.test(line.trim()))
}
export function classifyAuth(probe: AuthProbe, auth: AuthDetection, domains: readonly string[]): BrowserAuthState {
  if (!allowedUrl(probe.url, domains) || probe.errorPage || (probe.httpStatus !== undefined && probe.httpStatus >= 400)
      || /(?:^|\s)(?:net::)?ERR_[A-Z_]+\b/.test(probe.text)) return 'unauthenticated'
  if (probe.captcha || /滑动验证|拖动滑块|短信验证|人机验证|安全验证|verify (?:you are|you're) human/i.test(probe.text)
    || (auth.captchaTextRegex && patternMatch(auth.captchaTextRegex, probe.text))) return 'captcha_required'
  // Never accept an authenticated URL embedded in a login redirect's query or fragment.
  const url = new URL(probe.url)
  const identity = url.origin + url.pathname
  if (probe.login || auth.loginUrlPatterns.some(p => patternMatch(p, identity)) || loginPrompt(probe.text)
    || (auth.loginTextRegex && patternMatch(auth.loginTextRegex, probe.text))) return 'unauthenticated'
  return auth.authenticatedUrlPatterns.some(p => patternMatch(p, identity)) ? 'logged_in' : 'unauthenticated'
}
