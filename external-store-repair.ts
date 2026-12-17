// Never called automatically. Explicit user-approved, empty-string-only repair.
// Nonempty, missing, undecodable, changing or inaccessible data is preserved.
import { ExternalAccountStore, EXTERNAL_STORE_KEY } from './external-store'

export interface EmptyStoreRepairIO {
  get(key: string): unknown
  contains(key: string): unknown
  set(key: string, value: string): unknown
}
export interface EmptyStoreRepairReport {
  outcome: 'repaired' | 'stopped' | 'read-failed' | 'verification-failed'
  reason: 'verified' | 'missing-key' | 'presence-unverified' | 'not-empty-string' | 'changed-before-write' | 'read-failed' | 'write-not-verified'
  observedType: 'unread' | 'null' | 'undefined' | 'empty-string' | 'nonempty-string' | 'other'
  keyExists: boolean | null
  writesAttempted: number
  writeAcknowledged: boolean | null
  readBackMatches: boolean
  emptyListReadable: boolean
}
const EMPTY_STORE = JSON.stringify({ version: 1, entries: [], pending: {} })
function valueType(raw: unknown): EmptyStoreRepairReport['observedType'] {
  if (raw === null) return 'null'
  if (raw === undefined) return 'undefined'
  return typeof raw === 'string' ? raw === '' ? 'empty-string' : 'nonempty-string' : 'other'
}
export function repairEmptyExternalStore(io: EmptyStoreRepairIO): EmptyStoreRepairReport {
  const result: EmptyStoreRepairReport = { outcome: 'stopped', reason: 'presence-unverified', observedType: 'unread', keyExists: null, writesAttempted: 0, writeAcknowledged: null, readBackMatches: false, emptyListReadable: false }
  try {
    const raw = io.get(EXTERNAL_STORE_KEY)
    result.observedType = valueType(raw)
    const present = io.contains(EXTERNAL_STORE_KEY)
    result.keyExists = typeof present === 'boolean' ? present : null
    if (present === false) { result.reason = 'missing-key'; return result }
    if (present !== true) return result
    if (raw !== '') { result.reason = 'not-empty-string'; return result }
    // No await between final recheck and the single write. The native API offers
    // no cross-process compare-and-swap, so a changed value always fails closed.
    if (io.get(EXTERNAL_STORE_KEY) !== '' || io.contains(EXTERNAL_STORE_KEY) !== true) { result.reason = 'changed-before-write'; return result }
  } catch { result.outcome = 'read-failed'; result.reason = 'read-failed'; return result }
  result.writesAttempted = 1
  try { const acknowledged = io.set(EXTERNAL_STORE_KEY, EMPTY_STORE); result.writeAcknowledged = typeof acknowledged === 'boolean' ? acknowledged : null }
  catch { /* A native error may follow a committed write. Verify, never retry. */ }
  result.outcome = 'verification-failed'; result.reason = 'write-not-verified'
  try {
    result.readBackMatches = io.get(EXTERNAL_STORE_KEY) === EMPTY_STORE && io.contains(EXTERNAL_STORE_KEY) === true
    if (!result.readBackMatches) return result
    const readOnly = new ExternalAccountStore({ get: key => { const raw = io.get(key); if (typeof raw !== 'string') throw new Error('unreadable'); return raw }, set: () => { throw new Error('read-only verification') } })
    result.emptyListReadable = readOnly.list().length === 0
    if (result.emptyListReadable) { result.outcome = 'repaired'; result.reason = 'verified' }
  } catch { /* Never log native errors, contents, names, credentials or paths. */ }
  return result
}
export function runApprovedEmptyStoreRepair(): EmptyStoreRepairReport {
  const readOptions = { synchronizable: false } as const
  return repairEmptyExternalStore({
    get: key => {
      const implicit: unknown = Keychain.get(key)
      const explicit: unknown = Keychain.get(key, readOptions)
      if (implicit !== explicit) throw new Error('inconsistent read options')
      return explicit
    },
    contains: key => {
      const implicit: unknown = Keychain.contains(key)
      const explicit: unknown = Keychain.contains(key, readOptions)
      if (implicit !== explicit) throw new Error('inconsistent presence options')
      return explicit
    },
    set: (key, value) => Keychain.set(key, value, { ...readOptions, accessibility: 'first_unlock_this_device' }),
  })
}
