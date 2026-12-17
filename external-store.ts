import { ExternalAccount, ExternalSecret, ExternalMailError, ProviderSession } from './external-types'
import { accountFingerprint, newAccountId, pendingSendFingerprint, validateAccount } from './external-validation'
import { externalCacheScope, invalidateLocalScope } from './mail-cache-bridge'
import { closeImapSessions } from './external-imap'

export const EXTERNAL_STORE_KEY = ['seek', 'mail'].join('-') + '.external-accounts.v1'
const STORE_KEY = EXTERNAL_STORE_KEY
export interface SecureAccountStorage { get(key: string): string | null; set(key: string, value: string): boolean }
interface StoredEntry { account: ExternalAccount; secret: ExternalSecret; epoch: string }
interface StoredAccounts { version: 1; entries: StoredEntry[]; pending: Record<string, boolean> }
function storageError(): ExternalMailError { return new ExternalMailError('storage', '无法安全读取或保存账户，请稍后重试；原配置不会被自动清除。') }
function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }
function cleanSecret(secret: ExternalSecret): ExternalSecret {
  if (!secret || typeof secret !== 'object' || Array.isArray(secret)) throw storageError()
  const next: ExternalSecret = {}
  for (const key of ['password', 'accessToken', 'refreshToken'] as const) {
    const value = secret[key]
    if (value !== undefined) { if (typeof value !== 'string' || value.length > 32768 || /\x00/.test(value)) throw storageError(); next[key] = value }
  }
  if (secret.expiresAt !== undefined) { if (!Number.isFinite(secret.expiresAt)) throw storageError(); next.expiresAt = secret.expiresAt }
  if (secret.scopes !== undefined) { if (!Array.isArray(secret.scopes) || secret.scopes.length > 50 || secret.scopes.some(s => typeof s !== 'string' || s.length > 1024)) throw storageError(); next.scopes = secret.scopes.slice() }
  return next
}
export class ExternalAccountStore {
  private sessions = new WeakMap<ProviderSession, string>()
  constructor(private storage: SecureAccountStorage) {}
  private read(): StoredAccounts {
    let raw: string | null
    try { raw = this.storage.get(STORE_KEY) } catch { throw storageError() }
    if (raw === null) return { version: 1, entries: [], pending: {} }
    if (!raw || raw.length > 2 * 1024 * 1024) throw storageError()
    try {
      const parsed = JSON.parse(raw) as StoredAccounts
      if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length > 30 || !parsed.pending || typeof parsed.pending !== 'object' || Array.isArray(parsed.pending)) throw storageError()
      const ids = new Set<string>(); const fingerprints = new Set<string>()
      const entries = parsed.entries.map(entry => {
        const account = validateAccount(entry.account)
        const fingerprint = accountFingerprint(account)
        if (ids.has(account.id) || fingerprints.has(fingerprint) || !/^[a-f0-9]{32}$/.test(entry.epoch)) throw storageError()
        ids.add(account.id); fingerprints.add(fingerprint)
        return { account, secret: cleanSecret(entry.secret), epoch: entry.epoch }
      })
      const pending: Record<string, boolean> = {}
      const keys = Object.keys(parsed.pending)
      if (keys.length > 500) throw storageError()
      for (const key of keys) { if (!/^[a-f0-9]{64}$/.test(key) || parsed.pending[key] !== true) throw storageError(); pending[key] = true }
      // Migrate locks for still-configured accounts from the old endpoint-bound
      // fingerprint to a stable mailbox fingerprint. Keep removed-account hashes
      // untouched: without the address they cannot be safely associated.
      for (const entry of entries) {
        const legacy = accountFingerprint(entry.account)
        const stable = pendingSendFingerprint(entry.account)
        if (legacy !== stable && pending[legacy]) { pending[stable] = true; delete pending[legacy] }
      }
      return { version: 1, entries, pending }
    } catch { throw storageError() }
  }
  private write(store: StoredAccounts): void {
    try { if (!this.storage.set(STORE_KEY, JSON.stringify(store))) throw storageError() }
    catch { throw storageError() }
  }
  list(): ExternalAccount[] { return this.read().entries.map(entry => copy(entry.account)) }
  save(accountInput: ExternalAccount, secretInput: ExternalSecret): ExternalAccount {
    const account = validateAccount(accountInput); const secret = cleanSecret(secretInput)
    if (account.provider === 'microsoft' ? !secret.accessToken : !secret.password?.trim()) throw new ExternalMailError('validation', '连接凭据不完整，请重新授权。')
    const store = this.read(); const fingerprint = accountFingerprint(account)
    const byId = store.entries.find(entry => entry.account.id === account.id)
    const byFingerprint = store.entries.find(entry => accountFingerprint(entry.account) === fingerprint)
    if (byId && byFingerprint && byId !== byFingerprint) throw new ExternalMailError('validation', '该邮箱已由另一个账户条目连接，请先返回账户列表核对。')
    const existing = byId || byFingerprint
    const saved = { ...account, id: existing?.account.id || account.id, createdAt: existing?.account.createdAt || account.createdAt }
    const entry = { account: saved, secret, epoch: newAccountId() }
    if (existing) store.entries[store.entries.indexOf(existing)] = entry
    else { if (store.entries.length >= 30) throw new ExternalMailError('validation', '最多保存 30 个其他邮箱账户。'); store.entries.push(entry) }
    // Pending-send fingerprints deliberately survive reconnect / credential replacement.
    this.write(store)
    if (existing) { closeImapSessions(existing.account.id); invalidateLocalScope(externalCacheScope(existing.account.id,existing.epoch)) }
    return copy(saved)
  }
  // Rename only the local display name. Never touches the credential or the
  // epoch, so caches, sessions and any pending-send lock stay valid.
  rename(id: string, name: string): ExternalAccount {
    const store = this.read()
    const entry = store.entries.find(item => item.account.id === id)
    if (!entry) throw new ExternalMailError('auth', '账户已移除，请返回账户列表。')
    const account = validateAccount({ ...entry.account, name: typeof name === 'string' ? name : '' })
    store.entries[store.entries.indexOf(entry)] = { ...entry, account }
    this.write(store)
    return copy(account)
  }
  remove(id: string): void {
    const store = this.read(); const removed = store.entries.find(entry => entry.account.id === id); store.entries = store.entries.filter(entry => entry.account.id !== id)
    // Keep only a one-way fingerprint for unresolved sends, not the removed password/token.
    this.write(store)
    if (removed) { closeImapSessions(removed.account.id); invalidateLocalScope(externalCacheScope(removed.account.id,removed.epoch)) }
  }
  session(id: string): ProviderSession {
    const entry = this.read().entries.find(item => item.account.id === id)
    if (!entry) throw new ExternalMailError('auth', '账户已移除，请返回账户列表。')
    const epoch = entry.epoch
    const session: ProviderSession = {
      account: copy(entry.account), secret: copy(entry.secret),
      connectionEpoch: epoch,
      assertCurrent: () => this.assertCurrent(session),
      saveSecret: next => {
        const store = this.read(); const target = store.entries.find(item => item.account.id === id && item.epoch === epoch)
        if (!target) throw new ExternalMailError('auth', '账户已移除或重新连接，本次操作已停止。')
        const secret = cleanSecret(next); target.secret = secret; this.write(store); session.secret = copy(secret)
      },
    }
    this.sessions.set(session, epoch)
    return session
  }
  assertCurrent(session: ProviderSession): void {
    const entry = this.read().entries.find(item => item.account.id === session.account.id)
    const account = entry?.account
    if (!account || entry?.epoch !== this.sessions.get(session) || accountFingerprint(account) !== accountFingerprint(session.account)) throw new ExternalMailError('auth', '账户已变更，请返回后重新打开。')
  }
  cacheScope(session: ProviderSession): string { this.assertCurrent(session); const epoch = this.sessions.get(session); if (!epoch) throw storageError(); return externalCacheScope(session.account.id,epoch) }
  pending(account: ExternalAccount): boolean { return this.read().pending[pendingSendFingerprint(account)] === true }
  setPending(account: ExternalAccount, value: boolean): void {
    const store = this.read(); const fingerprint = pendingSendFingerprint(account)
    if (value) store.pending[fingerprint] = true; else delete store.pending[fingerprint]
    this.write(store)
  }
}
// Keep the storage port strict. A native build may return undefined for a
// missing Keychain item despite the declared string|null contract. Normalize
// only after contains() independently confirms absence; never coerce an
// existing empty/malformed value or an inaccessible/inconsistent read.
export function normalizeExternalKeychainRead(raw: unknown, contains: () => unknown): string | null {
  if (typeof raw === 'string' || raw === null) return raw
  if (raw === undefined && contains() === false) return null
  throw storageError()
}
// Lazy driver: importing this module never reads Keychain or starts network activity.
export const externalAccountStore = new ExternalAccountStore({
  get: key => normalizeExternalKeychainRead(Keychain.get(key), () => Keychain.contains(key, { synchronizable: false })), 
  set: (key, value) => Keychain.set(key, value, { synchronizable: false, accessibility: 'first_unlock_this_device' }),
})
