/**
 * 账号注册表。
 *
 * 安全边界：
 * - Storage 里只有非敏感索引（id/kind/label/address/secretRef），从不含 token 或密钥。
 * - 旧密钥采用“引用式”迁移：直接引用 api.ts 的 KEY，只记录键名，不复制、不改写、不删除。
 * - secretRef 必须是本应用自己的命名空间，防止把任意 Keychain 条目当作凭据来源。
 */
import { KEY as LEGACY_SECRET_KEY } from '../api'

export { LEGACY_SECRET_KEY }

export type AccountKind = 'seek' | 'gmail' | 'msgraph' | 'imap'
export type AuthModel = 'api-key' | 'oauth-loopback' | 'app-password'

const ACCOUNT_KINDS: readonly AccountKind[] = ['seek', 'gmail', 'msgraph', 'imap']
const AUTH_BY_KIND: Record<AccountKind, AuthModel> = {
  seek: 'api-key',
  gmail: 'oauth-loopback',
  msgraph: 'oauth-loopback',
  imap: 'app-password',
}
const KIND_LABELS: Record<AccountKind, string> = {
  seek: 'Seek Mail',
  gmail: 'Gmail',
  msgraph: 'Outlook',
  imap: 'QQ 邮箱',
}

export interface StoredAccount {
  /** 本机稳定 ID，永不复用 */
  id: string
  kind: AccountKind
  auth: AuthModel
  label: string
  /** 首次添加时可能为空，读取邮箱列表后回填 */
  address: string
  /** Keychain 键名，绝不含密钥本身 */
  secretRef: string
  createdAt: string
  /** 旧 Seek 密钥的引用标记 */
  legacyRef?: boolean
  needsReauth?: boolean
}

export interface AccountIndex {
  version: 1
  activeId?: string
  accounts: StoredAccount[]
  /** 旧密钥只迁移一次；否则用户移除该账号后，下次启动会被重新迁回。 */
  legacyMigrated?: boolean
}

export const ACCOUNTS_KEY = 'seek-mail.accounts.v1'
export const LEGACY_ACCOUNT_ID = 'seek-legacy'

const ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/

export function secretNameFor(accountId: string): string {
  if (!ID_PATTERN.test(accountId)) throw new Error('账号 ID 格式无效。')
  return `seek-mail.acct.${accountId}.secret`
}

export function emptyIndex(): AccountIndex {
  return { version: 1, accounts: [] }
}

function isKind(value: unknown): value is AccountKind {
  return typeof value === 'string' && (ACCOUNT_KINDS as readonly string[]).includes(value)
}

function isSecretRef(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('seek-mail.')) return false
  if (value === LEGACY_SECRET_KEY) return true
  return /^seek-mail\.acct\.[A-Za-z0-9_-]{6,64}\.secret$/.test(value)
}

function normalizeAccount(value: unknown): StoredAccount | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) return null
  if (!isKind(item.kind)) return null
  if (!isSecretRef(item.secretRef)) return null
  const address = typeof item.address === 'string' ? item.address.trim() : ''
  const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 60) : (address || KIND_LABELS[item.kind])
  const account: StoredAccount = {
    id: item.id,
    kind: item.kind,
    auth: AUTH_BY_KIND[item.kind],
    label,
    address,
    secretRef: item.secretRef,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
  }
  if (item.legacyRef === true) account.legacyRef = true
  if (item.needsReauth === true) account.needsReauth = true
  return account
}

/** 纯函数：容忍脏数据，只丢弃畸形项，不抛错、不猜测。 */
export function normalizeIndex(raw: unknown): AccountIndex {
  const empty = emptyIndex()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  const data = raw as Record<string, unknown>
  const list = Array.isArray(data.accounts) ? data.accounts : []
  const accounts: StoredAccount[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const account = normalizeAccount(item)
    if (!account || seen.has(account.id)) continue
    seen.add(account.id)
    accounts.push(account)
  }
  const activeId = typeof data.activeId === 'string' && seen.has(data.activeId) ? data.activeId : undefined
  const index: AccountIndex = { version: 1, accounts }
  if (activeId) index.activeId = activeId
  if (data.legacyMigrated === true) index.legacyMigrated = true
  return index
}

/**
 * 引用式迁移：只有确实存在旧密钥、且尚无 Seek 账号时才补一条。
 * 第二次调用不会重复添加；旧 Keychain 条目原样保留。
 */
