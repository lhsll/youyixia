// No live network / Keychain / Storage. UI is imported, never presented.
import { Script } from 'scripting'
import { checkGmailReadOnly, GmailCheckPorts } from './qa-gmail-core'
import { runGmailReadOnlyPage } from './qa-gmail-readonly'
import { ExternalAccount, ExternalSecret, ExternalMailError, ProviderSession } from './external-types'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function fixture() {
  let saved: ExternalAccount | null = null; let secret: ExternalSecret = {}; let requests = 0; let saves = 0; let cancelled = false
  const order: string[] = []
  const ports: GmailCheckPorts = {
    store: {
      list: () => saved ? [saved] : [],
      save: (account, value) => { order.push('save'); saves++; saved = { ...account }; secret = { ...value }; return saved },
      session: id => { if (!saved || saved.id !== id) throw new ExternalMailError('auth', 'missing'); return { account: { ...saved }, secret: { ...secret }, saveSecret: () => {} } },
      assertCurrent: () => {},
    },
    adapter: {
      verify: async session => { order.push('verify'); requests++; if (!session.account.readOnly || session.account.provider !== 'gmail' || session.account.imap?.host !== 'imap.gmail.com' || session.account.imap.port !== 993 || session.secret.password !== 'abcdefghijklmnop') throw new Error('unsafe test configuration'); return { address: session.account.address } },
      folders: async () => { order.push('folders'); requests++; return [{ id: 'imap:SU5CT1g', name: 'INBOX' }] },
      list: async (_session, options) => { order.push('headers'); requests++; if (options.cursor || options.query) throw new Error('unexpected pagination'); return { items: [{ id: '777:1', folderId: options.folderId, fromAddress: 'fixture@example.net', subject: 'offline fixture', isRead: false, isFlagged: false, hasAttachments: true }], nextCursor: '777:1' } },
    },
  }
  return { ports, order, requestCount: () => requests, saveCount: () => saves, saved: () => saved, cancel: () => { cancelled = true }, isCancelled: () => cancelled }
}
async function main() {
  check(typeof runGmailReadOnlyPage === 'function', 'Gmail native page imports without presenting or accessing Keychain')
  const normal = fixture()
  const result = await checkGmailReadOnly(' Test@Example.COM ', 'abcd efgh ijkl mnop', normal.ports)
  check(result.outcome === 'passed' && result.authenticationPassed && result.savedReadOnly, 'authenticate before saving read-only Gmail account')
  check(normal.order.join(',') === 'verify,save,folders,headers', 'only allowed three IMAP operations in order')
  check(normal.requestCount() === 3 && result.imapConnectionsAttempted === 3 && normal.saveCount() === 1, 'bounded three connections and one explicit save')
  check(normal.saved()?.readOnly && normal.saved()?.address === 'test@example.com', 'normalize mailbox and force read-only without caller override')
  check(result.folderCount === 1 && result.messageHeaderCount === 1 && result.hasMoreHeaders, 'return counts without following next page')
  const json = JSON.stringify(result)
  check(!json.includes('@') && !json.includes('abcdefghijklmnop') && !json.includes('fixture') && !json.includes('777'), 'report excludes email password mail IDs and content')
  check(result.mailBodyRequests === 0 && result.smtpConnections === 0 && result.mailMutations === 0 && result.remoteImageRequests === 0 && result.attachmentExports === 0, 'body SMTP mutations exports images remain outside test ports')
  const beforeRepeat = normal.requestCount()
  const duplicate = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', normal.ports)
  check(duplicate.errorCode === 'validation' && normal.requestCount() === beforeRepeat && normal.saveCount() === 1, 'duplicate mailbox never overwrites existing credentials or contacts provider')
  const invalid = fixture()
  check((await checkGmailReadOnly('test@example.com', 'short', invalid.ports)).errorCode === 'validation' && invalid.requestCount() === 0 && invalid.saveCount() === 0, 'reject non-app-password input before network or save')
  const authFailure = fixture()
  authFailure.ports.adapter.verify = async () => { throw new ExternalMailError('protocol', 'raw fake password abcdefghijklmnop') }
  const failed = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', authFailure.ports)
  check(failed.outcome === 'failed' && !failed.authenticationPassed && authFailure.saveCount() === 0, 'authentication failure never saves credentials')
  check(!JSON.stringify(failed).includes('raw') && !JSON.stringify(failed).includes('abcdefghijklmnop'), 'never expose raw auth errors')
  const earlyCancel = fixture(); earlyCancel.cancel()
  check((await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', earlyCancel.ports, { cancelled: earlyCancel.isCancelled })).outcome === 'cancelled' && earlyCancel.requestCount() === 0, 'pre-cancelled test never contacts Gmail')
  const lateCancel = fixture(); const verify = lateCancel.ports.adapter.verify
  lateCancel.ports.adapter.verify = async session => { const value = await verify(session); lateCancel.cancel(); return value }
  check((await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', lateCancel.ports, { cancelled: lateCancel.isCancelled })).outcome === 'cancelled' && lateCancel.saveCount() === 0 && lateCancel.requestCount() === 1, 'cancel during authentication prevents persistence and further requests')
  const folderFailure = fixture()
  folderFailure.ports.adapter.folders = async () => { throw new Error('raw secret-bearing network text') }
  const partial = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', folderFailure.ports)
  check(partial.outcome === 'partial' && partial.savedReadOnly && partial.stage === 'folders' && partial.errorCode === 'unknown', 'preserve truthful partial result after successful auth and save')
  check(!JSON.stringify(partial).includes('secret-bearing'), 'unexpected failures are fixed code only')
  const unexpectedBody = fixture(); const list = unexpectedBody.ports.adapter.list
  unexpectedBody.ports.adapter.list = async (session, options) => { const page = await list(session, options); return { items: page.items.map(item => ({ ...item, bodyText: 'forbidden body' })) } }
  const bodyResult = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', unexpectedBody.ports)
  check(bodyResult.outcome === 'partial' && bodyResult.errorCode === 'protocol' && !JSON.stringify(bodyResult).includes('forbidden'), 'reject body-bearing response without leaking content')
  const storageFailure = fixture()
  storageFailure.ports.store.save = () => { throw new ExternalMailError('storage', 'fixed storage failure') }
  const storageResult = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', storageFailure.ports)
  check(storageResult.authenticationPassed && !storageResult.savedReadOnly && storageResult.errorCode === 'storage' && storageFailure.requestCount() === 1, 'save failure stops before reading real mailbox data')
  const stale = fixture(); let validations = 0
  stale.ports.store.assertCurrent = () => { if (++validations > 1) throw new ExternalMailError('auth', 'changed') }
  const staleResult = await checkGmailReadOnly('test@example.com', 'abcdefghijklmnop', stale.ports)
  check(staleResult.errorCode === 'auth' && !staleResult.headersPassed, 'credential replacement stops subsequent mailbox reads')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, nativePagePresentations: 0 })
}
main().catch(() => Script.exit({ error: 'gmail_offline_regression_failed', passedBeforeFailure: checks.length, liveNetworkRequests: 0, keychainAccesses: 0 }))
