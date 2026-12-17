// Offline regression for the unified-inbox folder resolution boundary.
// Only in-memory storage and stub adapters; never touches real network,
// Keychain, Storage, TLS, SMTP or any provider.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { ExternalAccount, ExternalAdapter, ExternalFolder, ExternalMailError } from './external-types'
import { ExternalAccountStore, SecureAccountStorage } from './external-store'
import { ExternalMailService } from './external-service'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
async function rejects(action: () => Promise<unknown>, predicate: (error: unknown) => boolean, label: string) {
  let error: unknown
  try { await action() } catch (caught) { error = caught }
  check(error !== undefined && predicate(error), label)
}

class MemoryStorage implements SecureAccountStorage {
  data: string | null = null
  get(_key: string): string | null { return this.data }
  set(_key: string, value: string): boolean { this.data = value; return true }
}
function newStore() { return new ExternalAccountStore(new MemoryStorage()) }

function msAccount(overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  return { id: 'a'.repeat(32), provider: 'microsoft', address: 'owner@example.com', name: 'Offline Microsoft', clientId: '12345678-1234-1234-1234-123456789abc', tenant: 'common', readOnly: false, createdAt: 1, ...overrides }
}
function imapAccount(provider: 'imap' | 'qq' | 'gmail', overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  const at = String.fromCharCode(64)
  const address = provider === 'qq' ? 'mailer' + at + 'qq.com' : provider === 'gmail' ? 'mailer' + at + 'gmail.com' : 'mailer' + at + 'example.com'
  return { id: 'b'.repeat(32), provider, address, name: 'Offline ' + provider, imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1, ...overrides }
}
function stubAdapter(overrides: Partial<ExternalAdapter> = {}): ExternalAdapter {
  return {
    verify: async () => ({ address: 'offline@example.com' }),
    folders: async () => { throw new Error('folders must never be called from inbox()') },
    list: async () => ({ items: [] }),
    get: async (_session, folderId, id) => ({ id, folderId, fromAddress: 'sender@example.net', subject: '', isRead: false, isFlagged: false, hasAttachments: false }),
    flags: async () => {},
    send: async () => ({ accepted: true }),
    ...overrides,
  }
}

async function main() {
  const canonicalInbox = `imap:${Buffer.from('INBOX').toString('base64url')}`
  check(canonicalInbox === 'imap:SU5CT1g', 'canonical IMAP inbox id is imap:SU5CT1g')

  // 1) Microsoft: the adapter's real opaque folder id flows through the service once.
  {
    const store = newStore()
    const saved = store.save(msAccount(), { accessToken: 'fake-token' })
    const realFolder: ExternalFolder = { id: 'AAMkAGVkLTRlYWwtZm9sZGVy', name: 'Inbox' }
    let calls = 0; let sawProvider = ''
    const service = new ExternalMailService(store, {
      imap: stubAdapter(),
      microsoft: stubAdapter({ inbox: async session => { calls++; sawProvider = session.account.provider; return realFolder } }),
    })
    const folder = await service.inbox(saved.id)
    check(folder.id === realFolder.id && folder.name === 'Inbox', 'service returns the microsoft adapter real folder id')
    check(calls === 1 && sawProvider === 'microsoft', 'service calls microsoft adapter.inbox exactly once with the microsoft session')
  }

  // 2) Microsoft with no adapter implementation: strict failure, never a canonical fallback.
  {
    const store = newStore()
    const saved = store.save(msAccount(), { accessToken: 'fake-token' })
    const service = new ExternalMailService(store, { imap: stubAdapter(), microsoft: stubAdapter() })
    await rejects(() => service.inbox(saved.id), error => error instanceof ExternalMailError && error.code === 'protocol', 'fail strictly when the microsoft adapter lacks inbox')
  }

  // 3) Non-microsoft providers: canonical INBOX with no directory scan and no adapter.inbox call.
  for (const provider of ['imap', 'qq', 'gmail'] as const) {
    const store = newStore()
    const saved = store.save(imapAccount(provider), { password: 'app-password' })
    let folderCalls = 0; let inboxCalls = 0
    const adapter = stubAdapter({
      folders: async () => { folderCalls++; return [{ id: 'imap:OTHER', name: 'Archive' }] },
      inbox: async () => { inboxCalls++; return { id: 'imap:OTHER', name: 'Archive' } },
    })
    const service = new ExternalMailService(store, { imap: adapter, microsoft: stubAdapter() })
    const folder = await service.inbox(saved.id)
    check(folder.id === canonicalInbox && folder.name === 'INBOX', `return canonical INBOX for ${provider}`)
    check(folderCalls === 0 && inboxCalls === 0, `no directory or inbox adapter call for ${provider}`)
  }

  // 4) Unknown account id: rejected before any adapter is touched.
  {
    const store = newStore()
    store.save(imapAccount('imap'), { password: 'app-password' })
    let folderCalls = 0; let inboxCalls = 0
    const service = new ExternalMailService(store, {
      imap: stubAdapter({ folders: async () => { folderCalls++; return [] }, inbox: async () => { inboxCalls++; return { id: 'x', name: 'x' } } }),
      microsoft: stubAdapter({ inbox: async () => { inboxCalls++; return { id: 'x', name: 'x' } } }),
    })
    await rejects(() => service.inbox('0'.repeat(32)), error => error instanceof ExternalMailError && error.code === 'auth', 'reject unknown account id')
    check(folderCalls === 0 && inboxCalls === 0, 'unknown account never reaches an adapter')
  }

  // 5) Removed account: rejected before any adapter is touched.
  {
    const store = newStore()
    const saved = store.save(imapAccount('imap'), { password: 'app-password' })
    let folderCalls = 0
    const service = new ExternalMailService(store, { imap: stubAdapter({ folders: async () => { folderCalls++; return [] } }), microsoft: stubAdapter() })
    store.remove(saved.id)
    await rejects(() => service.inbox(saved.id), error => error instanceof ExternalMailError && error.code === 'auth', 'reject removed account id')
    check(folderCalls === 0, 'removed account never reaches an adapter')
  }

  // 6) Account replaced during resolve: post-action assertCurrent discards the result.
  {
    const store = newStore()
    const account = msAccount()
    const saved = store.save(account, { accessToken: 'fake-token' })
    let calls = 0
    const service = new ExternalMailService(store, {
      imap: stubAdapter(),
      microsoft: stubAdapter({ inbox: async () => { calls++; store.save(account, { accessToken: 'rotated-token' }); return { id: 'AAMk-real', name: 'Inbox' } } }),
    })
    await rejects(() => service.inbox(saved.id), error => error instanceof ExternalMailError && error.code === 'auth', 'discard inbox result if the account was replaced during resolve')
    check(calls === 1, 'replacement is detected after the single adapter call')
  }

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, nativePagePresentations: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'unified inbox offline test failed', checksPassed: checks.length, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }))
