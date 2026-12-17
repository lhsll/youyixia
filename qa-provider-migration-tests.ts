// Read-only investigation suite: exact storage-repair sequence with per-label
// results, plus read-only IMAP migration checks. Injected IO only; no Keychain,
// Storage, network or files.
import { Script } from 'scripting'
import { repairEmptyExternalStore, EmptyStoreRepairIO } from './external-store-repair'
import { ExternalAccountStore, EXTERNAL_STORE_KEY } from './external-store'
import { validateAccount } from './external-validation'
import { ExternalAccount, ExternalMailError } from './external-types'

const passed: string[] = []
const failed: Array<{ label: string; error: string; detail?: unknown }> = []
function probe(label: string, action: () => boolean | void, detail?: () => unknown): void {
  try {
    const result = action()
    if (result === false) throw new Error('condition false')
    passed.push(label)
  } catch (error) {
    failed.push({ label, error: error instanceof Error ? error.message : String(error), detail: detail ? detail() : undefined })
  }
}
function fixture(rawInput: unknown = '', presence: unknown = true) {
  let raw = rawInput; let writes = 0; const keys: string[] = []
  const io: EmptyStoreRepairIO = {
    get: key => { keys.push(key); return raw },
    contains: key => { keys.push(key); return presence },
    set: (key, value) => { keys.push(key); writes++; raw = value; return true },
  }
  return { io, writes: () => writes, raw: () => raw, keys, replace: (value: unknown) => { raw = value } }
}
function account(overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  return validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'person@example.com', name: '', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1, ...overrides })
}

