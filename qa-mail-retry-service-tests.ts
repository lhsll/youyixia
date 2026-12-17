// Offline-only service-level retry checks. Synthetic accounts, memory SQLite cache,
// injected TLS-free adapter and immediate virtual backoff: no real network, Keychain,
// Storage, cache database or mail provider is touched.
import { Script } from 'scripting'
import { EncryptedMailCache } from './encrypted-mail-cache'
import { __installMailCacheForTests, invalidateLocalScope } from './mail-cache-bridge'
import { externalUnified } from './aggregate-inbox'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { ExternalAdapter, ExternalDraft, ExternalMailError, ExternalMessage } from './external-types'
import { MailTimeoutError, __setMailRetryTestHooks } from './mail-network-retry'

const checks: string[] = []
function ok(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function timeoutError(reason: 'NET_TIMEOUT' | 'TLS_TIMEOUT' | 'READ_TIMEOUT' | 'WRITE_TIMEOUT' = 'NET_TIMEOUT') {
  return new MailTimeoutError(reason, `synthetic ${reason}`)
}
function memoryStore() {
  let raw: string | null = null
  return new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
}
function imapAccount(store: ExternalAccountStore) {
  return store.save({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Synthetic IMAP', readOnly: false, createdAt: 1 }, { password: 'abcdefghijklmnop' })
}
function graphAccount(store: ExternalAccountStore) {
  return store.save({ id: 'b'.repeat(32), provider: 'microsoft', address: 'fixture@example.com', name: 'Synthetic Graph', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: false, createdAt: 1 }, { accessToken: 'offline-token', expiresAt: Date.now() + 3600000 })
}
const folder = 'imap:SU5CT1g'
const graphFolder = 'inbox'
function mailFixture(): ExternalMessage {
  return { id: '5:1', folderId: folder, fromAddress: 'sender@example.net', subject: 'Synthetic retry fixture', bodyText: 'Offline body', isRead: false, isFlagged: false, hasAttachments: false }
}
function draftFixture(): ExternalDraft {
  return { to: ['friend@example.net'], cc: [], bcc: [], subject: 'Offline retry check', body: 'No real email is sent.' }
}
function baseAdapter(overrides: Partial<ExternalAdapter>): ExternalAdapter {
  return {
    verify: async session => ({ address: session.account.address }),
    folders: async () => [{ id: folder, name: 'INBOX' }],
    list: async () => ({ items: [mailFixture()] }),
    get: async () => mailFixture(),
    flags: async () => {},
    send: async () => ({ accepted: true }),
    ...overrides,
  }
}
async function main() {
  const suffix = String(Date.now())
  const cache = new EncryptedMailCache(SQLite.openInMemory('retry-' + suffix), SQLite.openInMemory('retry-fts-' + suffix), Crypto.generateSymmetricKey(256), { maxBytes: 1024 * 1024, bodyDays: 30 })
  await cache.initialize()
  __installMailCacheForTests(cache)

  let delays: number[] = []
  let onSleep: (delay: number) => void | Promise<void> = () => {}
  const restoreSleep = __setMailRetryTestHooks({ sleep: async delay => { delays.push(delay); await onSleep(delay) } })
  const reset = () => { delays = []; onSleep = () => {} }

  try {
    // folders: two typed NET_TIMEOUTs, then success -> exactly three attempts / 1s + 2s.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ folders: async () => { calls++; if (calls <= 2) throw timeoutError(); return [{ id: folder, name: 'INBOX' }] } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      const result = await service.folders(account.id)
      ok(calls === 3 && result[0]?.id === folder, 'folders retries typed NET_TIMEOUT and succeeds on third attempt')
      ok(delays.join(',') === '1000,2000', 'folders uses bounded 1s then 2s backoff')
    }

    // list: three typed NET_TIMEOUTs -> bounded at three attempts, no fourth.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ list: async () => { calls++; throw timeoutError() } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.list(account.id, { folderId: folder }) } catch (error) { caught = error }
      ok(calls === 3, 'list stops after exactly three typed timeout attempts')
      ok(delays.join(',') === '1000,2000', 'list never schedules a fourth wait')
      ok(caught instanceof ExternalMailError && caught.code === 'network', 'exhausted list keeps the fixed network category')
    }

    // get: one typed timeout then success -> two attempts.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ get: async () => { calls++; if (calls === 1) throw timeoutError('READ_TIMEOUT'); return mailFixture() } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      const result = await service.get(account.id, folder, '5:1')
      ok(calls === 2 && result.id === '5:1' && delays.join(',') === '1000', 'get retries one typed read timeout with a single 1s wait')
    }

    // Plain network errors are not typed timeouts and must not be replayed.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ list: async () => { calls++; throw new ExternalMailError('network', 'synthetic plain network failure') } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.list(account.id, { folderId: folder }) } catch (error) { caught = error }
      ok(calls === 1 && caught instanceof ExternalMailError, 'untyped network errors are never automatically replayed')
      ok(delays.length === 0, 'untyped network errors schedule no backoff')
    }

    // Graph: no service-level IMAP retry, even for typed NET_TIMEOUT.
    {
      reset(); const store = memoryStore(); const account = graphAccount(store)
      let calls = 0
      const adapter = baseAdapter({ list: async () => { calls++; throw timeoutError() } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.list(account.id, { folderId: graphFolder }) } catch (error) { caught = error }
      ok(calls === 1 && caught instanceof MailTimeoutError, 'Microsoft Graph list is called once with no automatic retry')
      ok(delays.length === 0, 'Graph failure uses no retry backoff')
    }

    // Credential replacement during backoff prevents the next socket/attempt.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ folders: async () => { calls++; throw timeoutError() } })
      onSleep = () => { store.save(account, { password: 'replacement-during-backoff' }) }
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.folders(account.id) } catch (error) { caught = error }
      ok(calls === 1, 'credential replacement during backoff prevents a second adapter call')
      ok(caught instanceof ExternalMailError && caught.code === 'auth', 'credential replacement during backoff surfaces the fixed auth category')
    }

    // Account removal during backoff prevents the next attempt.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ list: async () => { calls++; throw timeoutError() } })
      onSleep = () => { store.remove(account.id) }
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.list(account.id, { folderId: folder }) } catch (error) { caught = error }
      ok(calls === 1, 'account removal during backoff prevents a second adapter call')
      ok(caught instanceof ExternalMailError && caught.code === 'auth', 'account removal during backoff surfaces the fixed auth category')
    }

    // Caller cancellation during backoff prevents the next attempt.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0; let cancelled = false
      const adapter = baseAdapter({ list: async () => { calls++; throw timeoutError() } })
      onSleep = () => { cancelled = true }
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.list(account.id, { folderId: folder }, () => cancelled) } catch (error) { caught = error }
      ok(calls === 1, 'cancellation during backoff prevents a second adapter call')
      ok(caught instanceof ExternalMailError && caught.code === 'cancelled', 'cancellation during backoff surfaces the fixed cancelled category')
    }

    // Concurrent getForReader callers share one in-flight retry chain.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let calls = 0
      const adapter = baseAdapter({ get: async () => { calls++; if (calls === 1) throw timeoutError('READ_TIMEOUT'); return mailFixture() } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      const [first, second] = await Promise.all([
        service.getForReader(account.id, folder, '5:1'),
        service.getForReader(account.id, folder, '5:1'),
      ])
      ok(calls === 2, 'concurrent reader requests share one retry chain instead of duplicating attempts')
      ok(first.bodyText === 'Offline body' && second.bodyText === 'Offline body', 'both concurrent readers receive the shared successful result')
      ok(first === second || first.bodyText === second.bodyText, 'shared reader result remains consistent for both callers')
    }

    // Write paths are called exactly once even for a retryable typed timeout.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let flagsCalls = 0
      const adapter = baseAdapter({ flags: async () => { flagsCalls++; throw timeoutError('NET_TIMEOUT') } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.flags(account.id, folder, '5:1', { isRead: true }) } catch (error) { caught = error }
      ok(flagsCalls === 1 && caught instanceof MailTimeoutError, 'flags write timeout is not retried')
    }
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let moveCalls = 0
      const adapter = baseAdapter({ moveSpecial: async () => { moveCalls++; throw timeoutError('NET_TIMEOUT') } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.moveSpecial(account.id, folder, '5:1', 'archive') } catch (error) { caught = error }
      ok(moveCalls === 1 && caught instanceof MailTimeoutError, 'move timeout is not retried')
    }
    {
      reset(); const store = memoryStore(); const account = imapAccount(store)
      let sendCalls = 0
      const adapter = baseAdapter({ send: async () => { sendCalls++; throw timeoutError('NET_TIMEOUT') } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      let caught: unknown
      try { await service.send(account.id, draftFixture()) } catch (error) { caught = error }
      ok(sendCalls === 1 && caught instanceof MailTimeoutError, 'send timeout is not retried')
      ok(!service.pending(account), 'definitive pre-DATA timeout still releases the pending-send lock')
    }

    // Sync/attachment adapters are retried, without duplicating local commits.
    {
      reset(); const store = memoryStore(); const account = imapAccount(store); let calls = 0
      const adapter = baseAdapter({ sync: async () => { calls++; if (calls === 1) throw timeoutError('READ_TIMEOUT'); return { items: [mailFixture()], removedIds: [], checkpoint: 'cp-retry' } } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      const page = await service.syncHeaders(account.id, { folderId: folder }, mail => externalUnified(account, mail))
      ok(calls === 2 && page.items[0]?.accountId === account.id && delays.join(',') === '1000', 'header sync retries adapter timeout and commits an account-bound page')
    }
    {
      reset(); const store = memoryStore(); const account = imapAccount(store); let calls = 0
      const item = { id: '0', filename: 'offline.bin', contentType: 'application/octet-stream', size: 2 }
      const mail = { ...mailFixture(), accountId: account.id, hasAttachments: true, attachments: [item] }
      const adapter = baseAdapter({ attachment: async () => { calls++; if (calls === 1) throw timeoutError(); return new Uint8Array([1, 2]) } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      const bytes = await service.attachment(account.id, mail, item)
      ok(calls === 2 && bytes.byteLength === 2 && delays.join(',') === '1000', 'explicit attachment fallback retries only the provider read')
    }
    {
      reset(); const store = memoryStore(); const account = imapAccount(store); let calls = 0
      const adapter = baseAdapter({ sync: async () => { calls++; throw timeoutError() } })
      const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
      onSleep = () => { invalidateLocalScope(service.cacheScope(account.id)) }
      let caught: unknown
      try { await service.syncHeaders(account.id, { folderId: folder }, mail => externalUnified(account, mail)) } catch (error) { caught = error }
      ok(calls === 1 && caught instanceof ExternalMailError && caught.code === 'cancelled', 'cache invalidation during backoff prevents old sync from acquiring a fresh generation')
    }
    Script.exit({
      passed: checks.length,
      checks,
      liveNetworkRequests: 0,
      realKeychainReads: 0,
      realStorageWrites: 0,
      persistentDatabases: 0,
      smtpSends: 0,
      memorySQLiteOnly: true,
    })
  } finally {
    restoreSleep()
    __installMailCacheForTests(undefined)
  }
}
main().catch(error => {
  __installMailCacheForTests(undefined)
  Script.exit({ failed: true, reason: 'offline mail retry service suite failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, realKeychainReads: 0, realStorageWrites: 0, persistentDatabases: 0 })
})