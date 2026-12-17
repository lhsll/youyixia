// Offline QA suite for mail-language-assistant.ts.
// Injected Assistant port, fake stream readers and in-memory selection stores only.
// No real Keychain, network, Assistant account, model call or mail text is touched.
import { AbortController, Script } from 'scripting'
import type { AbortSignal } from 'scripting'
import {
  LanguageAISelectionStore,
  ScriptingLanguageError,
  normalizeLanguageAISelection,
  requestScriptingLanguage,
  resolveScriptingLanguageModel,
  suggestScriptingLanguageModel,
  verifyLanguageAI,
} from './mail-language-assistant'
import type {
  LanguageAISelection,
  LanguageAssistantPort,
  ScriptingLanguageConfig,
} from './mail-language-assistant'

const CONFIG: ScriptingLanguageConfig = { kind: 'scripting', providerID: 'acct-a', modelId: 'text-a' }
const ACCOUNT_B: ScriptingLanguageConfig = { kind: 'scripting', providerID: 'acct-b', modelId: 'text-b' }
const SYSTEM = 'SYSTEM_EXACT'
const USER = 'USER_EXACT'
const checks: string[] = []
let injectedProviderCalls = 0
let injectedStreamCalls = 0

function check(value: unknown, label: string): void {
  if (!value) throw new Error('failed: ' + label)
  checks.push(label)
}

function assertSanitized(error: unknown, code: string, label: string, secrets: string[]): void {
  if (!(error instanceof ScriptingLanguageError)) {
    throw new Error(label + ': expected ScriptingLanguageError, got ' + String(error))
  }
  check(error.code === code, label + ' -> ' + code + ' (got ' + error.code + ')')
  check(typeof error.message === 'string' && error.message.length > 0, label + ' has a fixed message')
  const text = String(error)
  for (const secret of secrets) check(!text.includes(secret), label + ' redacts ' + secret)
}

function rejectsSync(action: () => unknown, code: string, label: string, secrets: string[] = []): void {
  try {
    action()
  } catch (error) {
    assertSanitized(error, code, label, secrets)
    return
  }
  throw new Error('expected rejection: ' + label)
}

async function rejectsAsync(action: () => Promise<unknown>, code: string, label: string, secrets: string[] = []): Promise<void> {
  try {
    await action()
  } catch (error) {
    assertSanitized(error, code, label, secrets)
    return
  }
  throw new Error('expected rejection: ' + label)
}

async function rejectsFast(
  action: () => Promise<unknown>,
  code: string,
  label: string,
  secrets: string[] = [],
  limitMs = 2000,
): Promise<void> {
  const started = Date.now()
  await rejectsAsync(action, code, label, secrets)
  const elapsed = Date.now() - started
  check(elapsed <= limitMs, label + ' settles in ' + elapsed + 'ms (limit ' + limitMs + 'ms)')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function tick(): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, 0))
}

async function waitFor(predicate: () => boolean, label: string, limitMs = 1000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > limitMs) throw new Error('timed out waiting for: ' + label)
    await tick()
  }
}

/* ------------------------------------------------------------------ */
/* Fake Assistant port and streams                                    */
/* ------------------------------------------------------------------ */

function provider(
  providerID: string,
  modelId: string,
  models: Record<string, unknown>,
  name = providerID,
): Assistant.ProviderInfo {
  return { providerID, name, provider: { name }, modelId, models } as unknown as Assistant.ProviderInfo
}

function defaultProviders(): Assistant.ProviderInfo[] {
  return [
    provider('acct-a', 'text-a', { 'text-a': { imageOnly: false }, 'image-a': { imageOnly: true } }),
    provider('acct-b', 'text-b', { 'text-b': {} }),
  ]
}

type ReadStep = { done: boolean; value?: unknown }
type StreamPlan = {
  chunks?: unknown[]
  read?: (readNumber: number) => ReadStep | Promise<ReadStep>
  cancelThrows?: boolean
}

function fakeStream(plan: StreamPlan = {}) {
  const chunks = plan.chunks ?? []
  const stats = { reads: 0, cancels: 0, releases: 0, readers: 0 }
  let index = 0
  const reader = {
    read: () => {
      stats.reads++
      if (plan.read) return Promise.resolve(plan.read(stats.reads))
      if (index < chunks.length) return Promise.resolve({ done: false, value: chunks[index++] })
      return Promise.resolve({ done: true, value: undefined })
    },
    cancel: async () => {
      stats.cancels++
      if (plan.cancelThrows) throw new Error('PRIVATE_CANCEL')
    },
    releaseLock: () => { stats.releases++ },
  }
  const stream = {
    getReader: () => {
      stats.readers++
      return reader
    },
  }
  return { stream: stream as unknown as any, stats, reader }
}

function text(content: unknown): unknown {
  return { type: 'text', content }
}

function reasoning(content: unknown): unknown {
  return { type: 'reasoning', content }
}

function usage(overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'usage',
    content: {
      totalCost: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      inputTokens: 1,
      outputTokens: 1,
      ...overrides,
    },
  }
}

