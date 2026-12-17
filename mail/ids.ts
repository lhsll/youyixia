/**
 * 账号作用域的邮件身份。
 *
 * 约束：
 * - 绝不把 Seek 的 Mail.id 放宽成 number | string；数值校验仍留在 api.ts。
 * - 段分隔符 '/' 会与 IMAP 文件夹路径冲突，因此逐段 encodeURIComponent。
 * - parseMailKey 只做结构校验，不猜测：段数不符或解码失败一律返回 null。
 */
export type MailIdKind = 'numeric' | 'gmail' | 'graph' | 'imap-uid'

const MAIL_ID_KINDS: readonly MailIdKind[] = ['numeric', 'gmail', 'graph', 'imap-uid']
const SEGMENTS = 5

export interface MailRef {
  accountId: string
  kind: MailIdKind
  nativeId: string
  scope?: string
  revision?: string
}

function isKind(value: unknown): value is MailIdKind {
  return typeof value === 'string' && (MAIL_ID_KINDS as readonly string[]).includes(value)
}

function requiredSegment(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`MailRef 的${label}无效。`)
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`MailRef 的${label}含控制字符。`)
  return value
}

function optionalSegment(value: unknown, label: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`MailRef 的${label}无效。`)
  return value
}

export function isMailRef(value: unknown): value is MailRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  return typeof item.accountId === 'string' && item.accountId.length > 0
    && isKind(item.kind)
    && typeof item.nativeId === 'string' && item.nativeId.length > 0
    && (item.scope === undefined || typeof item.scope === 'string')
    && (item.revision === undefined || typeof item.revision === 'string')
}

/** 唯一的 React key / 导航身份来源。对同一 ref 幂等。 */
export function mailKey(ref: MailRef): string {
  const accountId = requiredSegment(ref?.accountId, '账号 ID ')
  if (!isKind(ref?.kind)) throw new Error('MailRef 的 ID 类型无效。')
  const nativeId = requiredSegment(ref.nativeId, '邮件 ID ')
  const scope = optionalSegment(ref.scope, '作用域')
  const revision = optionalSegment(ref.revision, '版本')
  try {
    return [accountId, ref.kind, scope, nativeId, revision].map(encodeURIComponent).join('/')
  } catch {
    throw new Error('MailRef 含有无法编码的字符。')
  }
}

export function parseMailKey(key: unknown): MailRef | null {
  if (typeof key !== 'string' || key.length === 0) return null
  const parts = key.split('/')
  if (parts.length !== SEGMENTS) return null
  let decoded: string[]
  try { decoded = parts.map(part => decodeURIComponent(part)) } catch { return null }
  const [accountId, kind, scope, nativeId, revision] = decoded
  if (accountId.length === 0 || nativeId.length === 0 || !isKind(kind)) return null
  if (/[\u0000-\u001f\u007f]/.test(accountId + nativeId + scope + revision)) return null
  const ref: MailRef = { accountId, kind, nativeId }
  if (scope.length > 0) ref.scope = scope
  if (revision.length > 0) ref.revision = revision
  return ref
}

export function isSameMail(a: MailRef | null | undefined, b: MailRef | null | undefined): boolean {
  if (!a || !b) return false
  try { return mailKey(a) === mailKey(b) } catch { return false }
}

export function belongsTo(ref: MailRef | null | undefined, accountId: string): boolean {
  return Boolean(ref) && typeof accountId === 'string' && accountId.length > 0 && ref!.accountId === accountId
}

/**
 * 只对 Seek 的 numeric ref 生效：严格十进制、安全整数、> 0。
 * 任何字符串形态的外域 ID 进入这里都必须抛错，禁止静默 Number()。
 */
export function numericId(ref: MailRef): number {
  if (!isMailRef(ref) || ref.kind !== 'numeric') throw new Error('该邮件 ID 不是 Seek 数值 ID。')
  if (!/^[1-9]\d*$/.test(ref.nativeId)) throw new Error('Seek 邮件 ID 格式无效。')
  const value = Number(ref.nativeId)
  if (!Number.isSafeInteger(value)) throw new Error('Seek 邮件 ID 超出安全整数范围。')
  return value
}