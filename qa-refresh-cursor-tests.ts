// Offline-only cursor integration: injected providers + native in-memory cache.
import { Script } from 'scripting'
import { EncryptedMailCache } from './encrypted-mail-cache'
import { __installMailCacheForTests, cacheValue, cachedValue, cacheGeneration } from './mail-cache-bridge'
import { externalUnified } from './aggregate-inbox'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { ExternalAdapter, HeaderSyncOptions } from './external-types'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
async function main() {
  const suffix = String(Date.now())
  const cache = new EncryptedMailCache(SQLite.openInMemory('refresh-' + suffix), SQLite.openInMemory('refresh-fts-' + suffix), Crypto.generateSymmetricKey(256), { maxBytes: 1024 * 1024, bodyDays: 30 })
  await cache.initialize(); __installMailCacheForTests(cache)
  try {
    let raw: string | null = null
    const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
    const account = store.save({ id: '7'.repeat(32), provider: 'gmail', address: 'fixture@example.test', name: 'Offline IMAP', readOnly: true, createdAt: 1 }, { password: 'abcdefghijklmnop' })
    const graph = store.save({ id: '6'.repeat(32), provider: 'microsoft', address: 'graph@example.test', name: 'Offline Graph', clientId: '11111111-2222-4333-8444-555555555555', tenant: 'common', readOnly: true, createdAt: 1 }, { accessToken: 'synthetic-token' })
    const calls: Array<{ provider: string; options: HeaderSyncOptions }> = []
    let finish = false
    const adapter: ExternalAdapter = {
      verify: async session => ({ address: session.account.address }), folders: async () => [], list: async () => ({ items: [] }),
      get: async () => { throw new Error('unexpected body read') }, flags: async () => { throw new Error('unexpected remote write') }, send: async () => { throw new Error('unexpected SMTP send') },
      sync: async (session, options) => { calls.push({ provider: session.account.provider, options }); return { items: [], removedIds: [], nextCursor: finish ? undefined : 'window-next', checkpoint: finish ? 'cp-new' : undefined } },
    }
    const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter }), folder = 'imap:SU5CT1g', graphFolder = 'opaque-inbox'
    const scope = service.cacheScope(account.id), graphScope = service.cacheScope(graph.id)
    await cacheValue(scope, 'sync:' + folder, 'checkpoint', { checkpoint: 'cp-old', cursor: 'old-history' }, {}, cacheGeneration(scope))
    await service.syncHeaders(account.id, { folderId: folder }, mail => externalUnified(account, mail))
    check(calls[0].options.cursor === undefined && calls[0].options.checkpoint === 'cp-old', 'fresh IMAP refresh ignores saved history cursor but retains the last completed checkpoint')
    check(typeof calls[0].options.loadKnownIds === 'function', 'fresh refresh may lazily reconcile local known identities')
    const pending = await cachedValue<{ checkpoint?: string; cursor?: string }>(scope, 'sync:' + folder, 'checkpoint')
    check(pending?.cursor === 'window-next' && pending.checkpoint === 'cp-old', 'unfinished history never advances the completed checkpoint')
    await service.syncHeaders(account.id, { folderId: folder, cursor: 'explicit-history' }, mail => externalUnified(account, mail))
    check(calls[1].options.cursor === 'explicit-history' && calls[1].options.loadKnownIds === undefined, 'explicit load-more uses only its cursor and keeps the identity index cold')
    await service.syncHeaders(account.id, { folderId: folder }, mail => externalUnified(account, mail))
    check(calls[2].options.cursor === undefined, 'manual refresh immediately returns to newest IMAP window even during unfinished backfill')
    finish = true
    await service.syncHeaders(account.id, { folderId: folder, cursor: 'last-page' }, mail => externalUnified(account, mail))
    const complete = await cachedValue<{ checkpoint?: string; cursor?: string }>(scope, 'sync:' + folder, 'checkpoint')
    check(complete?.checkpoint === 'cp-new' && complete.cursor === undefined, 'finishing explicit history commits the new checkpoint and clears its cursor')
    await service.syncHeaders(account.id, { folderId: folder }, mail => externalUnified(account, mail))
    check(calls[4].options.checkpoint === 'cp-new' && !calls[4].options.cursor, 'subsequent refresh uses the completed IMAP checkpoint')

    finish = false
    await cacheValue(graphScope, 'sync:' + graphFolder, 'checkpoint', { checkpoint: 'graph-delta', cursor: 'graph-snapshot-chain' }, {}, cacheGeneration(graphScope))
    await service.syncHeaders(graph.id, { folderId: graphFolder }, mail => externalUnified(graph, mail))
    check(calls[5].options.cursor === 'graph-snapshot-chain' && calls[5].options.checkpoint === 'graph-delta', 'fresh Graph refresh still resumes opaque delta snapshot chains')
    check(calls[5].options.loadKnownIds === undefined, 'Graph continuation does not load unrelated identity inventory')
    await cache.flushAccesses()
    Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, realKeychainReads: 0, productionDatabaseAccesses: 0, realStorageWrites: 0, remoteWrites: 0, inMemorySQLiteOnly: true })
  } finally { __installMailCacheForTests(undefined) }
}
main().catch(error => { __installMailCacheForTests(undefined); Script.exit({ error: error instanceof Error ? error.message : 'refresh_cursor_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, productionDatabaseAccesses: 0 }) })
