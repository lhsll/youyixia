// Pure in-memory IO: no real Keychain, Storage, network, files or native UI.
import { Script } from 'scripting'
import { ExternalAccountStore, EXTERNAL_STORE_KEY, normalizeExternalKeychainRead } from './external-store'
import { ExternalMailError } from './external-types'
import { validateAccount } from './external-validation'
import { checkGmailReadOnly, GmailCheckPorts } from './qa-gmail-core'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function rejectsStorage(action: () => unknown): boolean {
  try { action(); return false } catch (error) { return error instanceof ExternalMailError && error.code === 'storage' }
}
function fixture(input: unknown, presence: unknown) {
  let raw = input; let present = presence; let writes = 0; let containsCalls = 0; let readFailure = false; let presenceFailure = false
  const keys: string[] = []
  const store = new ExternalAccountStore({
    get: key => {
      keys.push(key)
      if (readFailure) throw new Error('private native read error')
      return normalizeExternalKeychainRead(raw, () => { containsCalls++; if (presenceFailure) throw new Error('private presence error'); return present })
    },
    set: (key, value) => { keys.push(key); writes++; raw = value; present = true; return true },
  })
  return { store, raw: () => raw, writes: () => writes, containsCalls: () => containsCalls, keys, failRead: () => { readFailure = true }, failPresence: () => { presenceFailure = true } }
}
const account = validateAccount({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Gmail', readOnly: true, createdAt: 1 })
const secret = { password: 'abcdefghijklmnop' }
async function main() {
  let calls = 0
  const unused = () => { calls++; throw new Error('not expected') }
  check(normalizeExternalKeychainRead(null, unused) === null && calls === 0, 'documented null remains missing without an extra lookup')
  check(normalizeExternalKeychainRead('', unused) === '' && calls === 0, 'existing empty string is not normalized')
  check(normalizeExternalKeychainRead('{broken', unused) === '{broken' && calls === 0, 'nonempty malformed string is passed to strict parser unchanged')
  const missing = fixture(undefined, false)
  check(missing.store.list().length === 0 && missing.writes() === 0 && missing.containsCalls() === 1, 'confirmed missing undefined supports an empty read with zero writes')
  const saved = missing.store.save(account, secret)
  check(missing.writes() === 1 && saved.readOnly, 'first explicit account save writes exactly once')
  const session = missing.store.session(saved.id)
  missing.store.assertCurrent(session)
  check(session.secret.password === secret.password && missing.store.list().length === 1, 'first saved credential and session pass production readback')
  check(missing.containsCalls() === 2 && missing.keys.every(key => key === EXTERNAL_STORE_KEY), 'presence fallback is lazy and touches only the external-account key')
  session.secret = {}

  for (const [label, raw, present] of [
    ['present-undefined', undefined, true], ['unverified-undefined', undefined, undefined],
    ['null-presence', undefined, null], ['nonboolean-presence', undefined, 'false'],
    ['existing-empty', '', true], ['empty-but-absent', '', false],
    ['malformed', '{broken', true], ['whitespace', ' ', true],
    ['number', 0, false], ['object', {}, false],
  ] as const) {
    const test = fixture(raw, present)
    check(rejectsStorage(() => test.store.list()), `${label}: fail closed on read`)
    check(rejectsStorage(() => test.store.save(account, secret)) && test.writes() === 0 && test.raw() === raw, `${label}: preserve original value and never write`)
  }
  for (const mode of ['read', 'presence'] as const) {
    const test = fixture(undefined, false)
    if (mode === 'read') test.failRead(); else test.failPresence()
    check(rejectsStorage(() => test.store.save(account, secret)) && test.writes() === 0, `${mode} error cannot authorize initialization`)
  }
  let portWrites = 0
  const invalidPort = new ExternalAccountStore({ get: () => undefined as any, set: () => { portWrites++; return true } })
  check(rejectsStorage(() => invalidPort.save(account, secret)) && portWrites === 0, 'injected storage port stays strict rather than globally accepting undefined')

  const existingRaw = missing.raw() as string
  const existing = fixture(existingRaw, true)
  check(existing.store.list()[0]?.id === saved.id && existing.writes() === 0 && existing.containsCalls() === 0, 'valid existing account data is read unchanged without fallback or write')
  check(existing.store.session(saved.id).secret.password === secret.password && existing.raw() === existingRaw, 'valid existing credentials remain unchanged')
  const pendingHash = 'b'.repeat(64)
  const withPending = JSON.parse(existingRaw)
  withPending.pending[pendingHash] = true
  const pendingRaw = JSON.stringify(withPending)
  const pending = fixture(pendingRaw, true)
  check(pending.store.list().length === 1 && pending.raw() === pendingRaw && pending.writes() === 0, 'unresolved send locks survive read-only compatibility handling')

  const gmail = fixture(undefined, false)
  const order: string[] = []
  const ports: GmailCheckPorts = {
    store: gmail.store,
    adapter: {
      verify: async current => { order.push('verify'); check(gmail.writes() === 0 && current.account.readOnly, 'Gmail authentication precedes first persistent write'); return { address: current.account.address } },
      folders: async () => { order.push('folders'); return [{ id: 'imap:SU5CT1g', name: 'INBOX' }] },
      list: async () => { order.push('headers'); return { items: [] } },
    },
  }
  const report = await checkGmailReadOnly('fixture@example.com', secret.password, ports)
  check(report.outcome === 'passed' && report.savedReadOnly && report.headersPassed && gmail.writes() === 1, 'Gmail first-run path passes using the production store and native-read compatibility helper')
  check(order.join(',') === 'verify,folders,headers' && report.imapConnectionsAttempted === 3, 'first-run compatibility does not add provider requests or retries')
  check(!JSON.stringify(report).includes('@') && !JSON.stringify(report).includes(secret.password), 'first-run report remains free of credentials and addresses')
  const blocked = fixture(undefined, true)
  const blockedReport = await checkGmailReadOnly('fixture@example.com', secret.password, { ...ports, store: blocked.store })
  check(blockedReport.errorCode === 'storage' && blockedReport.imapConnectionsAttempted === 0 && blocked.writes() === 0, 'inconsistent native read stops Gmail before authentication or persistence')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0, nativePagePresentations: 0 })
}
main().catch(() => Script.exit({ error: 'keychain_compat_offline_failed', passedBeforeFailure: checks.length, liveNetworkRequests: 0, keychainAccesses: 0, realWrites: 0 }))
