/**
 * 发送结果隔离（日志式，替代单布尔）。
 *
 * 规则：
 * - 记录只在本机保存元数据：账号/作用域/状态/尝试次数/时间；不含收件人、主题、正文、附件、token。
 * - 锁的粒度是“账号 + 作用域”，查询与解锁一律按 accountId 隔离：A 账号结果不明不影响 B。
 * - 进程崩溃后不可能仍有请求在途，因此加载时 sending 一律升级为 unknown，绝不停在 sending。
 * - 写盘失败即拒绝发送（沿用原有“存不下就不发”的原则），不静默放行。
 */
export type SendState = 'sending' | 'unknown' | 'sent' | 'rejected'

export type SendJournalCode = 'send_locked' | 'duplicate_id' | 'journal_unavailable' | 'invalid_record'

export class SendJournalError extends Error {
  readonly code: SendJournalCode
  constructor(message: string, code: SendJournalCode) {
    super(message)
    this.name = 'SendJournalError'
    this.code = code
  }
}

export interface SendRecord {
  /** 同时是本次发送的 clientMessageId，用于事后核对 */
  id: string
  accountId: string
  scopeId: string
  state: SendState
  attempt: number
  createdAt: string
  updatedAt: string
}

export interface BeginSendInput {
  accountId: string
  scopeId: string
  id: string
  now: string
}

const STATES: readonly SendState[] = ['sending', 'unknown', 'sent', 'rejected']
/** 与 api.ts 的 SEND_LOCK_KEY 保持一致；1b 统一为单一导出。 */
export const LEGACY_PENDING_KEY = 'seek-mail.pending-send-check'
export const JOURNAL_KEY = 'seek-mail.send-journal.v1'

function isState(value: unknown): value is SendState {
  return typeof value === 'string' && (STATES as readonly string[]).includes(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value)
}

