import { RE2JS } from 're2js'
import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import {
  AgentError, type Collector, type Fields, type NormalizedCollectionResult, type ReadOnlySandboxScript
} from '../contracts'
import { cleanText, isSafeField, patternMatch } from './read-only-enforcer'
import { pathParts } from './recipe-engine'

function jsonValue(payload: unknown, path: string) {
  let value = payload
  for (const part of pathParts(path)) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}
function scalar(value: unknown) {
  if (typeof value === 'string' && value.trim()) return cleanText(value.trim().slice(0, 4096))
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  return null
}
export function projectNetwork(collector: Collector, path: string, method: 'GET' | 'WS', data: unknown) {
  const fields: Fields = Object.create(null)
  for (const matcher of collector.networkMatchers ?? []) {
    if (matcher.method !== method || !patternMatch(matcher.urlPattern, path)) continue
    for (const [key, jsonPath] of Object.entries(matcher.jsonMappings)) {
      const value = scalar(jsonValue(data, jsonPath))
      if (value !== null) fields[key] = value
    }
  }
  const danmaku: string[] = []
  if (collector.danmakuNetworkPattern && patternMatch(collector.danmakuNetworkPattern, path)) {
    const source = collector.danmakuJsonPath ? jsonValue(data, collector.danmakuJsonPath) : data
    for (const text of Array.isArray(source) ? source.slice(-512) : [source]) {
      if (typeof text === 'string' && text.trim()) danmaku.push(cleanText(text.slice(0, 1024)))
    }
  }
  return { fields, danmaku }
}
export function summarizeKeys(data: unknown, keys: string[] = [], prefix = '', depth = 0): string[] {
  if (!data || typeof data !== 'object' || depth >= 8) return keys
  if (Array.isArray(data)) return summarizeKeys(data[0], keys, prefix + '[]', depth + 1)
  for (const [key, nested] of Object.entries(data)) {
    if (keys.length >= 128) break
    if (!isSafeField(key) || /\d{6,}|[\w-]{40,}/.test(key)) continue
    const name = prefix ? prefix + '.' + key : key
    keys.push(name)
    summarizeKeys(nested, keys, name, depth + 1)
  }
  return keys
}

let quickJS: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined
/** An independent WebAssembly VM receives serialized plain text only. No host objects or function bridges. */
export async function runScript(script: ReadOnlySandboxScript, selected: Record<string, string[]>, fields: Fields) {
  if (!script.enabled || !script.outputFields?.length || !Number.isInteger(script.maxExecutionMs)
    || script.maxExecutionMs < 1 || script.maxExecutionMs > 800 || !/^[a-zA-Z_]\w*$/.test(script.entry)) {
    throw new AgentError('SCRIPT_BUDGET_DENIED')
  }
  const vm = await (quickJS ??= newQuickJSWASMModuleFromVariant(variant))
  const input = Object.fromEntries((script.selectors ?? []).map(name => [name, (selected[name] ?? []).map(cleanText)]))
  const program = [
    '"use strict";',
    'const table = JSON.parse(' + JSON.stringify(JSON.stringify(input)) + ');',
    'const reader=Object.freeze({',
    '  fields: Object.freeze(' + JSON.stringify(fields) + '),',
    '  querySelectorAll: selector => Object.freeze((Object.hasOwn(table,selector)?table[selector]:[]).map(textContent=>Object.freeze({textContent}))),',
    '  querySelector: selector => reader.querySelectorAll(selector)[0] ?? null',
    '});',
    script.code,
    'JSON.stringify(' + script.entry + '(reader))'
  ].join('\n')
  const deadline = performance.now() + script.maxExecutionMs
  const result: Fields = Object.create(null)
  try {
    const json = vm.evalCode(program, {
      shouldInterrupt: () => performance.now() >= deadline,
      memoryLimitBytes: 16 * 1024 * 1024,
      maxStackSizeBytes: 512 * 1024
    })
    if (typeof json !== 'string' || json.length > 64 * 1024 || performance.now() >= deadline) throw Error()
    const output = JSON.parse(json)
    for (const key of script.outputFields) {
      if (isSafeField(key) && Object.hasOwn(output, key)) result[key] = scalar(output[key])
    }
  } catch { throw new AgentError('SANDBOX_REJECTED') }
  return result
}
export interface DomData {
  text: string
  values: Record<string, string[]>
  accessibility?: string
}
export async function extract(collector: Collector, network: Fields, dom: DomData,
  minSuccessRate: number, script?: ReadOnlySandboxScript) {
  const fields: Fields = Object.create(null)
  const sources: NormalizedCollectionResult['sources'] = Object.create(null)
  const put = (key: string, value: unknown, source: typeof sources[string]) => {
    if (fields[key] != null || !isSafeField(key)) return
    fields[key] = scalar(value)
    if (fields[key] !== null) sources[key] = source
  }
  for (const [key, value] of Object.entries(network)) put(key, value, 'network')
  for (const [key, selector] of Object.entries(collector.domFallback?.selectors ?? {})) {
    put(key, dom.values[selector]?.[0], 'dom')
  }
  const regexes = Object.entries(collector.domFallback?.metricsRegexMap ?? {})
  for (const [key, source] of regexes) {
    if (fields[key] != null) continue
    const pattern = RE2JS.compile(source)
    for (const text of [dom.text, dom.accessibility]) {
      if (!text) continue
      const match = pattern.matcher(text)
      if (!match.find()) continue
      put(key, match.group(match.groupCount() ? 1 : 0), text === dom.text ? 'dom' : 'accessibility')
      if (fields[key] != null) break
    }
  }
  if (script?.enabled) {
    for (const [key, value] of Object.entries(await runScript(script, dom.values, fields))) put(key, value, 'sandbox')
  }
  const expected = new Set(collector.expectedFields ?? [
    ...(collector.networkMatchers ?? []).flatMap(m => Object.keys(m.jsonMappings)),
    ...Object.keys(collector.domFallback?.selectors ?? {}), ...regexes.map(([key]) => key),
    ...(script?.enabled ? script.outputFields ?? [] : [])
  ])
  const missingFields = [...expected].filter(key => fields[key] == null)
  for (const key of missingFields) fields[key] = null
  const successRate = expected.size ? (expected.size - missingFields.length) / expected.size : 1
  return {
    fields,
    sources,
    diagnostics: { missingFields, successRate, ...(successRate < minSuccessRate ? { code: 'FIELD_EXTRACTION_LOW' } : {}) }
  }
}
