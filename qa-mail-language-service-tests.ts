// Offline contract suite for mail-language-service.ts.
// Only in-memory stores, synthetic Response-shaped objects and injected fetch.
// No real Keychain, Storage, network or native UI is touched.
import { AbortController, Script, fetch } from 'scripting'
import type { Response } from 'scripting'
import {
  CLOUD_LANGUAGE_PRESETS,
  LanguageConfigStore,
  LanguageServiceError,
  requestCloudLanguage,
  validateCloudLanguageConfig,
} from './mail-language-service'
import type { CloudLanguageConfig } from './mail-language-service'

const SECRET_KEY = 'sk_OFFLINE_CLOUD_LANGUAGE_NOT_A_REAL_KEY'
const ENDPOINT = 'https://api.example.com/v1/chat/completions'
const checks: string[] = []
let injectedCalls = 0

function check(value: unknown, label: string): void {
  if (!value) throw new Error('failed: ' + label)
  checks.push(label)
}

async function rejects(action: () => Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await action()
  } catch (error) {
    check(error instanceof LanguageServiceError && error.code === code, label)
    check(!String(error).includes(SECRET_KEY) && !String(error).includes('SERVER_SECRET'), 'redacted: ' + label)
    return
  }
  throw new Error('expected rejection: ' + label)
}

function rejectsSync(action: () => unknown, code: string, label: string): void {
  try {
    action()
  } catch (error) {
    check(error instanceof LanguageServiceError && error.code === code, label)
    check(!String(error).includes(SECRET_KEY), 'redacted: ' + label)
    return
  }
  throw new Error('expected rejection: ' + label)
}

function config(overrides: Partial<CloudLanguageConfig> = {}): CloudLanguageConfig {
  return { endpoint: ENDPOINT, model: 'gpt-4o-mini', apiKey: SECRET_KEY, ...overrides }
}

type FakeResponseOptions = {
  status?: number
  url?: string
  contentType?: string | null
  chunks?: Uint8Array[]
  declaredLength?: string | null
  expectedLength?: number
  redirected?: boolean
  onCancel?: () => void
  onRead?: (count: number) => void
}

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

function successBody(content: string, finish: unknown = 'stop'): unknown {
  return { choices: [{ message: { content, refusal: null }, finish_reason: finish }] }
}

function fakeResponse(options: FakeResponseOptions = {}): { response: Response; reads: () => number; cancelled: () => boolean } {
  const chunks = options.chunks ?? [jsonBytes(successBody('ok'))]
  let index = 0
  let readCount = 0
  let isCancelled = false
  const headerMap = new Map<string, string | null>([
    ['content-type', options.contentType === undefined ? 'application/json; charset=utf-8' : options.contentType],
    ['content-length', options.declaredLength === undefined ? null : options.declaredLength],
  ])
  const body = {
    getReader: () => ({
      read: async () => {
        readCount++
        options.onRead?.(readCount)
        if (index < chunks.length) return { done: false, value: chunks[index++] }
        return { done: true, value: undefined }
      },
      cancel: async () => { isCancelled = true; options.onCancel?.() },
      releaseLock: () => {},
    }),
  }
  const response = {
    status: options.status ?? 200,
    ok: (options.status ?? 200) >= 200 && (options.status ?? 200) < 300,
    url: options.url === undefined ? ENDPOINT : options.url,
    redirected: options.redirected === true,
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    body,
    expectedContentLength: options.expectedLength,
  } as unknown as Response
  return { response, reads: () => readCount, cancelled: () => isCancelled }
}

type FetchRecord = { url: string; init: any; redirectCancelled: boolean }