export function migrateLegacy(hasLegacyKey: boolean, index: AccountIndex, now: string): AccountIndex {
  if (!hasLegacyKey || index.legacyMigrated) return index
  if (index.accounts.some(account => account.kind === 'seek')) return index
  const legacy: StoredAccount = {
    id: LEGACY_ACCOUNT_ID,
    kind: 'seek',
    auth: 'api-key',
    label: KIND_LABELS.seek,
    address: '',
    secretRef: LEGACY_SECRET_KEY,
    createdAt: now,
    legacyRef: true,
  }
  return { ...index, accounts: [legacy, ...index.accounts], activeId: index.activeId || legacy.id, legacyMigrated: true }
}

/** Phase 0：Seek 只允许一个账号；其余 provider 不受限。 */
export function canAddKind(kind: AccountKind, index: AccountIndex): boolean {
  if (!isKind(kind)) return false
  if (kind !== 'seek') return true
  return !index.accounts.some(account => account.kind === 'seek')
}

export function seekAccountFrom(id: string, address: string, now: string, label?: string): StoredAccount {
  const trimmed = address.trim()
  return {
    id,
    kind: 'seek',
    auth: 'api-key',
    label: (label || '').trim() || trimmed || KIND_LABELS.seek,
    address: trimmed,
    secretRef: secretNameFor(id),
    createdAt: now,
  }
}

function reshape(index: AccountIndex, accounts: StoredAccount[], activeId?: string): AccountIndex {
  const next: AccountIndex = { version: 1, accounts }
  if (activeId) next.activeId = activeId
  if (index.legacyMigrated) next.legacyMigrated = true
  return next
}

/** 同 id 覆盖；同 kind 同地址视为同一账号，避免重复添加。 */
export function upsertAccount(index: AccountIndex, account: StoredAccount): AccountIndex {
  const accounts = index.accounts.filter(item => {
    if (item.id === account.id) return false
    if (account.address && item.kind === account.kind && item.address === account.address) return false
    return true
  })
  accounts.push(account)
  return reshape(index, accounts, account.id)
}

export function removeAccount(index: AccountIndex, accountId: string): AccountIndex {
  const accounts = index.accounts.filter(item => item.id !== accountId)
  const activeId = index.activeId === accountId ? accounts[0]?.id : index.activeId
  return reshape(index, accounts, activeId)
}

export function setActive(index: AccountIndex, accountId: string): AccountIndex {
  const exists = index.accounts.some(item => item.id === accountId)
  if (!exists) return index
  return reshape(index, index.accounts, accountId)
}

export function activeAccount(index: AccountIndex): StoredAccount | null {
  if (!index.accounts.length) return null
  return index.accounts.find(item => item.id === index.activeId) || index.accounts[0]
}

export function findAccount(index: AccountIndex, accountId: string): StoredAccount | null {
  return index.accounts.find(item => item.id === accountId) || null
}

/* ------------------------------------------------------------------ */
/* IO：仅这些函数触碰 Storage / Keychain                                */
/* ------------------------------------------------------------------ */

export function loadAccountIndex(): AccountIndex {
  let raw: unknown
  try { raw = Storage.get<AccountIndex>(ACCOUNTS_KEY) } catch { raw = undefined }
  return normalizeIndex(raw)
}

export function saveAccountIndex(index: AccountIndex): void {
  const payload: AccountIndex = { version: 1, accounts: index.accounts }
  if (index.activeId) payload.activeId = index.activeId
  if (index.legacyMigrated) payload.legacyMigrated = true
  let ok = false
  try { ok = Storage.set(ACCOUNTS_KEY, payload) === true } catch { ok = false }
  if (!ok) throw new Error('无法保存账号列表，请稍后重试。')
}

/** 无法确认 Keychain 状态时按“存在”处理，宁可阻止覆盖，也不静默丢弃旧密钥。 */
export function legacySecretPresent(): boolean {
  try { return Keychain.contains(LEGACY_SECRET_KEY) === true } catch { return true }
}

export function ensureMigrated(now: string): AccountIndex {
  const current = loadAccountIndex()
  const next = migrateLegacy(legacySecretPresent(), current, now)
  const changed = next.accounts.length !== current.accounts.length || (next.legacyMigrated === true && current.legacyMigrated !== true)
  if (changed) {
    try { saveAccountIndex(next) } catch { return next }
  }
  return next
}