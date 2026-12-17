// Offline aggregate inbox tests: fake sources, in-memory account store, and mocked Graph only.
import { Script } from 'scripting'
import { AggregateInboxEngine, AggregateSource, UnifiedMail, externalUnified, unifiedKey } from './aggregate-inbox'
import { ExternalAccount, ExternalAdapter, ExternalMailError, ExternalMessage } from './external-types'
import { ExternalAccountStore, SecureAccountStorage } from './external-store'
import { ExternalMailService } from './external-service'
import { validateAccount } from './external-validation'
import { __setMicrosoftTestHooks, microsoftAdapter } from './external-microsoft'

const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
async function rejects(action: () => unknown | Promise<unknown>, predicate: (error: unknown) => boolean, name: string) {
  let caught: unknown
  try { await action() } catch (error) { caught = error }
  check(caught !== undefined && predicate(caught), name)
}
class MemoryStorage implements SecureAccountStorage {
  raw: string | null = null
  get(_key: string) { return this.raw }
  set(_key: string, value: string) { this.raw = value; return true }
}
function extAccount(id = 'a'.repeat(32)): ExternalAccount {
  return validateAccount({ id, provider: 'imap', address: `person${id[0]}@example.com`, name: 'Fixture IMAP', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 })
}
function graphAccount(id = 'b'.repeat(32)): ExternalAccount {
  return validateAccount({ id, provider: 'microsoft', address: 'graph@example.com', name: 'Graph fixture', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: true, createdAt: 1 })
}
function unified(sourceId: string, messageId: string, at: string, read = false, flagged = false): UnifiedMail {
  return { key: unifiedKey(sourceId, 'INBOX', messageId), sourceId, sourceKind: 'external', provider: 'imap', accountId: sourceId, accountLabel: sourceId, folderId: 'INBOX', messageId, receivedAt: at, isRead: read, isFlagged: flagged, subject: messageId, fromAddress: 'sender@example.com', snippet: '' }
}
const noopAdapter: ExternalAdapter = {
  verify: async session => ({ address: session.account.address }), folders: async () => [], list: async () => ({ items: [] }),
  get: async (_session, folderId, id) => ({ id, folderId, fromAddress: '', subject: '', isRead: false, isFlagged: false, hasAttachments: false }),
  flags: async () => {}, send: async () => ({ accepted: true }),
}
async function main() {
  check(unifiedKey('one', 'INBOX', '42') !== unifiedKey('two', 'INBOX', '42'), 'composite identity keeps same provider message ID in different accounts distinct')
  const personal = extAccount('a'.repeat(32))
  const external: ExternalMessage = { id: 'same-id', folderId: 'INBOX', fromAddress: 'a@example.com', subject: 'hello', bodyText: 'private body', bodyHtml: '<p>private</p>', isRead: false, isFlagged: false, hasAttachments: false }
  const summary = externalUnified(personal, external)
  check(summary.accountId === personal.id && summary.sourceId === `external:${personal.id}` && !summary.externalMail?.bodyText && !summary.externalMail?.bodyHtml, 'external headers are explicitly bound to account and exclude full body content')

  const requested: Array<string | number | undefined> = []
  let aPage = 0
  const srcA: AggregateSource = { id: 'A', kind: 'external', provider: 'imap', accountLabel: 'A', fetch: async cursor => {
    requested.push(cursor)
    aPage++
    return aPage === 1 ? { items: [unified('A', 'a1', '2026-11-28T10:00:00Z')], nextCursor: 'A:next' } : { items: [unified('A', 'a2', '2026-11-28T08:00:00Z')] }
  } }
  const srcB: AggregateSource = { id: 'B', kind: 'external', provider: 'imap', accountLabel: 'B', fetch: async cursor => { requested.push(cursor); return { items: [unified('B', 'b1', '2026-11-28T09:00:00Z')] } } }
  const engine = new AggregateInboxEngine([srcA, srcB], 'all', 2)
  const first = await engine.loadPage()
  check(first.items.map(x => x.messageId).join(',') === 'a1,b1' && first.hasMore, 'first aggregate page is globally newest-first while retaining source cursor')
  const second = await engine.loadPage()
  check(second.items.map(x => x.messageId).join(',') === 'a2' && !second.hasMore, 'next page fetches only the exhausted source and completes')
  check(requested.length === 3 && requested[0] === undefined && requested[1] === undefined && requested[2] === 'A:next', 'provider cursors remain isolated and are passed through verbatim')

  const filtered = new AggregateInboxEngine([{ id: 'filter', kind: 'seek', provider: 'seek', accountLabel: 'Seek', fetch: async () => ({ items: [unified('filter', 'read', '2026-11-28T10:00:00Z', true), unified('filter', 'unread', '2026-11-28T09:00:00Z', false)] }) }], 'unread', 1)
  check((await filtered.loadPage()).items.map(x => x.messageId).join(',') === 'unread', 'unread filter continues past read rows to fill the visible page')
  const starred = new AggregateInboxEngine([{ id: 'star', kind: 'seek', provider: 'seek', accountLabel: 'Seek', fetch: async () => ({ items: [unified('star', 'plain', '2026-11-28T10:00:00Z'), unified('star', 'flagged', '2026-11-28T09:00:00Z', true, true)] }) }], 'starred', 10)
  check((await starred.loadPage()).items.map(x => x.messageId).join(',') === 'flagged', 'starred filter includes only flagged messages')

  const partial = new AggregateInboxEngine([
    { id: 'ok', kind: 'seek', provider: 'seek', accountLabel: 'Seek', fetch: async () => ({ items: [unified('ok', 'survivor', '2026-11-28T10:00:00Z')] }) },
    { id: 'bad', kind: 'external', provider: 'gmail', accountLabel: 'Gmail', fetch: async () => { throw new Error('provider unavailable') } },
  ], 'all', 10)
  const partialResult = await partial.loadPage()
  check(partialResult.items.length === 1 && partialResult.items[0].messageId === 'survivor' && partialResult.errors[0]?.sourceId === 'bad', 'one account failure leaves healthy sources visible and clearly reports partial failure')

  let releaseSlow: () => void = () => {}
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
  const frames: Array<{ ids: string[]; syncing: string[] }> = []
  const progressive = new AggregateInboxEngine([
    { id: 'fast', kind: 'seek', provider: 'seek', accountLabel: 'Fast', fetch: async () => ({ items: [unified('fast', 'f1', '2026-11-28T10:00:00Z')] }) },
    { id: 'slow', kind: 'seek', provider: 'seek', accountLabel: 'Slow', fetch: async () => { await slowGate; return { items: [unified('slow', 's1', '2026-11-28T09:00:00Z')] } } },
  ], 'all', 10)
  const progressiveDone = progressive.loadPage(progress => frames.push({ ids: progress.items.map(item => item.messageId), syncing: progress.syncing.map(item => item.sourceId) }))
  for (let tick = 0; tick < 20 && !frames.some(frame => frame.ids.includes('f1')); tick++) await new Promise<void>(resolve => setTimeout(resolve, 1))
  check(frames.some(frame => frame.ids.includes('f1') && frame.syncing.includes('slow')), 'fast source paints before the slow source resolves while the slow source stays marked syncing')
  releaseSlow()
  const progressiveResult = await progressiveDone
  check(progressiveResult.items.map(item => item.messageId).join(',') === 'f1,s1', 'progressive frames leave the final merged page intact')

  let releaseNewer: () => void = () => {}
  const newerGate = new Promise<void>(resolve => { releaseNewer = resolve })
  const bulk = Array.from({ length: 25 }, (_, index) => unified('bulk', `bulk-${index}`, new Date(Date.parse('2026-11-28T10:00:00Z') - index * 60000).toISOString()))
  const pageFrames: string[][] = []
  const pageEngine = new AggregateInboxEngine([
    { id: 'bulk', kind: 'seek', provider: 'seek', accountLabel: 'Bulk', fetch: async () => ({ items: bulk }) },
    { id: 'newer', kind: 'seek', provider: 'seek', accountLabel: 'Newer', fetch: async () => { await newerGate; return { items: [unified('newer', 'newest', '2026-11-28T11:00:00Z')] } } },
  ], 'all', 20)
  const firstPagePromise = pageEngine.loadPage(progress => pageFrames.push(progress.items.map(item => item.messageId)))
  for (let tick = 0; tick < 20 && !pageFrames.some(frame => frame.length === 20); tick++) await new Promise<void>(resolve => setTimeout(resolve, 1))
  check(pageFrames.some(frame => frame.length === 20 && frame.every(id => id.startsWith('bulk-'))), 'provisional frame may show only the fast source before the slow source resolves')
  releaseNewer()
  const firstPage = await firstPagePromise
  check(firstPage.items.length === 20 && firstPage.items[0].messageId === 'newest', 'final first page still includes the newer slow-source message after a full provisional frame')
  const secondPage = await pageEngine.loadPage()
  const seen = [...firstPage.items, ...secondPage.items].map(item => item.messageId)
  check(seen.length === 26 && new Set(seen).size === 26 && secondPage.items.every(item => !firstPage.items.some(first => first.key === item.key)), 'provisional frames consume nothing, so the next page has no gap or duplicate')

  let active = 0; let maxActive = 0
  const many: AggregateSource[] = Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, kind: 'seek', provider: 'seek', accountLabel: `s${index}`, fetch: async () => {
    active++; maxActive = Math.max(maxActive, active); await new Promise<void>(resolve => setTimeout(() => resolve(), 2)); active--
    return { items: [unified(`s${index}`, `m${index}`, `2026-11-28T${String(20 - index).padStart(2, '0')}:00:00Z`)] }
  } }))
  await new AggregateInboxEngine(many, 'all', 3).loadPage()
  check(maxActive <= 3 && maxActive > 1, 'initial source fan-out is parallel but bounded to three connections')

  const store = new ExternalAccountStore(new MemoryStorage())
  const saved = store.save(personal, { password: 'fixture-only' })
  let foldersCalled = 0
  const imapAdapter: ExternalAdapter = { ...noopAdapter, folders: async () => { foldersCalled++; return [{ id: 'INBOX', name: 'INBOX' }, { id: 'folder-1', name: 'Boîte de réception' }] } }
  const service = new ExternalMailService(store, { imap: imapAdapter, microsoft: noopAdapter })
  const canonical = await service.inbox(saved.id)
  check(canonical.id === 'imap:SU5CT1g' && canonical.name === 'INBOX', 'IMAP inbox returns the canonical protocol INBOX id regardless of localized labels')
  check(foldersCalled === 0, 'IMAP inbox does not scan the folder directory or guess a localized name')
  const inFlight = store.session(saved.id)
  store.remove(saved.id)
  await rejects(() => Promise.resolve().then(() => store.assertCurrent(inFlight)), e => e instanceof ExternalMailError && e.code === 'auth', 'removed account invalidates its in-flight aggregate session')

  const graphStore = new ExternalAccountStore(new MemoryStorage())
  const graphSaved = graphStore.save(graphAccount(), { accessToken: 'offline-token' })
  const requests: string[] = []
  const restore = __setMicrosoftTestHooks({ fetch: (async (input: any) => {
    const url = String(input); requests.push(url)
    return { status: 200, ok: true, redirected: false, url, headers: { get: () => null }, json: async () => ({ id: 'AAMk-locale-independent-inbox', displayName: 'Posteingang' }) } as any
  }) as any })
  try {
    const graphService = new ExternalMailService(graphStore, { imap: noopAdapter, microsoft: microsoftAdapter })
    const folder = await graphService.inbox(graphSaved.id)
    check(folder.id === 'AAMk-locale-independent-inbox' && folder.name === 'Posteingang', 'Microsoft inbox returns actual opaque folder ID and localized display name')
    check(requests.length === 1 && /\/me\/mailFolders\/inbox\?/.test(requests[0]) && !requests[0].includes('AAMk-locale-independent-inbox'), 'Microsoft inbox request uses well-known locale-independent path without guessing folder ID')
  } finally { restore() }

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, realProviderRequests: 0, smtpRequests: 0, persistentWrites: 0 })
}
main().catch(() => Script.exit({ error: 'unified_inbox_offline_failed', passedBeforeFailure: checks.length, liveNetworkRequests: 0, keychainAccesses: 0, realProviderRequests: 0, smtpRequests: 0 }))