function normalizeRecord(value: unknown): SendRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (!isText(item.id) || !isText(item.accountId)) return null
  if (typeof item.scopeId !== 'string' || /[\u0000-\u001f\u007f]/.test(item.scopeId)) return null
  if (!isState(item.state)) return null
  const attempt = typeof item.attempt === 'number' && Number.isSafeInteger(item.attempt) && item.attempt >= 0 ? item.attempt : 0
  if (typeof item.createdAt !== 'string' || typeof item.updatedAt !== 'string') return null
  return {
    id: item.id,
    accountId: item.accountId,
    scopeId: item.scopeId,
    state: item.state,
    attempt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

/** 已结束的状态不落盘（它们不构成锁），畸形项直接丢弃。 */
export function normalizeJournal(raw: unknown): SendRecord[] {
  if (!Array.isArray(raw)) return []
  const records: SendRecord[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const record = normalizeRecord(item)
    if (!record) continue
    if (record.state === 'sent' || record.state === 'rejected') continue
    if (seen.has(record.id)) continue
    seen.add(record.id)
    records.push(record)
  }
  return records
}

/** 加载时调用：进程已死，sending 不可能仍在途。 */
export function recoverInterrupted(records: readonly SendRecord[], now: string): SendRecord[] {
  return records.map(record => record.state === 'sending'
    ? { ...record, state: 'unknown' as SendState, updatedAt: now }
    : record)
}

export function pendingFor(records: readonly SendRecord[], accountId: string): SendRecord[] {
  return records.filter(record => record.accountId === accountId)
}

export function hasUnknown(records: readonly SendRecord[], accountId: string): boolean {
  return records.some(record => record.accountId === accountId && (record.state === 'unknown' || record.state === 'sending'))
}

export function canSend(records: readonly SendRecord[], accountId: string): boolean {
  return !hasUnknown(records, accountId)
}

export function beginSend(records: readonly SendRecord[], input: BeginSendInput): { records: SendRecord[]; record: SendRecord } {
  if (!isText(input.accountId)) throw new SendJournalError('发送标识缺少账号，已取消本次发送。', 'invalid_record')
  if (!isText(input.id)) throw new SendJournalError('发送标识无效，已取消本次发送。', 'invalid_record')
  if (records.some(record => record.id === input.id)) {
    throw new SendJournalError('发送标识重复，已取消本次发送。', 'duplicate_id')
  }
  if (hasUnknown(records, input.accountId)) {
    throw new SendJournalError('该账号上一封发送结果待核对，请先在网页核对并解锁。', 'send_locked')
  }
  const record: SendRecord = {
    id: input.id,
    accountId: input.accountId,
    scopeId: typeof input.scopeId === 'string' ? input.scopeId : '',
    state: 'sending',
    attempt: 1,
    createdAt: input.now,
    updatedAt: input.now,
  }
  return { records: [...records, record], record }
}

/** 明确成功或明确被拒：直接移除记录。 */
export function settle(records: readonly SendRecord[], id: string): SendRecord[] {
  return records.filter(record => record.id !== id)
}

export function markUnknown(records: readonly SendRecord[], id: string, now: string): SendRecord[] {
  return records.map(record => record.id === id
    ? { ...record, state: 'unknown' as SendState, updatedAt: now }
    : record)
}

/** 用户显式核对后解锁。 */
export function acknowledge(records: readonly SendRecord[], id: string): SendRecord[] {
  return records.filter(record => record.id !== id)
}

/** 旧布尔为 true 且该账号没有任何新记录时补一条占位，保证“旧锁”不会因为新 UI 而消失。 */
export function legacyPendingRecord(records: readonly SendRecord[], accountId: string, now: string): SendRecord[] {
  if (!isText(accountId)) return [...records]
  if (pendingFor(records, accountId).length > 0) return [...records]
  return [...records, {
    id: `legacy:${accountId}`,
    accountId,
    scopeId: '',
    state: 'unknown',
    attempt: 1,
    createdAt: now,
    updatedAt: now,
  }]
}

/** 生成可写入 Message-ID 的标识；域名由调用方注入，本函数不猜测。 */
export function clientMessageId(token: string, domain: string): string {
  if (!isText(token) || !/^[A-Za-z0-9._-]{8,80}$/.test(token)) throw new SendJournalError('发送标识生成失败。', 'invalid_record')
  if (!isText(domain) || !/^[A-Za-z0-9.-]{3,120}$/.test(domain)) throw new SendJournalError('发送标识域名无效。', 'invalid_record')
  return `<${token}@${domain}>`
}

/* ------------------------------------------------------------------ */
/* IO：仅这些函数触碰 Storage                                           */
/* ------------------------------------------------------------------ */

export interface JournalStore {
  read(): unknown
  write(records: SendRecord[]): boolean
}

export const defaultJournalStore: JournalStore = {
  read() {
    try { return Storage.get<SendRecord[]>(JOURNAL_KEY) } catch { return null }
  },
  write(records) {
    try { return Storage.set(JOURNAL_KEY, records) === true } catch { return false }
  },
}

export function loadJournal(store: JournalStore, now: string): SendRecord[] {
  return recoverInterrupted(normalizeJournal(store.read()), now)
}

/** 写盘失败即抛错：调用方必须因此取消本次发送。 */
export function persistJournal(store: JournalStore, records: readonly SendRecord[]): void {
  const next = records.filter(record => record.state !== 'sent' && record.state !== 'rejected')
  if (!store.write(next)) {
    throw new SendJournalError('无法保存发送安全标记，本次没有发送。请检查本机存储。', 'journal_unavailable')
  }
}

export function legacyPending(): boolean {
  try { return Storage.get<boolean>(LEGACY_PENDING_KEY) === true } catch { return true }
}

export function clearLegacyPending(): void {
  let ok = false
  try { ok = Storage.set(LEGACY_PENDING_KEY, false) === true } catch { ok = false }
  if (!ok) throw new SendJournalError('无法清除旧的发送安全标记，请保持锁定并稍后重试。', 'journal_unavailable')
}

export function loadSendJournal(now: string, legacyAccountId?: string): SendRecord[] {
  const records = loadJournal(defaultJournalStore, now)
  if (!legacyAccountId || !legacyPending()) return records
  return legacyPendingRecord(records, legacyAccountId, now)
}