function main(): void {
  // Exact sequence from qa-storage-repair-tests.ts, but every label is recorded.
  const stable = fixture()
  const repaired = repairEmptyExternalStore(stable.io)
  probe('initialize only confirmed existing empty string', () => repaired.outcome === 'repaired' && repaired.observedType === 'empty-string', () => repaired)
  probe('write exactly once without retry', () => repaired.writesAttempted === 1 && stable.writes() === 1 && repaired.writeAcknowledged === true, () => repaired)
  probe('verify exact readback and production account-store parser', () => repaired.readBackMatches && repaired.emptyListReadable, () => repaired)
  probe('touch only the dedicated external-account key', () => stable.keys.every(key => key === EXTERNAL_STORE_KEY), () => stable.keys)
  probe('write only the intended empty container', () => stable.raw() === JSON.stringify({ version: 1, entries: [], pending: {} }), () => stable.raw())
  const again = repairEmptyExternalStore(stable.io)
  probe('second invocation never overwrites the initialized container', () => again.outcome === 'stopped' && again.writesAttempted === 0 && stable.writes() === 1, () => again)

  for (const [label, raw] of [['null', null], ['undefined', undefined], ['space', ' '], ['valid-container', '{"version":1,"entries":[],"pending":{}}'], ['malformed-nonempty', '{broken'], ['number', 0], ['object', {}]] as const) {
    const test = fixture(); test.replace(raw)
    const result = repairEmptyExternalStore(test.io)
    probe(`preserve ${label} without normalization or overwrite`, () => result.reason === 'not-empty-string' && result.writesAttempted === 0 && test.writes() === 0 && test.raw() === raw, () => ({ result, raw: test.raw(), writes: test.writes() }))
  }

  const missingEmpty = fixture('', false)
  const missingEmptyReport = repairEmptyExternalStore(missingEmpty.io)
  probe('missing item is outside approved repair scope', () => missingEmptyReport.reason === 'missing-key' && missingEmpty.writes() === 0, () => missingEmptyReport)

  const missingUndefined = fixture(undefined, false)
  const missingUndefinedReport = repairEmptyExternalStore(missingUndefined.io)
  probe('runtime-like undefined missing item stays outside repair scope', () => missingUndefinedReport.reason === 'missing-key' && missingUndefined.writes() === 0, () => missingUndefinedReport)

  const originalUnknownPresence = fixture('', undefined)
  const originalUnknownPresenceReport = repairEmptyExternalStore(originalUnknownPresence.io)
  probe('reproduce original fixture: explicit undefined becomes default true', () => originalUnknownPresence.io.contains(EXTERNAL_STORE_KEY) === true && originalUnknownPresenceReport.outcome === 'repaired', () => ({ presence: originalUnknownPresence.io.contains(EXTERNAL_STORE_KEY), result: originalUnknownPresenceReport }))

  const unknownPresence = fixture('', 'unverified')
  const unknownPresenceReport = repairEmptyExternalStore(unknownPresence.io)
  probe('unverified native contains result cannot authorize a write', () => unknownPresenceReport.reason === 'presence-unverified' && unknownPresence.writes() === 0, () => unknownPresenceReport)

  const undefinedPresence = fixture(); undefinedPresence.io.contains = () => undefined
  const undefinedPresenceReport = repairEmptyExternalStore(undefinedPresence.io)
  probe('real undefined presence stays unverified', () => undefinedPresenceReport.reason === 'presence-unverified' && undefinedPresence.writes() === 0, () => undefinedPresenceReport)

  const changed = fixture(); let reads = 0
  changed.io.get = () => ++reads === 1 ? '' : 'new configuration'
  const changedReport = repairEmptyExternalStore(changed.io)
  probe('stop if value changes between preflight and final check', () => changedReport.reason === 'changed-before-write' && changed.writes() === 0, () => changedReport)

  const removed = fixture(); let presenceReads = 0
  removed.io.contains = () => ++presenceReads === 1
  const removedReport = repairEmptyExternalStore(removed.io)
  probe('stop if item disappears before write', () => removedReport.reason === 'changed-before-write' && removed.writes() === 0, () => removedReport)

  for (const method of ['get', 'contains'] as const) {
    const failing = fixture(); failing.io[method] = () => { throw new Error('native private error') }
    const result = repairEmptyExternalStore(failing.io)
    probe(`redact ${method} failure and never write`, () => result.outcome === 'read-failed' && result.writesAttempted === 0 && !JSON.stringify(result).includes('private'), () => result)
  }

  const rejected = fixture(); let rejectedCalls = 0
  rejected.io.set = () => { rejectedCalls++; return false }
  const rejectedResult = repairEmptyExternalStore(rejected.io)
  probe('failed native write is not retried or called repaired', () => rejectedResult.outcome === 'verification-failed' && rejectedCalls === 1 && rejected.raw() === '', () => ({ result: rejectedResult, rejectedCalls, raw: rejected.raw() }))

  const ambiguous = fixture(); const set = ambiguous.io.set
  ambiguous.io.set = (key, value) => { set(key, value); throw new Error('native committed then threw') }
  const ambiguousResult = repairEmptyExternalStore(ambiguous.io)
  probe('verify possibly committed native error without second write', () => ambiguousResult.outcome === 'repaired' && ambiguousResult.writeAcknowledged === null && ambiguous.writes() === 1, () => ({ result: ambiguousResult, writes: ambiguous.writes() }))

  const unacknowledged = fixture(); const write = unacknowledged.io.set
  unacknowledged.io.set = (key, value) => { write(key, value); return false }
  const unacknowledgedResult = repairEmptyExternalStore(unacknowledged.io)
  probe('record false acknowledgement truthfully when exact readback verifies commit', () => unacknowledgedResult.outcome === 'repaired' && unacknowledgedResult.writeAcknowledged === false, () => unacknowledgedResult)

  const mutated = fixture(); const mutateWrite = mutated.io.set
  mutated.io.set = (key, value) => { mutateWrite(key, value); mutated.replace('changed after write'); return true }
  const mutatedResult = repairEmptyExternalStore(mutated.io)
  probe('never overwrite unexpected post-write content', () => mutatedResult.outcome === 'verification-failed' && mutated.writes() === 1 && mutated.raw() === 'changed after write', () => ({ result: mutatedResult, writes: mutated.writes(), raw: mutated.raw() }))

  // Read-only IMAP no-SMTP migration and empty-store parsing.
  const icloud = validateAccount({ id: 'b'.repeat(32), provider: 'imap', address: 'me@example.com', name: '', imap: { host: 'imap.mail.me.com', port: 993 }, readOnly: true, createdAt: 1 })
  probe('read-only generic IMAP without SMTP accepted', () => icloud.smtp === undefined && icloud.readOnly, () => icloud)
  let writableError: unknown
  try { validateAccount({ ...icloud, readOnly: false }) } catch (error) { writableError = error }
  probe('writable generic IMAP without SMTP rejected', () => writableError instanceof ExternalMailError && writableError.code === 'validation', () => writableError instanceof Error ? writableError.message : undefined)

  const emptyContainer = JSON.stringify({ version: 1, entries: [], pending: {} })
  const emptyStore = new ExternalAccountStore({ get: () => emptyContainer, set: () => false })
  probe('empty store container remains readable', () => emptyStore.list().length === 0)

  const migratedReadOnly = new ExternalAccountStore({ get: () => JSON.stringify({ version: 1, entries: [{ account: icloud, secret: { password: 'offline' }, epoch: 'c'.repeat(32) }], pending: {} }), set: () => false })
  probe('read-only no-SMTP account survives store readback', () => migratedReadOnly.list()[0]?.smtp === undefined && migratedReadOnly.list()[0]?.readOnly === true)

  Script.exit({ passed: passed.length, passedLabels: passed, failed: failed.length, failedChecks: failed, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
try { main() } catch (error) { Script.exit({ error: error instanceof Error ? error.message : 'offline migration test failed', passed: passed.length, failedChecks: failed, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }) }
