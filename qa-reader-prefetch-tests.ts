// Offline only: synthetic provider promises, native in-memory cache, injected account storage.
import { Script } from 'scripting'
import { EncryptedMailCache } from './encrypted-mail-cache'
import { __installMailCacheForTests, cachedValue, cacheExternalBody, cacheGeneration, externalCacheId } from './mail-cache-bridge'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { imapAdapter } from './external-imap'
import type { ExternalAdapter, ExternalMessage } from './external-types'
import { ExternalMailError } from './external-types'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
async function waitFor(test: () => boolean) { for (let i = 0; i < 200; i++) { if (test()) return; await new Promise<void>(resolve => setTimeout(resolve, 5)) }; throw new Error('synthetic provider did not start') }
async function capture<T>(promise: Promise<T>): Promise<{ result?: T; error?: unknown }> { try { return { result: await promise } } catch (error) { return { error } } }
function cancelled(error: unknown) { return error instanceof ExternalMailError && error.code === 'cancelled' }
async function main() {
  const suffix = String(Date.now())
  const cache = new EncryptedMailCache(SQLite.openInMemory('prefetch-' + suffix), SQLite.openInMemory('prefetch-fts-' + suffix), Crypto.generateSymmetricKey(256), { maxBytes: 1024 * 1024, bodyDays: 30 })
  await cache.initialize()
  let raw: string | null = null
  const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
  const account = store.save({ id: 'e'.repeat(32), provider: 'microsoft', address: 'fixture@example.test', name: 'Offline', clientId: '11111111-2222-4333-8444-555555555555', tenant: 'common', readOnly: true, createdAt: 1 }, { accessToken: 'synthetic-access-token' })
  __installMailCacheForTests(cache)
  const jobs: Array<{ id: string; task: ReturnType<typeof deferred<ExternalMessage>> }> = []
  const adapter: ExternalAdapter = { ...imapAdapter, get: async (_session, _folder, id) => { const task = deferred<ExternalMessage>(); jobs.push({ id, task }); return task.promise } }
  const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
  const folder = 'synthetic-inbox', scope = service.cacheScope(account.id)
  const body = (id: string, value: string): ExternalMessage => ({ id, folderId: folder, fromAddress: 'sender@example.test', subject: 'Synthetic', bodyText: value, receivedAt: new Date().toISOString(), isRead: false, isFlagged: false, hasAttachments: false })
  const stored = (id: string) => cachedValue<ExternalMessage>(scope, externalCacheId(folder, id), 'body')
  try {
    // A late idle read of a mutable Graph ID must not overwrite a forced refresh.
    const old = capture(service.prefetchForReader(account.id, folder, 'race'))
    await waitFor(() => jobs.length === 1)
    const fresh = capture(service.getForReader(account.id, folder, 'race', true))
    await waitFor(() => jobs.length === 2)
    jobs[1].task.resolve(body('race', 'new'))
    check((await fresh).result?.bodyText === 'new', 'foreground forced refresh returns the newer body')
    check((await stored('race'))?.bodyText === 'new', 'newer body is cached before the old prefetch completes')
    jobs[0].task.resolve(body('race', 'old'))
    check(cancelled((await old).error), 'late prefetch is rejected after a foreground read supersedes it')
    check((await stored('race'))?.bodyText === 'new', 'late prefetch cannot overwrite the foreground cache entry')

    // Foreground opens keep independent cancellation from an already-running idle read.
    let stop = false
    const idle = capture(service.prefetchForReader(account.id, folder, 'cancel', () => stop))
    await waitFor(() => jobs.length === 3)
    const reader = capture(service.getForReader(account.id, folder, 'cancel'))
    await waitFor(() => jobs.length === 4)
    stop = true; jobs[2].task.resolve(body('cancel', 'cancelled idle'))
    check(cancelled((await idle).error), 'cancelled prefetch does not return or persist its result')
    jobs[3].task.resolve(body('cancel', 'reader survives'))
    check((await reader).result?.bodyText === 'reader survives', 'foreground open does not inherit idle-prefetch cancellation')
    check((await stored('cancel'))?.bodyText === 'reader survives', 'independent foreground read stores its body')

    // A later idle request joins an existing user read, never superseding it.
    const active = capture(service.getForReader(account.id, folder, 'join', true))
    await waitFor(() => jobs.length === 5)
    let cancelJoin = false
    const join = capture(service.prefetchForReader(account.id, folder, 'join', () => cancelJoin))
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    check(jobs.length === 5, 'later prefetch shares the active foreground result without another provider request')
    cancelJoin = true; jobs[4].task.resolve(body('join', 'foreground'))
    check((await active).result?.bodyText === 'foreground', 'later cancelled prefetch cannot supersede the foreground version')
    check(cancelled((await join).error), 'joined prefetch still respects its own cancellation')
    check((await stored('join'))?.bodyText === 'foreground', 'joined prefetch leaves the foreground cache intact')

    // Completed prefetches become ordinary encrypted reader hits.
    const warm = capture(service.prefetchForReader(account.id, folder, 'warm'))
    await waitFor(() => jobs.length === 6)
    jobs[5].task.resolve(body('warm', 'warmed'))
    check(!(await warm).error, 'idle prefetch completes successfully')
    check((await service.getForReader(account.id, folder, 'warm')).bodyText === 'warmed' && jobs.length === 6, 'reader uses a completed prefetch without another provider request')

    // The request guard is evaluated again inside the serialized native write.
    const held = deferred<void>(); let entered = false
    const blocker = (cache as any).serial(async () => { entered = true; await held.promise }) as Promise<void>
    await waitFor(() => entered)
    let current = true
    const queued = cacheExternalBody(scope, { ...body('queued', 'obsolete'), accountId: account.id }, cacheGeneration(scope), () => current)
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    current = false; held.resolve(); await blocker
    check(!await queued, 'queued cache write rechecks the request version inside the write gate')
    check(!await stored('queued'), 'superseded queued write creates no body record')
    check((service as any).readerFlights.size === 0 && (service as any).readerVersions.size === 0, 'completed and cancelled flights release all in-memory version guards')
    await cache.flushAccesses()
    Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, realKeychainReads: 0, realStorageWrites: 0, productionDatabaseAccesses: 0, syntheticProviderReads: jobs.length })
  } finally { __installMailCacheForTests(undefined) }
}
main().catch(error => { __installMailCacheForTests(undefined); Script.exit({ error: error instanceof Error ? error.message : 'prefetch_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, realKeychainReads: 0, realStorageWrites: 0 }) })
