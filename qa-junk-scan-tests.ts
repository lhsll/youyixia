// Offline only: synthetic provider, injected in-memory credential port, no database.
import { Script } from 'scripting'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { imapAdapter } from './external-imap'
import { ExternalAdapter, ExternalMessage, ExternalFolder, ExternalMailError, HeaderSyncOptions } from './external-types'
import { invalidateLocalScope } from './mail-cache-bridge'
import { JUNK_BODY_LIMIT, JUNK_CODE_NOTICE, JUNK_CODE_WINDOW_MS, JUNK_SCAN_INTERVAL_MS, junkFolder, junkCodeSummary, recentJunkHeader } from './mail-junk-scan'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
async function capture<T>(promise: Promise<T>) { try { return { result: await promise, error: undefined } } catch (error) { return { result: undefined, error } } }
async function waitFor(test: () => boolean) { for (let i = 0; i < 200; i++) { if (test()) return; await new Promise<void>(resolve => setTimeout(resolve, 5)) }; throw new Error('synthetic provider did not start') }
async function main() {
  const now = Date.now(), folder = 'synthetic-junk'
  const mail = (id: string, patch: Partial<ExternalMessage> = {}): ExternalMessage => ({ id, folderId: folder, fromAddress: 'sender@example.test', toAddress: 'fixture@example.test', subject: '您的登录验证码', bodyText: '验证码：482731', receivedAt: new Date(now - 30_000).toISOString(), isRead: false, isFlagged: false, hasAttachments: false, ...patch })
  check(junkFolder([{ id: 'trash', name: 'Trash' }]) === undefined, 'Trash is never mistaken for spam')
  check(junkFolder([{ id: folder, name: '[Gmail]/Spam' }])?.id === folder, 'Gmail Spam name resolves without a special-use flag')
  check(junkFolder([{ id: folder, name: 'INBOX.Junk' }])?.id === folder, 'nested IMAP Junk name resolves conservatively')
  check(junkFolder([{ id: folder, name: 'Junk Email' }])?.id === folder, 'Graph Junk Email name resolves')
  check(junkFolder([{ id: folder, name: '垃圾邮件' }])?.id === folder, 'localized Chinese Junk name resolves')
  check(junkFolder([{ id: 'a', name: 'Spam' }, { id: 'b', name: 'Junk' }]) === undefined, 'ambiguous names fail closed')
  check(junkFolder([{ id: folder, name: 'custom', specialUse: 'junk' }, { id: 'other', name: 'Spam' }])?.id === folder, 'server-declared Junk takes precedence')
  check(!junkFolder([{ id: 'a', name: 'custom', specialUse: 'junk' }, { id: 'b', name: 'custom2', specialUse: 'junk' }]), 'multiple server-declared folders fail closed')
  check(!junkFolder([{ id: 'a', name: 'Spam reports' }]), 'broad substring folder matching is rejected')
  check(!recentJunkHeader(mail('old', { receivedAt: new Date(now - 31 * 60_000).toISOString() }), now), 'old codes are not surfaced as recent')
  check(!recentJunkHeader(mail('future', { receivedAt: new Date(now + 2 * 60_000).toISOString() }), now), 'future-dated junk cannot indefinitely survive the time window')
  check(!recentJunkHeader(mail('unknown', { receivedAt: undefined }), now), 'undated junk fails closed')
  check(!junkCodeSummary(mail('multi', { bodyText: '验证码：482731\n安全码：652918' }), 'fixture@example.test', now), 'ambiguous codes are not surfaced')
  check(!junkCodeSummary(mail('forward', { subject: '普通通知', bodyText: '收到转发\n---------- Forwarded message ---------\n验证码：482731' }), 'fixture@example.test', now), 'forwarded old codes remain excluded by the existing extractor')
  check(junkCodeSummary(mail('html', { bodyText: undefined, bodyHtml: '<p>验证码：482731</p>' }), 'fixture@example.test', now)?.snippet === JUNK_CODE_NOTICE, 'HTML-only current code uses the existing local engine')

  let raw: string | null = null, syntheticWrites = 0
  const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; syntheticWrites++; return true } })
  const account = store.save({ id: '9'.repeat(32), provider: 'imap', address: 'fixture@example.test', name: 'Offline', imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 465 }, readOnly: true, createdAt: 1 }, { password: 'synthetic-app-password' })
  let folders: ExternalFolder[] = [{ id: folder, name: 'Junk', specialUse: 'junk' }]
  let headers = Array.from({ length: 30 }, (_, index) => mail('id-' + index, { bodyText: undefined }))
  let folderReads = 0, headerReads = 0, bodyReads = 0, remoteWrites = 0, listReads = 0
  let onFolder: (() => Promise<void>) | undefined, onBody: (() => Promise<void>) | undefined
  let headerOptions: HeaderSyncOptions | undefined, badIdentity = false
  const adapter: ExternalAdapter = {
    ...imapAdapter,
    folders: async () => { folderReads++; if (onFolder) await onFolder(); return folders },
    sync: async (_session, options) => { headerReads++; headerOptions = options; return { items: headers, removedIds: [], nextCursor: 'must-not-follow', checkpoint: 'must-not-save' } },
    list: async () => { listReads++; return { items: headers.slice(0, 20), nextCursor: 'must-not-follow' } },
    get: async () => { throw new Error('Junk must never use an unbounded ordinary body read') },
    getForJunk: async (_session, _folder, id) => { bodyReads++; if (onBody) await onBody(); return mail(badIdentity ? 'wrong-id' : id, { bodyHtml: '<img src="https://example.invalid/tracker">' }) },
    flags: async () => { remoteWrites++; throw new Error('forbidden remote write') },
    moveSpecial: async () => { remoteWrites++; throw new Error('forbidden remote write') },
    send: async () => { remoteWrites++; throw new Error('forbidden remote write') },
  }
  const service = new ExternalMailService(store, { imap: adapter, microsoft: adapter })
  const scope = service.cacheScope(account.id)
  const clear = () => { (service as any).junkScans.clear() }
  const first = await service.scanJunkCodes(account.id)
  check(first.length === JUNK_BODY_LIMIT && bodyReads === JUNK_BODY_LIMIT, 'at most five candidate bodies are fetched from the newest thirty headers')
  check(headerReads === 1 && folderReads === 1 && listReads === 0, 'IMAP uses a single bounded sync window, not unbounded list/search')
  check(!headerOptions?.checkpoint && !headerOptions?.cursor && !headerOptions?.loadKnownIds, 'Junk scan does not inherit or consume inbox/backfill state')
  check(first.every(item => item.accountId === account.id && item.folderId === folder && item.snippet === JUNK_CODE_NOTICE), 'summary identities retain original account/folder and a visible Junk warning')
  check(first.every(item => !item.bodyText && !item.bodyHtml && !item.attachments && !('code' in item)), 'only summaries escape the scan; body and raw code fields are not retained')
  check(!first.some(item => item.isRead), 'scan never fabricates read flags')
  first[0].subject = 'mutated by caller'
  const second = await service.scanJunkCodes(account.id)
  check(headerReads === 1 && bodyReads === JUNK_BODY_LIMIT && second[0].subject !== 'mutated by caller', 'two-minute throttle reuses isolated summaries without new provider reads')
  check(syntheticWrites === 1, 'scan performs no persistent credential, body, header or checkpoint writes')
  ;(service as any).junkScans.get(scope).at -= JUNK_SCAN_INTERVAL_MS + 1
  await service.scanJunkCodes(account.id)
  check(headerReads === 2, 'elapsed two-minute throttle permits a fresh bounded inspection')

  clear(); headers = [mail('old', { receivedAt: new Date(now - 31 * 60_000).toISOString() }), mail('newsletter', { subject: '周刊', snippet: '普通内容', bodyText: undefined })]
  const beforeBodies = bodyReads
  check((await service.scanJunkCodes(account.id)).length === 0 && bodyReads === beforeBodies, 'old and non-auth headers do not trigger body downloads')
  clear(); folders = [{ id: 'trash', name: 'Trash' }]
  const beforeHeaders = headerReads
  check(!(await service.scanJunkCodes(account.id)).length && headerReads === beforeHeaders, 'missing Junk never falls back to Trash or inbox')

  // One oversized spam body must not suppress later candidates.
  clear(); folders = [{ id: folder, name: 'Junk' }]
  badIdentity = false; onFolder = undefined; onBody = undefined
  headers = [
    mail('before-oversized', { receivedAt: new Date(now - 10_000).toISOString(), bodyText: undefined }),
    mail('oversized', { receivedAt: new Date(now - 20_000).toISOString(), bodyText: undefined }),
    mail('after-oversized', { receivedAt: new Date(now - 30_000).toISOString(), bodyText: undefined }),
  ]
  const defaultGetForJunk = adapter.getForJunk!
  adapter.getForJunk = async (_session, _folderId, id) => {
    bodyReads++
    if (id === 'oversized') throw new ExternalMailError('too-large', 'synthetic oversized junk')
    return mail(id, { bodyHtml: '<p>验证码：482731</p>' })
  }
  const skipped = await service.scanJunkCodes(account.id)
  check(skipped.length === 2 && skipped.some(item => item.id === 'before-oversized') && skipped.some(item => item.id === 'after-oversized'), 'one oversized Junk message is skipped and later candidates still produce summaries')
  adapter.getForJunk = defaultGetForJunk

  // Only too-large is a per-message skip; other provider failures stay fatal.
  clear(); headers = [
    mail('fatal-junk', { receivedAt: new Date(now - 5_000).toISOString(), bodyText: undefined }),
    mail('after-fatal', { receivedAt: new Date(now - 6_000).toISOString(), bodyText: undefined }),
  ]
  const attempted: string[] = []
  adapter.getForJunk = async (_session, _folderId, id) => {
    bodyReads++; attempted.push(id)
    if (id === 'fatal-junk') throw new ExternalMailError('protocol', 'synthetic fatal junk read')
    return mail(id, { bodyHtml: '<p>验证码：482731</p>' })
  }
  const fatal = await capture(service.scanJunkCodes(account.id))
  check(fatal.error instanceof ExternalMailError && fatal.error.code === 'protocol' && attempted.join(',') === 'fatal-junk', 'non-oversize Junk failure aborts instead of continuing to later candidates')
  adapter.getForJunk = defaultGetForJunk

  // Throttle reuse must drop summaries that aged out of the code window.
  clear(); headers = [mail('expiring', { receivedAt: new Date(now - 1_000).toISOString(), bodyText: undefined })]
  const fresh = await service.scanJunkCodes(account.id)
  check(fresh.length === 1, 'fresh Junk summary is cached')
  const cachedScan = (service as any).junkScans.get(scope)
  check(!!cachedScan && cachedScan.items.length === 1, 'throttle cache holds the summary')
  cachedScan.items[0].receivedAt = new Date(Date.now() - JUNK_CODE_WINDOW_MS - 60_000).toISOString()
  const beforeExpiredBody = bodyReads, beforeExpiredHeader = headerReads
  const expired = await service.scanJunkCodes(account.id)
  check(expired.length === 0 && bodyReads === beforeExpiredBody && headerReads === beforeExpiredHeader, 'expired cached Junk summaries are filtered without a new provider read')
  check(cachedScan.items.length === 0, 'expired cached Junk summaries are pruned in memory')

  folders = [{ id: folder, name: 'Junk' }]; headers = [mail('guard', { bodyText: undefined })]; clear()
  const held = deferred<void>(); onBody = () => held.promise
  let cancelled = false
  const pending = capture(service.scanJunkCodes(account.id, { isCancelled: () => cancelled }))
  await waitFor(() => bodyReads > beforeBodies)
  let joinedSettled = false
  const joined = capture(service.scanJunkCodes(account.id)).then(result => { joinedSettled = true; return result })
  await new Promise<void>(resolve => setTimeout(resolve, 20))
  check(!joinedSettled && (service as any).junkFlights.size === 1, 'concurrent refresh waits without fabricating an empty result or duplicating the old read')
  cancelled = true; held.resolve()
  const aborted = await pending
  const resumed = await joined
  check(resumed.result?.length === 1 && !resumed.error, 'new foreground round retries after the cancelled old round releases its scope')
  check(aborted.error instanceof ExternalMailError && aborted.error.code === 'cancelled', 'cancellation after a body read rejects late results')
  check((service as any).junkScans.size === 1 && (service as any).junkFlights.size === 0, 'cancelled round leaks no lock and only the new caller publishes isolated summaries')

  onBody = undefined; clear(); badIdentity = true
  const mismatch = await capture(service.scanJunkCodes(account.id))
  check(mismatch.error instanceof ExternalMailError && mismatch.error.code === 'protocol', 'wrong provider message identity fails closed')
  badIdentity = false; clear()
  onFolder = async () => { invalidateLocalScope(scope) }
  const invalidated = await capture(service.scanJunkCodes(account.id))
  check(invalidated.error instanceof ExternalMailError && invalidated.error.code === 'cancelled', 'cache invalidation stops an old-generation scan before more downloads')
  onFolder = undefined; clear()
  onBody = async () => { store.save(account, { password: 'synthetic-replacement-password' }) }
  const replaced = await capture(service.scanJunkCodes(account.id))
  check(replaced.error instanceof ExternalMailError && replaced.error.code === 'auth', 'replaced credentials cannot receive old Junk results')
  onBody = undefined; clear()
  check(remoteWrites === 0, 'inspection never sends, moves, flags, opens links or touches clipboard')

  // Graph uses an ordinary newest-first header page, never its delta checkpoint.
  const graphAccount = store.save({ id: '8'.repeat(32), provider: 'microsoft', address: 'graph@example.test', name: 'Graph offline', clientId: '11111111-2222-4333-8444-555555555555', tenant: 'common', readOnly: true, createdAt: 1 }, { accessToken: 'synthetic-token' })
  headers = [mail('graph')]
  const graphBefore = headerReads
  check((await service.scanJunkCodes(graphAccount.id)).length === 1 && headerReads === graphBefore && listReads === 1, 'Graph Junk scan uses list without consuming its delta stream')
  check((service as any).junkFlights.size === 0, 'all scan flights release their scope locks')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, realKeychainReads: 0, productionDatabaseAccesses: 0, realStorageWrites: 0, realWrites: remoteWrites, syntheticProviderBodyReads: bodyReads })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'junk_scan_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, realKeychainReads: 0, productionDatabaseAccesses: 0, realStorageWrites: 0 }))
