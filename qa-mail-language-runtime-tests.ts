import { Script } from 'scripting'
import { MailLanguageTask } from './mail-language-runtime'
import { normalizeMailLanguagePreferences } from './mail-language-preferences'
import type { LanguageRequest } from './mail-language-core'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); assertions++ }
async function rejected(action: () => Promise<unknown>, label: string) { try { await action() } catch (error) { check(error instanceof Error && !error.message.includes('PRIVATE'), label); return }; throw new Error('Expected rejection: ' + label) }
const request: LanguageRequest = { engine: 'apple', action: 'translate', text: 'Hello team.\n\nThank you.', source: 'auto', target: 'zh-Hans' }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
async function main() {
  check(JSON.stringify(normalizeMailLanguagePreferences(null)) === JSON.stringify({ source: 'auto', target: 'zh-Hans' }), 'default preference')
  check(normalizeMailLanguagePreferences({ source: 'bogus', target: 'auto', secret: 'PRIVATE' }).target === 'zh-Hans', 'unknown language fails to safe default')
  check(normalizeMailLanguagePreferences({ source: 'en', target: 'ja' }).source === 'en', 'known language preference')
  check(Object.keys(normalizeMailLanguagePreferences({ source: 'en', target: 'ja', body: 'PRIVATE' })).length === 2, 'mail and secrets are not persisted by preference normalizer')
  let calls = 0, receivedSource: string | undefined = 'sentinel'
  const host = { translateBatch: async (options: { texts: string[]; source?: string; target?: string }) => { calls++; receivedSource = options.source; check(options.target === 'zh-Hans', 'target forwarded'); return options.texts.map((_, index) => '译文' + index) } } as unknown as Translation
  const task = new MailLanguageTask()
  const result = await task.run(request, host, null, () => true)
  check(calls === 1 && receivedSource === undefined, 'auto source omitted once, no retries')
  check(result.paragraphs.length === 2 && result.engine === 'apple', 'system result mapped to bilingual paragraphs')
  await rejected(() => task.run(request, host, null, () => true), 'a task cannot run twice')
  const cancelled = new MailLanguageTask(); cancelled.cancel()
  await rejected(() => cancelled.run(request, host, null, () => true), 'cancelled task cannot start')
  check(calls === 1, 'cancel before start makes no engine call')
  await rejected(() => new MailLanguageTask().run(request, host, null, () => false), 'invalid host makes no engine call')
  check(calls === 1, 'invalid host does not send text')
  const wait = deferred<string[]>(); let pendingCalls = 0
  const slow = { translateBatch: async () => { pendingCalls++; return wait.promise } } as unknown as Translation
  let current = true
  const lateTask = new MailLanguageTask()
  const late = lateTask.run({ ...request, text: 'Hello' }, slow, null, () => current)
  check(pendingCalls === 1, 'manual operation begins exactly once')
  current = false; wait.resolve(['你好'])
  await rejected(() => late, 'account invalidated while native translation in flight drops result')
  check(pendingCalls === 1, 'invalidated task does not retry')
  const cancelWait = deferred<string[]>(), cancelTask = new MailLanguageTask()
  const slowCancel = { translateBatch: () => cancelWait.promise } as unknown as Translation
  const stopped = cancelTask.run({ ...request, text: 'Hello' }, slowCancel, null, () => true)
  cancelTask.cancel(); cancelWait.resolve(['你好'])
  await rejected(() => stopped, 'cancel ignores late native result')
  const failing = { translateBatch: async () => { throw new Error('PRIVATE original provider text') } } as unknown as Translation
  await rejected(() => new MailLanguageTask().run(request, failing, null, () => true), 'raw native errors are hidden')
  await rejected(() => new MailLanguageTask().run({ ...request, action: 'polish' }, host, null, () => true), 'unsupported system operation rejected before port')
  check(calls === 1, 'unsupported operation does not call port')
  console.log(JSON.stringify({ suite: 'mail-language-runtime', passed: assertions, realNetworkRequests: 0, realTranslationRequests: 0, keychainAccesses: 0, storageAccesses: 0, notes: 'Native AbortController only; all translation hosts injected in memory. Device/cloud/native language packs not executed.' }))
}
main().catch(error => { console.error(error); throw error }).finally(() => Script.exit())