type ProviderSource = Assistant.ProviderInfo[] | (() => Assistant.ProviderInfo[] | Promise<Assistant.ProviderInfo[]>)

function fakePort(source: ProviderSource, makeStream: (options: any) => any = () => fakeStream({ chunks: [text('ok')] }).stream) {
  const calls = { providers: 0, requests: 0, options: [] as any[] }
  const port = {
    getProviders: async () => {
      injectedProviderCalls++
      calls.providers++
      return typeof source === 'function' ? await source() : source
    },
    requestStreaming: (options: any) => {
      injectedStreamCalls++
      calls.requests++
      calls.options.push(options)
      const output = makeStream(options)
      return Promise.resolve(output)
    },
  } as unknown as LanguageAssistantPort
  return { port, calls }
}

type RequestExtra = { signal?: AbortSignal; current?: () => boolean; timeoutMs?: number }

function runConfig(config: ScriptingLanguageConfig, port: LanguageAssistantPort, extra: RequestExtra = {}): Promise<string> {
  return requestScriptingLanguage(config, SYSTEM, USER, { assistant: port, timeoutMs: 1000, ...extra })
}

function run(port: LanguageAssistantPort, extra: RequestExtra = {}): Promise<string> {
  return runConfig(CONFIG, port, extra)
}

/* ------------------------------------------------------------------ */
/* In-memory selection storage                                         */
/* ------------------------------------------------------------------ */

function memoryStore(initial: string | null = null) {
  let raw = initial
  let writes = 0
  let removes = 0
  let reads = 0
  const io = {
    read: () => { reads++; return raw },
    write: (next: string) => { writes++; raw = next; return true },
    remove: () => { removes++; raw = null; return true },
  }
  return {
    io,
    raw: () => raw,
    setRaw: (next: string | null) => { raw = next },
    writes: () => writes,
    removes: () => removes,
    reads: () => reads,
  }
}

/* ------------------------------------------------------------------ */
/* Suite                                                               */
/* ------------------------------------------------------------------ */

