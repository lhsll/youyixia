import { EXTERNAL_STORE_KEY, externalAccountStore } from './external-store'

type Probe = { outcome: 'ok' | 'storage-error' | 'malformed'; keyPresent: boolean; observedType: 'unread' | 'null' | 'undefined' | 'empty-string' | 'nonempty-string' | 'other'; presenceVerified: boolean; readOptionsAgree: boolean | null; rawLength: number; jsonObject: boolean; version: number | null; entriesCount: number | null; pendingCount: number | null; listCount: number | null }
function empty(): Probe { return { outcome: 'ok', keyPresent: false, observedType: 'unread', presenceVerified: false, readOptionsAgree: null, rawLength: 0, jsonObject: false, version: null, entriesCount: null, pendingCount: null, listCount: null } }
export function runGmailStorageProbe() {
  const result = empty()
  try {
    // Read-only: distinguish an existing empty string from a missing/unreadable key.
    const raw: unknown = Keychain.get(EXTERNAL_STORE_KEY, { synchronizable: false })
    result.observedType = raw === null ? 'null' : raw === undefined ? 'undefined' : typeof raw === 'string' ? raw === '' ? 'empty-string' : 'nonempty-string' : 'other'
    const implicit: unknown = Keychain.get(EXTERNAL_STORE_KEY)
    const present: unknown = Keychain.contains(EXTERNAL_STORE_KEY, { synchronizable: false })
    const implicitPresent: unknown = Keychain.contains(EXTERNAL_STORE_KEY)
    result.presenceVerified = typeof present === 'boolean'
    result.keyPresent = present === true
    result.readOptionsAgree = raw === implicit && present === implicitPresent
    result.rawLength = typeof raw === 'string' ? raw.length : 0
    const missing = raw === null || raw === undefined
    if (!result.presenceVerified || !result.readOptionsAgree || (raw !== null && raw !== undefined && typeof raw !== 'string') || missing !== (present === false)) { result.outcome = 'storage-error'; return result }
    if (missing) { result.listCount = externalAccountStore.list().length; return result }
    try {
      const parsed = JSON.parse(raw) as any
      result.jsonObject = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      result.version = typeof parsed?.version === 'number' ? parsed.version : null
      result.entriesCount = Array.isArray(parsed?.entries) ? parsed.entries.length : null
      result.pendingCount = parsed?.pending && typeof parsed.pending === 'object' && !Array.isArray(parsed.pending) ? Object.keys(parsed.pending).length : null
    } catch { result.outcome = 'malformed' }
    try { result.listCount = externalAccountStore.list().length }
    catch { result.outcome = result.outcome === 'malformed' ? 'malformed' : 'storage-error' }
  } catch { result.outcome = 'storage-error' }
  return result
}
