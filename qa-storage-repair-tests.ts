// Pure IO replacement: no real Keychain, Storage, files or network access.
import { Script } from 'scripting'
import { repairEmptyExternalStore, EmptyStoreRepairIO } from './external-store-repair'
import { EXTERNAL_STORE_KEY } from './external-store'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function fixture(rawInput: unknown = '', presence: unknown = true) {
  let raw = rawInput; let writes = 0; const keys: string[] = []
  const io: EmptyStoreRepairIO = {
    get: key => { keys.push(key); return raw },
    contains: key => { keys.push(key); return presence },
    set: (key, value) => { keys.push(key); writes++; raw = value; return true },
  }
  return { io, writes: () => writes, raw: () => raw, keys, replace: (value: unknown) => { raw = value } }
}
function main() {
  const stable = fixture()
  const repaired = repairEmptyExternalStore(stable.io)
  check(repaired.outcome === 'repaired' && repaired.observedType === 'empty-string', 'initialize only confirmed existing empty string')
  check(repaired.writesAttempted === 1 && stable.writes() === 1 && repaired.writeAcknowledged === true, 'write exactly once without retry')
  check(repaired.readBackMatches && repaired.emptyListReadable, 'verify exact readback and production account-store parser')
  check(stable.keys.every(key => key === EXTERNAL_STORE_KEY), 'touch only the dedicated external-account key')
  check(stable.raw() === JSON.stringify({ version: 1, entries: [], pending: {} }), 'write only the intended empty container')
  const again = repairEmptyExternalStore(stable.io)
  check(again.outcome === 'stopped' && again.writesAttempted === 0 && stable.writes() === 1, 'second invocation never overwrites the initialized container')
  for (const [label, raw] of [['null', null], ['undefined', undefined], ['space', ' '], ['valid-container', '{"version":1,"entries":[],"pending":{}}'], ['malformed-nonempty', '{broken'], ['number', 0], ['object', {}]] as const) {
    const test = fixture(); test.replace(raw)
    const result = repairEmptyExternalStore(test.io)
    check(result.reason === 'not-empty-string' && result.writesAttempted === 0 && test.writes() === 0 && test.raw() === raw, `preserve ${label} without normalization or overwrite`)
  }
  const missing = fixture('', false)
  check(repairEmptyExternalStore(missing.io).reason === 'missing-key' && missing.writes() === 0, 'missing item is outside approved repair scope')
  const unknownPresence = fixture()
  // Passing undefined to a default parameter would silently select true.
  unknownPresence.io.contains = () => undefined
  check(repairEmptyExternalStore(unknownPresence.io).reason === 'presence-unverified' && unknownPresence.writes() === 0, 'unverified native contains result cannot authorize a write')
  const changed = fixture(); let reads = 0
  changed.io.get = () => ++reads === 1 ? '' : 'new configuration'
  check(repairEmptyExternalStore(changed.io).reason === 'changed-before-write' && changed.writes() === 0, 'stop if value changes between preflight and final check')
  const removed = fixture(); let presenceReads = 0
  removed.io.contains = () => ++presenceReads === 1
  check(repairEmptyExternalStore(removed.io).reason === 'changed-before-write' && removed.writes() === 0, 'stop if item disappears before write')
  for (const method of ['get', 'contains'] as const) {
    const failing = fixture(); failing.io[method] = () => { throw new Error('native private error') }
    const result = repairEmptyExternalStore(failing.io)
    check(result.outcome === 'read-failed' && result.writesAttempted === 0 && !JSON.stringify(result).includes('private'), `redact ${method} failure and never write`)
  }
  const rejected = fixture(); let rejectedCalls = 0
  rejected.io.set = () => { rejectedCalls++; return false }
  const rejectedResult = repairEmptyExternalStore(rejected.io)
  check(rejectedResult.outcome === 'verification-failed' && rejectedCalls === 1 && rejected.raw() === '', 'failed native write is not retried or called repaired')
  const ambiguous = fixture(); const set = ambiguous.io.set
  ambiguous.io.set = (key, value) => { set(key, value); throw new Error('native committed then threw') }
  const ambiguousResult = repairEmptyExternalStore(ambiguous.io)
  check(ambiguousResult.outcome === 'repaired' && ambiguousResult.writeAcknowledged === null && ambiguous.writes() === 1, 'verify possibly committed native error without second write')
  const unacknowledged = fixture(); const write = unacknowledged.io.set
  unacknowledged.io.set = (key, value) => { write(key, value); return false }
  const unacknowledgedResult = repairEmptyExternalStore(unacknowledged.io)
  check(unacknowledgedResult.outcome === 'repaired' && unacknowledgedResult.writeAcknowledged === false, 'record false acknowledgement truthfully when exact readback verifies commit')
  const mutated = fixture(); const mutateWrite = mutated.io.set
  mutated.io.set = (key, value) => { mutateWrite(key, value); mutated.replace('changed after write'); return true }
  const mutatedResult = repairEmptyExternalStore(mutated.io)
  check(mutatedResult.outcome === 'verification-failed' && mutated.writes() === 1 && mutated.raw() === 'changed after write', 'never overwrite unexpected post-write content')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
try { main() } catch { Script.exit({ error: 'storage_repair_offline_failed', checksPassed: checks.length, liveNetworkRequests: 0, keychainAccesses: 0, realWrites: 0 }) }