async function main(): Promise<Record<string, unknown>> {
  /* ---------------- selection whitelist ---------------- */
  const custom = normalizeLanguageAISelection({ kind: 'custom' })
  check(custom.kind === 'custom' && Object.keys(custom).length === 1, 'custom selection has exactly one field')

  const exact = normalizeLanguageAISelection({ kind: 'scripting', providerID: 'acct-a', modelId: 'text-a' })
  check(exact.kind === 'scripting', 'scripting selection accepted')
  if (exact.kind === 'scripting') {
    check(exact.providerID === 'acct-a' && exact.modelId === 'text-a', 'scripting exact IDs preserved')
  }
  check(Object.keys(exact).length === 3, 'scripting selection has exactly three fields')

  const maxId = 'a'.repeat(512)
  check(normalizeLanguageAISelection({ kind: 'scripting', providerID: maxId, modelId: maxId }).kind === 'scripting', '512-character identifiers accepted')

  const invalidSelections: Array<[string, unknown]> = [
    ['null', null],
    ['array', []],
    ['plain string', 'scripting'],
    ['unknown kind', { kind: 'cloud' }],
    ['custom with extra field', { kind: 'custom', providerID: 'PRIVATE' }],
    ['missing providerID', { kind: 'scripting', modelId: 'm' }],
    ['missing modelId', { kind: 'scripting', providerID: 'p' }],
    ['extra scripting field', { kind: 'scripting', providerID: 'p', modelId: 'm', extra: 'PRIVATE' }],
    ['empty providerID', { kind: 'scripting', providerID: '', modelId: 'm' }],
    ['whitespace providerID', { kind: 'scripting', providerID: 'a b', modelId: 'm' }],
    ['newline providerID', { kind: 'scripting', providerID: 'a\nb', modelId: 'm' }],
    ['non-ASCII providerID', { kind: 'scripting', providerID: 'é', modelId: 'm' }],
    ['513-char providerID', { kind: 'scripting', providerID: 'a'.repeat(513), modelId: 'm' }],
    ['numeric providerID', { kind: 'scripting', providerID: 7, modelId: 'm' }],
    ['empty modelId', { kind: 'scripting', providerID: 'p', modelId: '' }],
    ['whitespace modelId', { kind: 'scripting', providerID: 'p', modelId: ' m ' }],
    ['control modelId', { kind: 'scripting', providerID: 'p', modelId: 'm\t' }],
    ['513-char modelId', { kind: 'scripting', providerID: 'p', modelId: 'a'.repeat(513) }],
    ['numeric modelId', { kind: 'scripting', providerID: 'p', modelId: 7 }],
  ]
  for (const [label, value] of invalidSelections) {
    rejectsSync(() => normalizeLanguageAISelection(value), 'config', 'selection rejects ' + label, ['PRIVATE'])
  }

  /* ---------------- selection store ---------------- */
  const empty = memoryStore()
  const emptyStore = new LanguageAISelectionStore(empty.io)
  check(emptyStore.load() === null, 'empty selection store loads null')
  check(empty.reads() === 1 && empty.writes() === 0 && empty.removes() === 0, 'loading an empty store only reads')

  emptyStore.save({ kind: 'custom' })
  check(empty.raw() === '{"version":1,"kind":"custom"}', 'custom selection is saved as one versioned record')
  check(empty.writes() === 1 && empty.removes() === 0, 'custom save writes once and does not remove')
  check(JSON.stringify(emptyStore.load()) === '{"kind":"custom"}', 'custom selection round-trips')

  const saved = memoryStore()
  const store = new LanguageAISelectionStore(saved.io)
  const scripting: LanguageAISelection = { kind: 'scripting', providerID: 'acct-a', modelId: 'text-a' }
  store.save(scripting)
  check(saved.writes() === 1, 'scripting save writes once')
  const record = JSON.parse(saved.raw() as string)
  check(record.version === 1 && Object.keys(record).length === 4, 'scripting record has version=1 and exactly four fields')
  check(record.kind === 'scripting' && record.providerID === 'acct-a' && record.modelId === 'text-a', 'scripting record persists only IDs')
  check(JSON.stringify(store.load()) === JSON.stringify(scripting), 'scripting selection round-trips')
  check(!(saved.raw() as string).includes(SYSTEM) && !(saved.raw() as string).includes(USER), 'selection record carries no prompts or mail text')

  store.save({ kind: 'custom' })
  check(store.load()?.kind === 'custom' && saved.writes() === 2, 'explicit save may replace a valid selection')
  rejectsSync(() => store.save({ kind: 'custom', providerID: 'PRIVATE' } as unknown as LanguageAISelection), 'config', 'invalid selection is rejected before storage is read')
  const readsBeforeInvalid = saved.reads()
  rejectsSync(() => store.save({ kind: 'custom', extra: 'PRIVATE' } as unknown as LanguageAISelection), 'config', 'extra field is rejected before storage is read')
  check(saved.reads() === readsBeforeInvalid && saved.writes() === 2, 'invalid save touches neither read nor write')

  const corruptCases: Array<[string, string]> = [
    ['malformed JSON', '{PRIVATE'],
    ['array record', '[]'],
    ['null record', 'null'],
    ['wrong version', '{"version":2,"kind":"custom"}'],
    ['missing kind', '{"version":1}'],
    ['custom extra field', '{"version":1,"kind":"custom","extra":"PRIVATE"}'],
    ['scripting missing modelId', '{"version":1,"kind":"scripting","providerID":"p"}'],
    ['scripting extra field', '{"version":1,"kind":"scripting","providerID":"p","modelId":"m","extra":"PRIVATE"}'],
    ['oversized record', ' '.repeat(4097)],
  ]
  for (const [label, raw] of corruptCases) {
    const memory = memoryStore(raw)
    const corruptStore = new LanguageAISelectionStore(memory.io)
    rejectsSync(() => corruptStore.load(), 'storage', 'load rejects ' + label, ['PRIVATE'])
    const writesBefore = memory.writes()
    rejectsSync(() => corruptStore.save({ kind: 'custom' }), 'storage', 'save never overwrites ' + label, ['PRIVATE'])
    check(memory.writes() === writesBefore && memory.raw() === raw, 'corrupt record left intact after ' + label)
  }

  const undefinedStore = new LanguageAISelectionStore({
    read: () => undefined as unknown as string | null,
    write: () => true,
    remove: () => true,
  })
  rejectsSync(() => undefinedStore.load(), 'storage', 'undefined injected read is not treated as missing')

  let unreadableWrites = 0
  let unreadableRemoves = 0
  const unreadableStore = new LanguageAISelectionStore({
    read: () => { throw new Error('PRIVATE_KEYCHAIN_READ') },
    write: () => { unreadableWrites++; return true },
    remove: () => { unreadableRemoves++; return true },
  })
  rejectsSync(() => unreadableStore.load(), 'storage', 'unreadable Keychain fails closed', ['PRIVATE_KEYCHAIN_READ'])
  rejectsSync(() => unreadableStore.save({ kind: 'custom' }), 'storage', 'unreadable Keychain is never overwritten', ['PRIVATE_KEYCHAIN_READ'])
  check(unreadableWrites === 0 && unreadableRemoves === 0, 'unreadable Keychain save performs no write or remove')

  const refused = memoryStore()
  const refusedStore = new LanguageAISelectionStore({
    read: refused.io.read,
    write: () => false,
    remove: refused.io.remove,
  })
  rejectsSync(() => refusedStore.save({ kind: 'custom' }), 'storage', 'false write result rejected')
  check(refused.raw() === null && refused.writes() === 0, 'failed write leaves the record absent')

  let mismatchRaw: string | null = null
  const mismatchStore = new LanguageAISelectionStore({
    read: () => mismatchRaw,
    write: () => { mismatchRaw = '{"version":1,"kind":"custom"}'; return true },
    remove: () => true,
  })
  rejectsSync(() => mismatchStore.save(scripting), 'storage', 'readback mismatch rejected')

  const stale = memoryStore('{"version":1,"kind":"custom"}')
  const staleStore = new LanguageAISelectionStore({
    read: stale.io.read,
    write: stale.io.write,
    remove: () => true,
  })
  rejectsSync(() => staleStore.clear(), 'storage', 'clear rejects when readback is still present')
  check(staleStore.load() !== null, 'failed clear leaves the record intact')

  const clear = memoryStore()
  const clearStore = new LanguageAISelectionStore(clear.io)
  clearStore.save({ kind: 'custom' })
  clearStore.clear()
  check(clear.removes() === 1 && clearStore.load() === null, 'clear removes once and verifies a null readback')

  const removeFalse = new LanguageAISelectionStore({ read: () => null, write: () => true, remove: () => false })
  removeFalse.clear()
  check(true, 'clear succeeds when the verified readback is null even if remove reports false')

  const removeThrows = new LanguageAISelectionStore({
    read: () => null,
    write: () => true,
    remove: () => { throw new Error('PRIVATE_REMOVE') },
  })
  rejectsSync(() => removeThrows.clear(), 'storage', 'throwing remove is sanitized', ['PRIVATE_REMOVE'])

  const readAfterRemoveThrows = new LanguageAISelectionStore({
    read: () => { throw new Error('PRIVATE_READ_AFTER_REMOVE') },
    write: () => true,
    remove: () => true,
  })
  rejectsSync(() => readAfterRemoveThrows.clear(), 'storage', 'unreadable clear verification fails closed', ['PRIVATE_READ_AFTER_REMOVE'])

  /* ---------------- exact model resolution ---------------- */
  const providers = defaultProviders()
  check(resolveScriptingLanguageModel(CONFIG, providers) === providers[0], 'exact provider object is returned')

  const wrongProvider = [provider('acct-b', 'text-b', { 'text-a': { imageOnly: false } })]
  rejectsSync(() => resolveScriptingLanguageModel(CONFIG, wrongProvider), 'unavailable', 'unknown providerID does not fall back to another account')

  const wrongModel = [provider('acct-a', 'text-a', { 'text-b': { imageOnly: false } })]
  rejectsSync(() => resolveScriptingLanguageModel(CONFIG, wrongModel), 'unavailable', 'unknown modelId does not fall back to provider.modelId')

  const duplicateProvider = [
    provider('acct-a', 'text-a', { 'text-a': {} }),
    provider('acct-a', 'text-b', { 'text-a': {} }),
  ]
  rejectsSync(() => resolveScriptingLanguageModel(CONFIG, duplicateProvider), 'unavailable', 'duplicate providerID is ambiguous and rejected')

  const imageOnly = [provider('acct-a', 'text-a', { 'text-a': { imageOnly: true } })]
  rejectsSync(() => resolveScriptingLanguageModel(CONFIG, imageOnly), 'unavailable', 'imageOnly model is rejected')

  const inheritedModels = Object.create({ 'text-a': { imageOnly: false } }) as Record<string, unknown>
  const inheritedProvider = [provider('acct-a', 'text-a', inheritedModels)]
  rejectsSync(() => resolveScriptingLanguageModel(CONFIG, inheritedProvider), 'unavailable', 'inherited model keys are not own model IDs')

  rejectsSync(
    () => resolveScriptingLanguageModel(CONFIG, null as unknown as Assistant.ProviderInfo[]),
    'unavailable',
    'non-array provider metadata is rejected',
  )
  rejectsSync(
    () => resolveScriptingLanguageModel({ kind: 'custom' } as unknown as ScriptingLanguageConfig, providers),
    'unavailable',
    'custom selection cannot resolve a Scripting model',
  )
  rejectsSync(
    () => resolveScriptingLanguageModel({ kind: 'scripting', providerID: 'a b', modelId: 'm' }, providers),
    'config',
    'identifier rules apply during resolution',
  )

  check(suggestScriptingLanguageModel([]) === null, 'suggestion is null without providers')
  const firstProvider = provider('acct-a', 'text-a', { 'text-a': {} })
  const suggestion = suggestScriptingLanguageModel([firstProvider, provider('acct-b', 'text-b', { 'text-b': {} })])
  check(
    suggestion?.kind === 'scripting' && suggestion.providerID === 'acct-a' && suggestion.modelId === 'text-a',
    'suggestion uses the first provider current model only',
  )
  check(
    resolveScriptingLanguageModel(suggestion as ScriptingLanguageConfig, [firstProvider]) === firstProvider,
    'valid suggestion resolves against the exact first provider',
  )
  check(suggestScriptingLanguageModel([provider('acct-a', 'text-a', { 'text-b': {} })]) === null, 'suggestion never falls back to another model ID')
  check(suggestScriptingLanguageModel([provider('acct-a', 'text-a', { 'text-a': { imageOnly: true } })]) === null, 'suggestion rejects imageOnly first model')

  /* ---------------- request input guards ---------------- */
  const untouched = fakePort(async () => defaultProviders())
  const invalidRequests: Array<[string, unknown, unknown, unknown]> = [
    ['custom selection', { kind: 'custom' }, SYSTEM, USER],
    ['malformed selection', {}, SYSTEM, USER],
    ['blank system', CONFIG, '   ', USER],
    ['non-string system', CONFIG, 7, USER],
    ['blank user', CONFIG, SYSTEM, '\n\t'],
    ['non-string user', CONFIG, SYSTEM, null],
    ['secret-bearing invalid system', CONFIG, { secret: 'PRIVATE_INPUT' }, USER],
  ]
  for (const [label, config, system, user] of invalidRequests) {
    await rejectsAsync(
      () => requestScriptingLanguage(
        config as ScriptingLanguageConfig,
        system as string,
        user as string,
        { assistant: untouched.port, timeoutMs: 1000 },
      ),
      'config',
      'request rejects ' + label,
      ['PRIVATE_INPUT'],
    )
  }
  check(untouched.calls.providers === 0 && untouched.calls.requests === 0, 'invalid request input never touches the port')

  /* ---------------- success contract ---------------- */
  const successStream = fakeStream({
    chunks: [
      text('Hello, '),
      reasoning('PRIVATE_REASONING'),
      usage(),
      text('world.'),
      usage({ inputTokens: 99, outputTokens: 100 }),
    ],
  })
  const successPort = fakePort(async () => defaultProviders(), () => successStream.stream)
  const result = await run(successPort.port)
  check(result === 'Hello, world.', 'text chunks concatenate and reasoning/usage are not returned')
  check(!result.includes('PRIVATE_REASONING'), 'reasoning never leaks into the result')
  check(successPort.calls.providers === 1 && successPort.calls.requests === 1, 'success requests providers and a stream exactly once')
  check(successStream.stats.readers === 1 && successStream.stats.releases === 1 && successStream.stats.cancels === 0, 'success reads one reader, releases it and never cancels')

  const call = successPort.calls.options[0]
  check(Object.keys(call).sort().join(',') === 'messages,modelId,providerID,systemPrompt', 'request options contain only pinned fields')
  check(call.providerID === 'acct-a' && call.modelId === 'text-a', 'request pins the exact providerID and modelId')
  check(call.systemPrompt === SYSTEM, 'request forwards the non-empty systemPrompt verbatim')
  check(!('provider' in call), 'request never passes a legacy provider selector')
  check(!Array.isArray(call.messages), 'request sends a single message object, not a conversation')
  check(JSON.stringify(call.messages) === '{"role":"user","content":"USER_EXACT"}', 'request carries only this task user message and no history')

  const secondStream = fakeStream({ chunks: [text('second')] })
  const secondPort = fakePort(async () => defaultProviders(), () => secondStream.stream)
  check(await runConfig(ACCOUNT_B, secondPort.port) === 'second', 'second exact account and model can succeed')
  check(secondPort.calls.options[0].providerID === 'acct-b' && secondPort.calls.options[0].modelId === 'text-b', 'no default account/model substitution')

  const imageOnlyPort = fakePort(async () => [provider('acct-a', 'text-a', { 'text-a': { imageOnly: true } })])
  await rejectsAsync(() => run(imageOnlyPort.port), 'unavailable', 'imageOnly saved model fails before a request')
  check(imageOnlyPort.calls.providers === 1 && imageOnlyPort.calls.requests === 0, 'imageOnly rejection does not create a stream')

  const duplicatePort = fakePort(async () => duplicateProvider)
  await rejectsAsync(() => run(duplicatePort.port), 'unavailable', 'ambiguous duplicate account fails before a request')
  check(duplicatePort.calls.requests === 0, 'ambiguous account does not create a stream')

  const missingModelPort = fakePort(async () => wrongModel)
  await rejectsAsync(() => run(missingModelPort.port), 'unavailable', 'missing saved model fails before a request')
  check(missingModelPort.calls.requests === 0, 'missing model does not create a stream')

  const nonArrayPort = fakePort(async () => ({}) as unknown as Assistant.ProviderInfo[])
  await rejectsAsync(() => run(nonArrayPort.port), 'unavailable', 'non-array provider metadata fails before a request')
  check(nonArrayPort.calls.requests === 0, 'non-array metadata does not create a stream')

  /* ---------------- chunk validation and result rules ---------------- */
  async function expectChunkFailure(label: string, chunks: unknown[], secrets: string[] = []): Promise<void> {
    const fake = fakeStream({ chunks })
    const setup = fakePort(async () => defaultProviders(), () => fake.stream)
    await rejectsAsync(() => run(setup.port), 'response', label, secrets)
    check(setup.calls.providers === 1 && setup.calls.requests === 1, label + ' issues one request only')
    check(fake.stats.cancels >= 1 && fake.stats.releases >= 1, label + ' cancels and releases the reader')
  }

  await expectChunkFailure('empty stream', [])
  await expectChunkFailure('whitespace output', [text('   ')])
  await expectChunkFailure('empty text output', [text('')])
  await expectChunkFailure('reasoning-only output', [reasoning('PRIVATE_REASONING')], ['PRIVATE_REASONING'])
  await expectChunkFailure('usage-only output', [usage()])
  await expectChunkFailure('image output', [{ type: 'image', content: 'PRIVATE_IMAGE' }], ['PRIVATE_IMAGE'])
  await expectChunkFailure('unknown chunk type', [{ type: 'tool_call', content: 'PRIVATE_TOOL' }], ['PRIVATE_TOOL'])
  await expectChunkFailure('missing chunk type', [{ content: 'PRIVATE_MISSING' }], ['PRIVATE_MISSING'])
  await expectChunkFailure('non-string text content', [text(7)])
  await expectChunkFailure('non-string reasoning content', [reasoning(7)])

  const ignoredUsage = fakeStream({ chunks: [text('ok'), { type: 'usage', content: 'PRIVATE_USAGE_PAYLOAD' }] })
  const ignoredUsagePort = fakePort(async () => defaultProviders(), () => ignoredUsage.stream)
  check(await run(ignoredUsagePort.port) === 'ok', 'usage payload is metadata only and never becomes result text')

  /* ---------------- text + reasoning byte/character ceiling ---------------- */
  const exactLimit = fakeStream({ chunks: [text('ok'), reasoning('r'.repeat(199998))] })
  const exactLimitPort = fakePort(async () => defaultProviders(), () => exactLimit.stream)
  check(await run(exactLimitPort.port) === 'ok', 'text+reasoning exactly 200000 characters is accepted')

  const exactText = fakeStream({ chunks: [text('x'.repeat(200000))] })
  const exactTextPort = fakePort(async () => defaultProviders(), () => exactText.stream)
  check((await run(exactTextPort.port)).length === 200000, 'text exactly 200000 characters is accepted')

  await expectChunkFailure('text over the limit', [text('x'.repeat(200001))])
  await expectChunkFailure('text+reasoning over the limit', [text('ok'), reasoning('r'.repeat(199999))])
  await expectChunkFailure('reasoning-only over the limit', [reasoning('r'.repeat(200001))])

  /* ---------------- cancellation, expiry and deadlines ---------------- */
  const preAborted = new AbortController()
  preAborted.abort()
  const preAbortPort = fakePort(async () => defaultProviders())
  await rejectsAsync(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, { assistant: preAbortPort.port, signal: preAborted.signal, timeoutMs: 5000 }),
    'cancelled',
    'pre-aborted signal cancels',
  )
  check(preAbortPort.calls.providers === 0 && preAbortPort.calls.requests === 0, 'pre-aborted signal performs no port call')

  const currentFalsePort = fakePort(async () => defaultProviders())
  await rejectsAsync(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, { assistant: currentFalsePort.port, current: () => false, timeoutMs: 5000 }),
    'cancelled',
    'current false before start cancels',
  )
  check(currentFalsePort.calls.providers === 0 && currentFalsePort.calls.requests === 0, 'current false performs no port call')

  const currentThrowsPort = fakePort(async () => defaultProviders())
  await rejectsAsync(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, {
      assistant: currentThrowsPort.port,
      current: () => { throw new Error('PRIVATE_CURRENT') },
      timeoutMs: 5000,
    }),
    'cancelled',
    'throwing current cancels',
    ['PRIVATE_CURRENT'],
  )
  check(currentThrowsPort.calls.providers === 0, 'throwing current performs no port call')

  const nonBooleanCurrentPort = fakePort(async () => defaultProviders())
  await rejectsAsync(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, {
      assistant: nonBooleanCurrentPort.port,
      current: () => 1 as unknown as boolean,
      timeoutMs: 5000,
    }),
    'cancelled',
    'current must be strictly true',
  )
  check(nonBooleanCurrentPort.calls.providers === 0, 'non-true current performs no port call')

  const providersGate = deferred<Assistant.ProviderInfo[]>()
  const providersGatePort = fakePort(() => providersGate.promise)
  const providersAbort = new AbortController()
  const providersAbortRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: providersGatePort.port,
    signal: providersAbort.signal,
    timeoutMs: 5000,
  })
  check(providersGatePort.calls.providers === 1, 'getProviders is started once')
  providersAbort.abort()
  await rejectsFast(() => providersAbortRequest, 'cancelled', 'abort during getProviders', [], 2000)
  check(providersGatePort.calls.requests === 0, 'abort during getProviders never creates a stream')
  providersGate.resolve(defaultProviders())
  await tick()

  const providersTimeout = deferred<Assistant.ProviderInfo[]>()
  const providersTimeoutPort = fakePort(() => providersTimeout.promise)
  await rejectsFast(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, { assistant: providersTimeoutPort.port, timeoutMs: 30 }),
    'timeout',
    'timeout during getProviders',
    [],
    2000,
  )
  check(providersTimeoutPort.calls.requests === 0, 'timeout during getProviders never creates a stream')
  providersTimeout.resolve(defaultProviders())
  await tick()

  const streamGate = deferred<any>()
  const streamGatePort = fakePort(async () => defaultProviders(), () => streamGate.promise)
  const streamAbort = new AbortController()
  const streamAbortRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: streamGatePort.port,
    signal: streamAbort.signal,
    timeoutMs: 5000,
  })
  await waitFor(() => streamGatePort.calls.requests === 1, 'requestStreaming started')
  streamAbort.abort()
  await rejectsFast(() => streamAbortRequest, 'cancelled', 'abort during stream creation', [], 2000)
  check(streamGatePort.calls.requests === 1, 'abort during stream creation makes one stream call')
  const lateAbortStream = fakeStream({ chunks: [text('late')] })
  streamGate.resolve(lateAbortStream.stream)
  await waitFor(() => lateAbortStream.stats.cancels === 1, 'late abort stream cancelled')
  check(lateAbortStream.stats.readers === 1 && lateAbortStream.stats.releases === 1, 'late abort stream is discarded once')

  const streamTimeoutGate = deferred<any>()
  const streamTimeoutPort = fakePort(async () => defaultProviders(), () => streamTimeoutGate.promise)
  const streamTimeoutRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: streamTimeoutPort.port,
    timeoutMs: 80,
  })
  await waitFor(() => streamTimeoutPort.calls.requests === 1, 'timeout stream creation started')
  await rejectsFast(() => streamTimeoutRequest, 'timeout', 'timeout during stream creation', [], 2000)
  const lateTimeoutStream = fakeStream({ chunks: [text('late')] })
  streamTimeoutGate.resolve(lateTimeoutStream.stream)
  await waitFor(() => lateTimeoutStream.stats.cancels === 1, 'late timeout stream cancelled')
  check(lateTimeoutStream.stats.readers === 1 && lateTimeoutStream.stats.releases === 1, 'late timeout stream is discarded once')

  const hangingRead = fakeStream({ read: () => new Promise<ReadStep>(() => {}) })
  const hangingReadPort = fakePort(async () => defaultProviders(), () => hangingRead.stream)
  const readAbort = new AbortController()
  const readAbortRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: hangingReadPort.port,
    signal: readAbort.signal,
    timeoutMs: 5000,
  })
  await waitFor(() => hangingRead.stats.reads === 1, 'reader.read started before abort')
  readAbort.abort()
  await rejectsFast(() => readAbortRequest, 'cancelled', 'abort while read is stalled', [], 2000)
  check(hangingRead.stats.cancels >= 1, 'stalled reader is cancelled after abort')

  const hangingTimeoutRead = fakeStream({ read: () => new Promise<ReadStep>(() => {}) })
  const hangingTimeoutPort = fakePort(async () => defaultProviders(), () => hangingTimeoutRead.stream)
  const hangingTimeoutRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: hangingTimeoutPort.port,
    timeoutMs: 60,
  })
  await waitFor(() => hangingTimeoutRead.stats.reads === 1, 'reader.read started before timeout')
  await rejectsFast(() => hangingTimeoutRequest, 'timeout', 'timeout while read is stalled', [], 2000)
  check(hangingTimeoutRead.stats.cancels >= 1, 'stalled reader is cancelled after timeout')

  const throwingCancelRead = fakeStream({
    read: () => new Promise<ReadStep>(() => {}),
    cancelThrows: true,
  })
  const throwingCancelPort = fakePort(async () => defaultProviders(), () => throwingCancelRead.stream)
  await rejectsFast(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, { assistant: throwingCancelPort.port, timeoutMs: 50 }),
    'timeout',
    'throwing reader.cancel does not mask timeout',
    ['PRIVATE_CANCEL'],
    2000,
  )
  check(throwingCancelRead.stats.cancels >= 1, 'cancel was attempted despite throwing')

  const partialRead = fakeStream({
    read: (readNumber) => readNumber === 1
      ? Promise.resolve({ done: false, value: text('PARTIAL_SECRET') })
      : new Promise<ReadStep>(() => {}),
  })
  const partialPort = fakePort(async () => defaultProviders(), () => partialRead.stream)
  const partialAbort = new AbortController()
  const partialRequest = requestScriptingLanguage(CONFIG, SYSTEM, USER, {
    assistant: partialPort.port,
    signal: partialAbort.signal,
    timeoutMs: 5000,
  })
  await waitFor(() => partialRead.stats.reads === 2, 'partial text then stalled read')
  partialAbort.abort()
  await rejectsAsync(() => partialRequest, 'cancelled', 'cancel after partial text returns no partial result', ['PARTIAL_SECRET'])
  check(partialRead.stats.cancels >= 1, 'partial result reader is cancelled')

  const expiredStream = fakeStream({ chunks: [text('PARTIAL_SECRET')] })
  const expiredPort = fakePort(async () => defaultProviders(), () => expiredStream.stream)
  await rejectsAsync(
    () => requestScriptingLanguage(CONFIG, SYSTEM, USER, {
      assistant: expiredPort.port,
      current: () => expiredStream.stats.reads === 0,
      timeoutMs: 5000,
    }),
    'cancelled',
    'expired current after a chunk returns no partial result',
    ['PARTIAL_SECRET'],
  )
  check(expiredStream.stats.cancels >= 1, 'expired result reader is cancelled')

  /* ---------------- sanitized failures, no retries ---------------- */
  const providersFail = fakePort(async () => { throw new Error('PRIVATE_GET_PROVIDERS') })
  await rejectsAsync(() => run(providersFail.port), 'network', 'getProviders failure is sanitized', ['PRIVATE_GET_PROVIDERS'])
  check(providersFail.calls.providers === 1 && providersFail.calls.requests === 0, 'getProviders failure makes no stream')

  const createThrow = fakePort(async () => defaultProviders(), () => { throw new Error('PRIVATE_STREAM_CREATE') })
  await rejectsAsync(() => run(createThrow.port), 'network', 'synchronous stream creation failure is sanitized', ['PRIVATE_STREAM_CREATE'])
  check(createThrow.calls.requests === 1, 'stream creation failure is not retried')

  const createReject = fakePort(async () => defaultProviders(), () => Promise.reject(new Error('PRIVATE_STREAM_REJECT')))
  await rejectsAsync(() => run(createReject.port), 'network', 'rejected stream creation is sanitized', ['PRIVATE_STREAM_REJECT'])
  check(createReject.calls.requests === 1, 'rejected stream creation is not retried')

  const readReject = fakeStream({ read: () => Promise.reject(new Error('PRIVATE_READ')) })
  const readRejectPort = fakePort(async () => defaultProviders(), () => readReject.stream)
  await rejectsAsync(() => run(readRejectPort.port), 'network', 'read rejection is sanitized', ['PRIVATE_READ'])
  check(readRejectPort.calls.requests === 1, 'read failure is not retried')

  const readThrow = fakeStream({ read: () => { throw new Error('PRIVATE_READ_SYNC') } })
  const readThrowPort = fakePort(async () => defaultProviders(), () => readThrow.stream)
  await rejectsAsync(() => run(readThrowPort.port), 'network', 'synchronous read failure is sanitized', ['PRIVATE_READ_SYNC'])
  check(readThrowPort.calls.requests === 1, 'synchronous read failure is not retried')

  const badReaderStream = { getReader: () => { throw new Error('PRIVATE_GET_READER') } }
  const badReaderPort = fakePort(async () => defaultProviders(), () => badReaderStream)
  await rejectsAsync(() => run(badReaderPort.port), 'network', 'getReader failure is sanitized', ['PRIVATE_GET_READER'])
  check(badReaderPort.calls.requests === 1, 'getReader failure is not retried')

  const responseFailurePort = fakePort(async () => defaultProviders(), () => fakeStream({ chunks: [text('   ')] }).stream)
  await rejectsAsync(() => run(responseFailurePort.port), 'response', 'empty output failure is sanitized')
  check(responseFailurePort.calls.requests === 1, 'empty output failure is not retried')

  /* ---------------- fixed synthetic verification ---------------- */
  const verifySuccess = fakeStream({ chunks: [text(' OK ')] })
  const verifySuccessPort = fakePort(async () => defaultProviders(), () => verifySuccess.stream)
  await verifyLanguageAI(CONFIG, { assistant: verifySuccessPort.port, timeoutMs: 500 } as any)
  check(verifySuccessPort.calls.requests === 1, 'verification performs exactly one request')
  const verifyCall = verifySuccessPort.calls.options[0]
  check(verifyCall.systemPrompt === 'This is a connection test. Reply with exactly OK and no other text.', 'verification uses fixed synthetic system text')
  check(verifyCall.messages.content === 'Seek Mail connection test.', 'verification sends fixed synthetic user text with no mail')
  check(verifyCall.providerID === 'acct-a' && verifyCall.modelId === 'text-a', 'verification keeps the exact selected account and model')

  const verifyFailure = fakeStream({ chunks: [text('OK\nbut extra')] })
  const verifyFailurePort = fakePort(async () => defaultProviders(), () => verifyFailure.stream)
  await rejectsAsync(
    () => verifyLanguageAI(CONFIG, { assistant: verifyFailurePort.port, timeoutMs: 500 } as any),
    'response',
    'verification rejects non-exact OK',
  )
  check(verifyFailurePort.calls.requests === 1, 'failed verification is not retried')

  return {
    suite: 'scripting-language-assistant-offline',
    passed: checks.length,
    checks,
    injectedProviderCalls,
    injectedStreamCalls,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
    realAssistantCalls: 0,
    realTimersWaitedOut: false,
    note: 'Injected Assistant port, fake readers and in-memory selection stores only. Native 80s deadline was never waited; short options.timeoutMs races were used. Real Keychain, Assistant accounts, models, network and mail were not touched.',
  }
}

main()
  .then(report => Script.exit(report))
  .catch(error => Script.exit({
    suite: 'scripting-language-assistant-offline',
    passed: checks.length,
    failed: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
    checks,
    injectedProviderCalls,
    injectedStreamCalls,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
  }))