function fakeFetch(make: () => Response | Promise<Response>): { fetcher: typeof fetch; calls: FetchRecord[] } {
  const calls: FetchRecord[] = []
  const fetcher = (async (url: string, init: any) => {
    injectedCalls++
    const redirectCancelled = await init.handleRedirect({} as any) === null
    calls.push({ url: String(url), init, redirectCancelled })
    return make()
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

function memoryStore(initial: string | null = null) {
  let raw = initial
  let writes = 0
  let removes = 0
  const io = {
    read: () => raw,
    write: (next: string) => { raw = next; writes++; return true },
    remove: () => { raw = null; removes++; return true },
  }
  return {
    io,
    raw: () => raw,
    setRaw: (next: string | null) => { raw = next },
    writes: () => writes,
    removes: () => removes,
  }
}

async function main(): Promise<void> {
  /* ---------------- presets ---------------- */
  check(CLOUD_LANGUAGE_PRESETS.length === 4, 'four presets')
  check(CLOUD_LANGUAGE_PRESETS.map(item => item.id).join(',') === 'openai,deepseek,openrouter,custom', 'preset ids and order')
  check(CLOUD_LANGUAGE_PRESETS[0].endpoint === 'https://api.openai.com/v1/chat/completions' && CLOUD_LANGUAGE_PRESETS[0].model === 'gpt-4o-mini', 'openai preset exact')
  check(CLOUD_LANGUAGE_PRESETS[1].endpoint === 'https://api.deepseek.com/chat/completions' && CLOUD_LANGUAGE_PRESETS[1].model === 'deepseek-chat', 'deepseek preset exact')
  check(CLOUD_LANGUAGE_PRESETS[2].endpoint === 'https://openrouter.ai/api/v1/chat/completions' && CLOUD_LANGUAGE_PRESETS[2].model === 'openai/gpt-4o-mini', 'openrouter preset exact')
  check(CLOUD_LANGUAGE_PRESETS[3].endpoint === '' && CLOUD_LANGUAGE_PRESETS[3].model === '', 'custom preset is blank')
  for (const preset of CLOUD_LANGUAGE_PRESETS) {
    if (preset.id !== 'custom') check(validateCloudLanguageConfig({ ...preset, apiKey: SECRET_KEY }).endpoint === preset.endpoint, `preset ${preset.id} passes validation`)
  }

  /* ---------------- endpoint validation ---------------- */
  const normalized = validateCloudLanguageConfig(config({ endpoint: 'https://API.Example.com:443/v1/chat/completions' }))
  check(normalized.endpoint === 'https://api.example.com/v1/chat/completions', 'canonical lowercase host and explicit 443 removed')
  check(validateCloudLanguageConfig(config({ endpoint: 'https://192.168.1.10/chat/completions' })).endpoint === 'https://192.168.1.10/chat/completions', 'custom IPv4 host accepted')
  check(validateCloudLanguageConfig(config({ model: '  openai/gpt-4o-mini  ', apiKey: '  ' + SECRET_KEY + '  ' })).model === 'openai/gpt-4o-mini', 'model and key outer whitespace trimmed')

  for (const [label, endpoint] of [
    ['plain http', 'http://api.example.com/chat/completions'],
    ['uppercase scheme', 'HTTPS://api.example.com/chat/completions'],
    ['credentials', 'https://user:pass@api.example.com/chat/completions'],
    ['query', 'https://api.example.com/chat/completions?x=1'],
    ['hash', 'https://api.example.com/chat/completions#x'],
    ['percent ambiguity', 'https://api.example.com/%76/chat/completions'],
    ['backslash', 'https://api.example.com\\v1/chat/completions'],
    ['space', 'https://api.example.com/v1/chat completions'],
    ['non-443 port', 'https://api.example.com:8443/chat/completions'],
    ['trailing slash', 'https://api.example.com/chat/completions/'],
    ['wrong suffix', 'https://api.example.com/chat/completion'],
    ['double slash path', 'https://api.example.com//chat/completions'],
    ['dot segment', 'https://api.example.com/v1/../chat/completions'],
    ['trailing dot host', 'https://api.example.com./chat/completions'],
    ['empty host', 'https:///chat/completions'],
    ['newline', 'https://api.example.com/chat/completions\n'],
  ] as Array<[string, string]>) {
    rejectsSync(() => validateCloudLanguageConfig(config({ endpoint })), 'config', `endpoint rejects ${label}`)
  }

  rejectsSync(() => validateCloudLanguageConfig(config({ model: '' })), 'config', 'empty model rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ model: 'x'.repeat(161) })), 'config', 'model over 160 rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ model: 'gpt 4o' })), 'config', 'model whitespace rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ apiKey: '' })), 'config', 'empty key rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ apiKey: '   ' })), 'config', 'whitespace key rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ apiKey: 'a b' })), 'config', 'inner whitespace key rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ apiKey: 'x'.repeat(4097) })), 'config', 'key over 4096 rejected')
  rejectsSync(() => validateCloudLanguageConfig(config({ apiKey: 'key\nvalue' })), 'config', 'control key rejected')
  rejectsSync(() => validateCloudLanguageConfig(null as unknown as CloudLanguageConfig), 'config', 'null config rejected')

  /* ---------------- store: round trip, carry, fail-closed ---------------- */
  const memory = memoryStore()
  const store = new LanguageConfigStore(memory.io)
  check(store.load() === null, 'empty store loads null')
  store.save(config())
  check(memory.writes() === 1, 'save performs one write')
  const loaded = store.load()
  check(loaded?.endpoint === ENDPOINT && loaded.model === 'gpt-4o-mini' && loaded.apiKey === SECRET_KEY, 'round trip preserves all fields')
  const record = JSON.parse(memory.raw() as string)
  check(record.version === 1 && Object.keys(record).length === 4, 'single version=1 JSON record with exactly four fields')
  const writesBeforePrepare = memory.writes(), rawBeforePrepare = memory.raw()
  const prepared = store.prepare(config({ apiKey: '', model: 'verification-model' }))
  check(prepared.apiKey === SECRET_KEY && prepared.model === 'verification-model', 'read-only prepare resolves the same-endpoint retained key for a probe')
  check(memory.writes() === writesBeforePrepare && memory.raw() === rawBeforePrepare, 'prepare never writes or alters the existing config before online validation')
  rejectsSync(() => store.prepare(config({ endpoint: 'https://other.example.com/v1/chat/completions', apiKey: '' })), 'config', 'read-only prepare never carries a key to another endpoint')
  check(memory.writes() === writesBeforePrepare, 'failed preparation makes no write')

  store.save(config({ apiKey: '   ' }))
  check(store.load()?.apiKey === SECRET_KEY, 'blank key reuses saved key for the exact same endpoint')
  store.save(config({ apiKey: '', model: 'deepseek-chat' }))
  check(store.load()?.model === 'deepseek-chat' && store.load()?.apiKey === SECRET_KEY, 'blank key carry is independent of model')
  rejectsSync(() => store.save(config({ endpoint: 'https://other.example.com/v1/chat/completions', apiKey: '' })), 'config', 'blank key never carries to a new host')
  rejectsSync(() => store.save(config({ endpoint: 'https://api.example.com/v2/chat/completions', apiKey: '' })), 'config', 'blank key never carries to a new path')
  check(store.load()?.endpoint === ENDPOINT, 'rejected carry leaves the saved record unchanged')

  const beforeMalformed = memory.raw()
  memory.setRaw('{"version":2,"endpoint":"https://evil.example.com/chat/completions"}')
  rejectsSync(() => store.load(), 'storage', 'malformed record fails closed with a storage error')
  const writesBeforeCorrupt = memory.writes()
  rejectsSync(() => store.save(config()), 'storage', 'explicit save does not overwrite a corrupt existing record')
  check(memory.writes() === writesBeforeCorrupt, 'corrupt store does not write even with a new key')
  memory.setRaw('{"version":1,"endpoint":"http://api.example.com/chat/completions","model":"m","apiKey":"k"}')
  rejectsSync(() => store.load(), 'storage', 'record with invalid endpoint fails closed')
  check(memory.raw() === '{"version":1,"endpoint":"http://api.example.com/chat/completions","model":"m","apiKey":"k"}', 'malformed read never overwrites the record')
  memory.setRaw(beforeMalformed)

  const badWrite = memoryStore()
  const badWriteStore = new LanguageConfigStore({
    read: badWrite.io.read,
    write: () => false,
    remove: badWrite.io.remove,
  })
  rejectsSync(() => badWriteStore.save(config()), 'storage', 'false write result rejected')

  const mismatched = memoryStore()
  const mismatchedStore = new LanguageConfigStore({
    read: () => '{"version":1,"endpoint":"https://api.example.com/v1/chat/completions","model":"other","apiKey":"different"}',
    write: () => true,
    remove: () => true,
  })
  rejectsSync(() => mismatchedStore.save(config()), 'storage', 'readback mismatch rejected')

  const staleRemove = memoryStore()
  const staleStore = new LanguageConfigStore({
    read: staleRemove.io.read,
    write: staleRemove.io.write,
    remove: () => true,
  })
  staleStore.save(config())
  rejectsSync(() => staleStore.clear(), 'storage', 'clear rejects when readback is still present')
  check(staleStore.load() !== null, 'failed clear leaves the record intact')

  const clearStore = memoryStore()
  const cleanStore = new LanguageConfigStore(clearStore.io)
  cleanStore.save(config())
  cleanStore.clear()
  check(cleanStore.load() === null && clearStore.removes() === 1, 'clear removes and verifies null readback')

  const unknownStore = new LanguageConfigStore({ read: () => undefined as unknown as string | null, write: () => true, remove: () => true })
  rejectsSync(() => unknownStore.load(), 'storage', 'undefined injected storage is not silently treated as missing')
  let forbiddenWrite = false
  const inaccessibleStore = new LanguageConfigStore({ read: () => { throw new Error('SERVER_SECRET') }, write: () => { forbiddenWrite = true; return true }, remove: () => false })
  rejectsSync(() => inaccessibleStore.save(config()), 'storage', 'unreadable native record cannot be replaced with a fresh key')
  check(!forbiddenWrite, 'unreadable record save performs no write')

  /* ---------------- request: success contract ---------------- */
  const { fetcher, calls } = fakeFetch(() => fakeResponse().response)
  const result = await requestCloudLanguage(config(), 'system prompt', 'user prompt', { fetcher })
  check(result === 'ok', 'returns first choice content')
  check(calls.length === 1 && injectedCalls === 1, 'one request, no retry')
  const call = calls[0]
  check(call.url === ENDPOINT, 'POSTs exactly the normalized endpoint')
  check(call.init.method === 'POST', 'uses POST')
  check(call.init.headers.Authorization === `Bearer ${SECRET_KEY}`, 'bearer key header')
  check(call.init.headers['Content-Type'] === 'application/json' && call.init.headers.Accept === 'application/json', 'JSON request and accept headers')
  check(call.init.timeout === 75, 'native timeout is 75 seconds')
  check(call.init.signal && typeof call.init.signal.aborted === 'boolean', 'abort signal is connected')
  check(call.redirectCancelled, 'redirect handler returns null')
  const payload = JSON.parse(call.init.body)
  check(payload.model === 'gpt-4o-mini' && payload.temperature === 0.2 && payload.stream === false && payload.max_tokens === 6000, 'exact generation parameters')
  check(payload.messages.length === 2 && payload.messages[0].role === 'system' && payload.messages[0].content === 'system prompt', 'system message first')
  check(payload.messages[1].role === 'user' && payload.messages[1].content === 'user prompt', 'user message second')

  // A fake transport deliberately ignores AbortSignal. The explicit cancellation
  // race must settle without waiting for the 80-second wall-clock deadline.
  const stalledController = new AbortController()
  const neverFetch = (async () => new Promise<Response>(() => {})) as unknown as typeof fetch
  const stalledRequest = requestCloudLanguage(config(), 's', 'u', { fetcher: neverFetch, signal: stalledController.signal })
  stalledController.abort()
  await rejects(() => stalledRequest, 'cancelled', 'external abort settles even a transport ignoring the signal')

  const stalledBodyController = new AbortController()
  let stalledReaderCancelled = false
  const stalledBodyResponse = fakeResponse().response as any
  stalledBodyResponse.body = { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => { stalledReaderCancelled = true }, releaseLock: () => {} }) }
  const stalledBodyFetch = fakeFetch(() => stalledBodyResponse)
  const stalledBodyRequest = requestCloudLanguage(config(), 's', 'u', { fetcher: stalledBodyFetch.fetcher, signal: stalledBodyController.signal })
  for (let turn = 0; turn < 12; turn++) await Promise.resolve()
  stalledBodyController.abort()
  await rejects(() => stalledBodyRequest, 'cancelled', 'external abort settles a body reader ignoring native abort')
  check(stalledReaderCancelled, 'stalled reader is cancelled after explicit abort race')

  /* ---------------- request: byte-safe decode ---------------- */
  const unicodeContent = '你好，世界。多字节边界不应被拆坏。'
  const unicodeBytes = jsonBytes(successBody(unicodeContent))
  const splitAt = unicodeBytes.indexOf(0xe4) + 1
  const split = fakeFetch(() => fakeResponse({ chunks: [unicodeBytes.slice(0, splitAt), unicodeBytes.slice(splitAt)] }).response)
  check(await requestCloudLanguage(config(), 's', 'u', { fetcher: split.fetcher }) === unicodeContent, 'multibyte content survives a chunk split and decodes once')

  /* ---------------- request: response rejections ---------------- */
  const rejectCases: Array<[string, FakeResponseOptions, string]> = [
    ['finish length', { chunks: [jsonBytes(successBody('partial', 'length'))] }, 'response'],
    ['finish tool_calls', { chunks: [jsonBytes(successBody('partial', 'tool_calls'))] }, 'response'],
    ['finish content_filter', { chunks: [jsonBytes(successBody('partial', 'content_filter'))] }, 'response'],
    ['message tool_calls with stop', { chunks: [jsonBytes({ choices: [{ message: { content: 'text', tool_calls: [] }, finish_reason: 'stop' }] })] }, 'response'],
    ['message function_call with stop', { chunks: [jsonBytes({ choices: [{ message: { content: 'text', function_call: {} }, finish_reason: 'stop' }] })] }, 'response'],
    ['message refusal', { chunks: [jsonBytes({ choices: [{ message: { content: 'no', refusal: 'refused' }, finish_reason: 'stop' }] })] }, 'response'],
    ['top-level error', { chunks: [jsonBytes({ error: { message: 'SERVER_SECRET' } })] }, 'response'],
    ['empty choices', { chunks: [jsonBytes({ choices: [] })] }, 'response'],
    ['empty content', { chunks: [jsonBytes(successBody('   '))] }, 'response'],
    ['non-string content', { chunks: [jsonBytes({ choices: [{ message: { content: 7 }, finish_reason: 'stop' }] })] }, 'response'],
    ['malformed JSON', { chunks: [new TextEncoder().encode('{SERVER_SECRET')] }, 'response'],
    ['wrong content type', { contentType: 'text/plain' }, 'response'],
    ['missing content type', { contentType: null }, 'response'],
    ['declared too large', { declaredLength: String(256 * 1024 + 1) }, 'response'],
    ['invalid declared length', { declaredLength: '12x' }, 'response'],
    ['expected length too large', { expectedLength: 256 * 1024 + 1 }, 'response'],
  ]
  for (const [label, options, code] of rejectCases) {
    const fake = fakeFetch(() => fakeResponse(options).response)
    await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: fake.fetcher }), code, `rejects ${label}`)
    check(fake.calls.length === 1, `no retry after ${label}`)
  }

  const tooLarge = fakeFetch(() => fakeResponse({ chunks: [new Uint8Array(256 * 1024 + 1)] }).response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: tooLarge.fetcher }), 'response', 'rejects stream over 256 KiB')

  for (const [status, code] of [[401, 'auth'], [403, 'permission'], [429, 'rate'], [500, 'http'], [404, 'http']] as Array<[number, string]>) {
    const fake = fakeFetch(() => fakeResponse({ status, chunks: [jsonBytes({ error: 'SERVER_SECRET' })] }).response)
    await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: fake.fetcher }), code, `HTTP ${status} maps to ${code}`)
  }

  const redirect = fakeFetch(() => fakeResponse({ status: 302 }).response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: redirect.fetcher }), 'redirect', 'redirect status rejected')
  const flagged = fakeFetch(() => fakeResponse({ url: 'https://evil.example.com/chat/completions', redirected: true }).response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: flagged.fetcher }), 'redirect', 'redirected flag rejected')
  const wrongUrl = fakeFetch(() => fakeResponse({ url: 'https://evil.example.com/v1/chat/completions' }).response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: wrongUrl.fetcher }), 'endpoint', 'mismatched response URL rejected')
  const emptyUrl = fakeFetch(() => fakeResponse({ url: '' }).response)
  check(await requestCloudLanguage(config(), 's', 'u', { fetcher: emptyUrl.fetcher }) === 'ok', 'empty response URL skips exact comparison')
  const unknownLength = fakeFetch(() => fakeResponse({ expectedLength: -1 }).response)
  check(await requestCloudLanguage(config(), 's', 'u', { fetcher: unknownLength.fetcher }) === 'ok', 'unknown expectedContentLength -1 is ignored')
  const sameUrl = fakeFetch(() => fakeResponse({ url: 'https://API.example.com:443/v1/chat/completions' }).response)
  check(await requestCloudLanguage(config(), 's', 'u', { fetcher: sameUrl.fetcher }) === 'ok', 'response URL accepts the normalized equivalent')

  /* ---------------- request: cancellation and guards ---------------- */
  const beforeFetch = fakeFetch(() => fakeResponse().response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: beforeFetch.fetcher, current: () => false }), 'cancelled', 'current false before fetch cancels')
  check(beforeFetch.calls.length === 0, 'cancelled before fetch performs no HTTP call')
  const throwingCurrent = fakeFetch(() => fakeResponse().response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: throwingCurrent.fetcher, current: () => { throw new Error('NATIVE_DETAIL') } }), 'cancelled', 'current exception maps to cancelled')
  check(throwingCurrent.calls.length === 0, 'current exception performs no HTTP call')

  let reads = 0
  const duringRead = fakeResponse({ onRead: () => { reads++ } })
  const cancelDuring = fakeFetch(() => duringRead.response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: cancelDuring.fetcher, current: () => reads === 0 }), 'cancelled', 'current false after a read cancels')
  check(duringRead.cancelled() && duringRead.reads() === 1, 'cancellation stops reads and cancels the reader once')

  const oversized = fakeResponse({ chunks: [new Uint8Array(256 * 1024 + 1)] })
  const oversizedFetch = fakeFetch(() => oversized.response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: oversizedFetch.fetcher }), 'response', 'oversize stream cancels')
  check(oversized.cancelled(), 'oversize stream reader is cancelled')

  const preAborted = new AbortController()
  preAborted.abort()
  const preAbortedFetch = fakeFetch(() => fakeResponse().response)
  await rejects(() => requestCloudLanguage(config(), 's', 'u', { fetcher: preAbortedFetch.fetcher, signal: preAborted.signal }), 'cancelled', 'pre-aborted external signal cancels before fetch')
  check(preAbortedFetch.calls.length === 0, 'pre-aborted signal performs no HTTP call')

  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  let sawAbort = false
  const abortable = fakeFetch(async () => {
    await gate
    return fakeResponse().response
  })
  const external = new AbortController()
  const pending = requestCloudLanguage(config(), 's', 'u', { fetcher: abortable.fetcher, signal: external.signal })
  await new Promise<void>(resolve => setTimeout(resolve, 5))
  external.abort()
  check(abortable.calls[0]?.init.signal.aborted === true, 'external abort aborts the connected controller')
  sawAbort = abortable.calls[0]?.init.signal.aborted === true
  release?.()
  await rejects(() => pending, 'cancelled', 'external abort rejects as cancelled')
  check(sawAbort, 'external abort observed on the request signal')

  const noCall = fakeFetch(() => fakeResponse().response)
  await rejects(() => requestCloudLanguage(config({ endpoint: 'http://bad/chat/completions' }), 's', 'u', { fetcher: noCall.fetcher }), 'config', 'invalid config rejected before fetch')
  check(noCall.calls.length === 0, 'invalid config performs no HTTP call')
  await rejects(() => requestCloudLanguage(config(), 's', '', { fetcher: noCall.fetcher }), 'config', 'empty user prompt rejected before fetch')
  check(noCall.calls.length === 0, 'empty user prompt performs no HTTP call')

  Script.exit({
    suite: 'cloud-language-offline',
    passed: checks.length,
    checks,
    injectedHttpCalls: injectedCalls,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
    note: 'Fake Response streams and in-memory stores only. The 80 s wall-clock timeout was not waited out; cancellation, connection and reader disposal were exercised instead.',
  })
}

main().catch(error => Script.exit({
  suite: 'cloud-language-offline',
  passed: checks.length,
  failed: error instanceof Error ? error.message : String(error),
  stack: error instanceof Error ? error.stack : undefined,
  checks,
  injectedHttpCalls: injectedCalls,
  networkRequests: 0,
  keychainAccesses: 0,
  persistentStorageAccesses: 0,
}))
