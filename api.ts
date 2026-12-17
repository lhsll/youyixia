/**
 * Seek Mail OpenAPI 客户端
 *
 * BASE: https://seek.li/openapi/v1
 * 认证: Authorization: Bearer sk_live_…
 *
 * 安全约定：
 * - 密钥只存 Keychain（key = KEY），不打印、不写入错误信息。
 * - 请求固定 host；路径必须以 "/" 开头，且拒绝 "//"、"://" 与 CR/LF，防止拼出其他主机。
 * - 拒绝所有重定向（handleRedirect 返回 null），避免 Authorization 被带到第三方。
 * - 错误提示为固定中文文案，不回显服务端响应正文，避免服务端反射密钥。
 * - 不自动重试；写操作网络失败时提示“状态不明”，避免重复发送。
 */

// 使用 Scripting 提供的 fetch / AbortController；Keychain 是脚本作用域的全局安全存储。
import { AbortController, fetch, FormData } from 'scripting'
import type { Response } from 'scripting'
import { MemoryDetailCache } from './mail-detail-cache'
import { seekCacheScope, cachedValue, cacheValue, cacheSeekBody, invalidateLocalScope, cacheGeneration } from './mail-cache-bridge'

export const API_BASE = 'https://seek.li/openapi/v1'

/** Keychain 中保存 API Key 的键名 */
export const KEY = 'seek-mail.api-key'

const REQUEST_TIMEOUT_MS = 25 * 1000
/** Conservative, contract-backed page size: the same 50 already used by /mails/unread.
 *  Do not raise to a guessed server maximum. */
export const LIST_LIMIT = 50
const UNREAD_LIMIT = 50

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export interface Mailbox {
  id: number
  address: string
  alias?: string | null
  domainId?: number
  ownerId?: number
  isReserved?: boolean
  doNotDisturb?: boolean
  archiveCount?: number
  archiveLimit?: number
  clientAccessAdmin?: boolean
  clientAccessUser?: boolean
  sendDisabled?: boolean
  forwardTo?: string
  forwardKeepCopy?: boolean
  forwardDeleteDays?: number
  status?: number
  createdAt?: string
}

export interface Mail {
  id: number
  mailboxId: number
  folderId?: number | null
  fromAddress: string
  fromName?: string
  toAddress?: string
  subject?: string
  bodyText?: string
  bodyHtml?: string
  isRead?: boolean
  isFlagged?: boolean
  hasAttachments?: boolean
  isPinned?: boolean
  importance?: string
  receivedAt?: string
  createdAt?: string
  status?: string
  tags?: Tag[]
}

const readerCache = new MemoryDetailCache<Mail>({ ttlMs: 60_000, maxEntries: 6, maxBytes: 4 * 1024 * 1024, sizeOf: mail => 2 * JSON.stringify(mail).length, clone: mail => ({ ...mail, ...(mail.tags ? { tags: mail.tags.map(tag => ({ ...tag })) } : {}) }) })
export function clearMailReaderCache(): void { readerCache.clear() }

export interface UnreadMail {
  id: number
  mailboxId: number
  mailboxAddress: string
  fromAddress: string
  fromName: string
  subject: string
  verificationCode?: string
  receivedAt: string
}

/**
 * 附件元数据。下载接口按 `index` 寻址（GET /mails/{id}/attachments/{index}），
 * 不是按 `id`；且返回二进制，未声明文件名，需要独立的二进制请求通道。
 */
export interface Attachment {
  id: number
  mailId?: number
  index: number
  filename: string
  contentType: string
  size: number
  isInline?: boolean
  contentId?: string
  createdAt?: string
}

export interface Folder {
  id: number
  name: string
  color?: string
  icon?: string
  sortOrder?: number
  mailCount?: number
  unreadCount?: number
  createdAt?: string
}

export interface Tag {
  id: number
  name: string
  color?: string
  isSystem?: boolean
  createdAt?: string
}

export interface Contact {
  id: number
  name?: string
  email: string
  source?: string
  lastContactAt?: string | null
  createdAt?: string
  updatedAt?: string
}

export interface MailFilter {
  id: number
  name: string
  conditions: Record<string, unknown>
  actions: Record<string, unknown>
  priority?: number
  isActive?: boolean
  createdAt?: string
}

export interface Signature {
  id: number
  mailboxId?: number | null
  name: string
  contentText: string
  contentHtml?: string
  isDefault?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface MailboxReleaseHold {
  mailboxId: number
  mailboxAddress: string
  requestedAt?: string
  releaseAfter?: string
  status?: 'pending' | 'finalizing' | 'failed' | string
  previousStatus?: number
  lastFailedAt?: string | null
  attemptCount?: number
}

export interface StorageUsage {
  userId?: number
  username?: string
  mailboxCount?: number
  storageUsed?: number
  storageQuota?: number
  effectiveQuota?: number
  usagePercent?: number
  quotaSource?: string
}

export interface Quota {
  storage?: { used?: number; quota?: number; usagePercent?: number; quotaSource?: string }
  mailboxes?: { count?: number }
}

/** 常规接口响应 { data, pagination? } */
export interface Envelope<T> {
  data: T
  pagination?: {
    total: number
    limit: number
    offset: number
  }
}

/** /mails/unread 的游标分页响应 */
export interface UnreadPage {
  data: UnreadMail[]
  page: {
    limit: number
    hasMore: boolean
    nextCursor: string
  }
}

export interface ListMailsParams {
  mailboxId?: number
  folder?: string
  folderId?: number
  tagId?: number
  search?: string
  offset?: number
}

/**
 * 官方 /send 请求体中没有附件字段，也没有把 /upload/attachment 的返回关联到发信的字段，
 * 因此附件上传不会假装能作为发送附件使用。
 */
export interface SendMailParams {
  mailboxId: number
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  bodyHtml?: string
}

export type SeekMailErrorCode =
  | 'validation'
  | 'auth'
  | 'forbidden'
  | 'rate_limit'
  | 'conflict'
  | 'not_found'
  | 'redirect'
  | 'timeout'
  | 'network'
  | 'server'
  | 'unknown'

/** 统一的、可安全展示的错误（不含响应正文与密钥） */
export class SeekMailError extends Error {
  readonly code: SeekMailErrorCode
  readonly status?: number

  constructor(message: string, code: SeekMailErrorCode, status?: number) {
    super(message)
    this.name = 'SeekMailError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

/* ------------------------------------------------------------------ */
/* 密钥管理                                                            */
/* ------------------------------------------------------------------ */

function normalizeKey(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim() : ''
}

/** 校验密钥格式（同时防止空白/控制字符注入请求头） */
function assertKeyFormat(value: string): void {
  if (!value.startsWith('sk_live_') || !/^sk_live_[\x21-\x7E]+$/.test(value)) {
    throw new SeekMailError('API Key 格式无效，请重新填写以 sk_live_ 开头的密钥。', 'validation')
  }
}

/** 读取已保存的 API Key；未保存时返回空字符串 */
export function getKey(): string {
  try {
    return normalizeKey(Keychain.get(KEY))
  } catch {
    return ''
  }
}

/** 保存 API Key。格式不合法或 Keychain 写入失败时抛出 SeekMailError */
export function saveKey(key: string): void {
  clearMailReaderCache()
  const value = normalizeKey(key)
  if (value.length === 0) {
    throw new SeekMailError('API Key 不能为空，请填写以 sk_live_ 开头的密钥。', 'validation')
  }
  assertKeyFormat(value)

  const previousScope = seekCacheScope(getKey())
  let ok = false
  try {
    ok = Keychain.set(KEY, value)
  } catch {
    ok = false
  }
  if (!ok) {
    throw new SeekMailError('保存 API Key 失败，请稍后重试。', 'unknown')
  }
  invalidateLocalScope(previousScope)
  invalidateLocalScope(seekCacheScope(value))
}

/** 清除已保存的 API Key；无法确认已清除时抛错，避免用户误以为成功 */
export function clearKey(): void {
  clearMailReaderCache()
  invalidateLocalScope(seekCacheScope(getKey()))
  let removed = false
  try {
    removed = Keychain.remove(KEY)
  } catch {
    removed = false
  }

  let stillExists = false
  try {
    stillExists = Keychain.contains(KEY)
  } catch {
    // 无法确认是否已清除，按失败处理
    stillExists = true
  }

  if (!removed || stillExists) {
    throw new SeekMailError('清除 API Key 失败，请稍后重试。', 'unknown')
  }
}

// 只保存无正文/收件人/密钥的布尔安全标记，防止关闭写信页后绕过结果核对。
const SEND_LOCK_KEY = 'seek-mail.pending-send-check'
let sendPending = false
export function hasPendingSend(): boolean {
  if (sendPending) return true
  try { return Storage.get<boolean>(SEND_LOCK_KEY) === true } catch { return true }
}
export function acknowledgePendingSend(): void {
  try {
    if (!Storage.set(SEND_LOCK_KEY, false)) throw new Error()
    sendPending = false
  } catch { throw new SeekMailError('无法清除发送安全标记，请保持锁定并稍后重试。', 'unknown') }
}
function lockPendingSend(): void {
  if (hasPendingSend()) throw new SeekMailError('上一发送请求需要先在网页核对，请显式解锁后再发送。', 'unknown')
  try {
    if (!Storage.set(SEND_LOCK_KEY, true)) throw new Error()
    sendPending = true
  } catch { throw new SeekMailError('无法保存发送安全标记，本次没有发送。请检查本机存储。', 'validation') }
}

/* ------------------------------------------------------------------ */
/* 路径 / 参数校验                                                     */
/* ------------------------------------------------------------------ */

function validatePath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new SeekMailError('接口路径无效。', 'validation')
  }
  if (!path.startsWith('/')) {
    throw new SeekMailError('接口路径必须以 “/” 开头。', 'validation')
  }
  if (/[\r\n]/.test(path)) {
    throw new SeekMailError('接口路径包含非法字符。', 'validation')
  }
  if (path.includes('://')) {
    throw new SeekMailError('接口路径不允许包含完整网址。', 'validation')
  }
  const pathOnly = path.split('?')[0]
  if (pathOnly.includes('//')) {
    throw new SeekMailError('接口路径不允许出现 “//”。', 'validation')
  }
  if (/[\\\s]/.test(pathOnly) || /[#\u0000-\u0020\u007f]/.test(path)) {
    throw new SeekMailError('接口路径包含非法字符。', 'validation')
  }
  let decoded: string
  try { decoded = decodeURIComponent(pathOnly) } catch { throw new SeekMailError('接口路径编码无效。', 'validation') }
  if (decoded.includes('\\') || decoded.includes('//') || decoded.split('/').some(part => part === '.' || part === '..') || /[\u0000-\u001f\u007f]/.test(decoded)) {
    throw new SeekMailError('接口路径包含非法路径片段。', 'validation')
  }
  return path
}

function positiveInt(value: unknown, label: string): number {
  // 用安全整数校验，避免超过 2^53 的 ID 因精度丢失而误操作其他记录
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new SeekMailError(`${label}无效，请刷新后重试。`, 'validation')
  }
  return value
}

function nonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SeekMailError(`${label}无效，请刷新后重试。`, 'validation')
  }
  return value
}

function mailId(id: number): string {
  return String(positiveInt(id, '邮件 ID '))
}

function buildQuery(
  params: Record<string, string | number | undefined | null>
): string {
  const parts: string[] = []
  for (const name of Object.keys(params)) {
    const value = params[name]
    if (value === undefined || value === null) continue
    if (typeof value === 'string') {
      if (value.length === 0) continue
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`)
    }
  }
  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

function normalizeAddressList(
  list: unknown,
  label: string,
  required: boolean
): string[] {
  if (list === undefined || list === null) {
    if (required) {
      throw new SeekMailError(`请至少填写一个${label}地址。`, 'validation')
    }
    return []
  }
  if (!Array.isArray(list)) {
    throw new SeekMailError(`${label}地址格式不正确，请检查后重试。`, 'validation')
  }

  const result: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') {
      throw new SeekMailError(`${label}地址格式不正确，请检查后重试。`, 'validation')
    }
    const address = item.trim()
    if (address.length === 0) continue
    if (/[\r\n\u0000-\u001F\u007F]/.test(address) || !address.includes('@')) {
      throw new SeekMailError(`${label}地址格式不正确，请检查后重试。`, 'validation')
    }
    result.push(address)
  }

  if (required && result.length === 0) {
    throw new SeekMailError(`请至少填写一个${label}地址。`, 'validation')
  }
  return result
}

function expectData<T>(payload: Envelope<T> | undefined, label: string, writeResult = false): T {
  if (!payload || typeof payload !== 'object' || !('data' in payload) || payload.data === null || payload.data === undefined) {
    throw new SeekMailError(writeResult ? `写操作返回结构异常（${label}）。请先在网页核对结果，不要重复提交。` : `接口返回结构异常（${label}），请刷新或检查官方服务。`, 'unknown')
  }
  return payload.data
}

function expectArray<T>(value: unknown, label: string): T[] {
  if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new SeekMailError(`接口返回结构异常（${label}），请刷新或检查官方服务。`, 'unknown')
  }
  return value as T[]
}

/** Live API encodes several empty collections as { data: null }, not [].
 * Accept only explicit null for list endpoints; missing data and malformed items
 * remain errors. Return a NEW envelope so callers never receive the raw null.
 */
export function normalizeListResponse<T>(payload: unknown, label: string): Envelope<T[]> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('data' in payload) || payload.data === undefined) {
    throw new SeekMailError(`接口返回结构异常（${label}），请刷新或检查官方服务。`, 'unknown')
  }
  const envelope = payload as Envelope<T[] | null>
  const items = expectArray<T>(envelope.data === null ? [] : envelope.data, label)
  const p = envelope.pagination
  if (p !== undefined) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || ![p.total, p.limit, p.offset].every(v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || (p.limit === 0 && !(p.total === 0 && p.offset === 0 && items.length === 0)) || (envelope.data === null && p.total > p.offset)) {
      throw new SeekMailError(`接口返回分页结构异常（${label}），请刷新或检查官方服务。`, 'unknown')
    }
  }
  // Empty release-hold lists use pagination { total: 0, limit: 0, offset: 0 }.
  return { ...envelope, data: items }
}

/** Accept documented flat detail and the observed { data: { mail, tags } }.
 * Never treat the wrapper itself as a Mail; preserve explicit empty tags for
 * organization read-back. Missing tag information is not invented as empty.
 */
export function normalizeMailResponse(payload: unknown, expectedId: number): Mail {
  const malformed = () => new SeekMailError('接口返回结构异常（getMail），请稍后再试。', 'unknown')
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('data' in payload)) throw malformed()
  const data: unknown = payload.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw malformed()
  const wrapper = data as Record<string, unknown>
  const source = 'mail' in wrapper ? wrapper.mail : wrapper
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw malformed()
  const mail = source as Record<string, unknown>
  if (!Number.isSafeInteger(expectedId) || expectedId <= 0 || mail.id !== expectedId || typeof mail.mailboxId !== 'number' || !Number.isSafeInteger(mail.mailboxId) || mail.mailboxId <= 0 || typeof mail.fromAddress !== 'string') throw malformed()
  const outerTags = 'mail' in wrapper ? wrapper.tags : undefined
  // Some responses duplicate tags; null in the wrapper must not discard a
  // populated tag array on the inner mail. Prefer explicit outer arrays.
  const tags = outerTags === null && Array.isArray(mail.tags) ? mail.tags : outerTags !== undefined ? outerTags : mail.tags
  return { ...mail, ...(tags !== undefined ? { tags: expectArray<Tag>(tags === null ? [] : tags, 'getMail.tags') } : {}) } as unknown as Mail
}

/* ------------------------------------------------------------------ */
/* 底层请求                                                            */
/* ------------------------------------------------------------------ */

function httpError(status: number, isWrite: boolean): SeekMailError {
  if (status === 400) return new SeekMailError('请求参数有误，请检查填写内容后重试。', 'validation', status)
  if (status === 401) return new SeekMailError('API Key 无效或已失效，请重新填写 sk_live_ 密钥。', 'auth', status)
  if (status === 403) return new SeekMailError('当前 API Key 无权访问该接口，请检查密钥权限。', 'forbidden', status)
  if (status === 404) return new SeekMailError('未找到对应的邮件或资源，可能已被删除。', 'not_found', status)
  if (status === 409) return new SeekMailError('操作冲突，服务器已拒绝请求。请刷新状态后检查。', 'conflict', status)
  if (status === 413) return new SeekMailError('文件或请求体超过服务器上限，请换用更小的文件。', 'validation', status)
  if (status === 422) return new SeekMailError('请求内容未通过校验，请检查后重试。', 'validation', status)
  if (status === 429) return new SeekMailError('请求过于频繁，请稍后重试。', 'rate_limit', status)
  if (status >= 500) {
    return isWrite
      ? new SeekMailError('Seek Mail 服务端异常，操作结果待核对，请勿重复提交。', 'server', status)
      : new SeekMailError('Seek Mail 服务暂时不可用，请稍后再试。', 'server', status)
  }
  return new SeekMailError(`请求失败（HTTP ${status}），请稍后再试。`, 'unknown', status)
}

function transportError(
  error: unknown,
  method: string,
  timedOut: boolean,
  isSend: boolean
): SeekMailError {
  const name =
    typeof error === 'object' && error !== null
      ? (error as { name?: unknown }).name
      : undefined
  const isAbort = name === 'AbortError'
  const isTimeout = timedOut || name === 'TimeoutError'
  const isWrite = method !== 'GET' && method !== 'HEAD'

  if (isTimeout) {
    return new SeekMailError(
      isSend
        ? '请求超时，发送状态不明。请先在 Seek Mail 网页端核对是否已发送，不要盲目重试。'
        : isWrite
          ? '请求超时，操作结果不明。请先刷新相应列表或在网页端核对，不要盲目重试。'
          : '请求超时（25 秒），请检查网络后重试。',
      'timeout'
    )
  }
  if (isAbort) {
    return new SeekMailError(
      isWrite ? '请求已取消，操作结果待核对，请勿重复提交。' : '请求已取消。',
      'network'
    )
  }
  return new SeekMailError(
    isSend
      ? '网络异常，发送状态不明。请先在 Seek Mail 网页端核对是否已发送，不要盲目重试。'
      : isWrite
        ? '网络异常，操作结果不明。请先刷新相应列表或在网页端核对，不要盲目重试。'
        : '网络异常，请检查网络连接后重试。',
    'network'
  )
}

/**
 * 发起一次 API 请求，返回服务端完整 JSON（不解包 data）。
 * 不记录响应内容或密钥，不自动重试。
 */
export async function request<T>(
  path: string,
  method: string = 'GET',
  body?: unknown,
  keyOverride?: string,
  transport: typeof fetch = fetch
): Promise<T | undefined> {
  const safePath = validatePath(path)
  const verb = String(method || 'GET').toUpperCase()
  if (!/^[A-Z]+$/.test(verb)) {
    throw new SeekMailError('请求方法无效。', 'validation')
  }

  const isWrite = verb !== 'GET' && verb !== 'HEAD'
  const pathOnly = safePath.split('?')[0]
  const isSend = pathOnly === '/send'
  if (isWrite) clearMailReaderCache()

  const override = normalizeKey(keyOverride)
  const key = override.length > 0 ? override : getKey()
  if (key.length === 0) {
    throw new SeekMailError('尚未填写 Seek Mail API Key，请先在设置中保存密钥。', 'auth')
  }
  assertKeyFormat(key)
  if (isWrite && !keyOverride) invalidateLocalScope(seekCacheScope(key))

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
  }

  let payload: string | FormData | undefined
  if (body !== undefined && isWrite) {
    if (body instanceof FormData) {
      // multipart 边界由 fetch 生成，禁止手写 Content-Type。
      payload = body
    } else {
      try { payload = JSON.stringify(body) } catch {
        throw new SeekMailError('请求内容无法序列化，请检查填写内容。', 'validation')
      }
      headers['Content-Type'] = 'application/json'
    }
  }

  const url = `${API_BASE}${safePath}`
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      controller.abort()
    } catch {
      // 忽略
    }
  }, REQUEST_TIMEOUT_MS)

  try {
    let response: Response
    try {
      response = await transport(url, {
        method: verb,
        headers,
        body: payload,
        signal: controller.signal,
        timeout: REQUEST_TIMEOUT_MS / 1000,
        // 拒绝所有重定向：Authorization 不能被带到其他地址
        handleRedirect: async () => null,
      })
    } catch (error) {
      throw transportError(error, verb, timedOut, isSend)
    }

    const status = response.status
    const redirected =
      (status >= 300 && status < 400) ||
      (response as Response & { redirected?: boolean }).redirected === true
    if (redirected) {
      throw new SeekMailError(
        '接口返回了重定向，已拒绝跟随以保护 API Key。请检查网络或代理设置。',
        'redirect',
        status
      )
    }

    if (!response.ok) {
      // 不读取、不输出错误响应正文
      throw httpError(status, isWrite)
    }

    // 官方上传接口只定义成功状态，不读取或猜测未知响应内容。
    if (pathOnly === '/upload/attachment' && verb === 'POST') return undefined

    // 超时计时器保留到读完响应体再清理，避免响应体读取阶段无限等待
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      if (isWrite) {
        // 服务端可能已处理，只是本地读取失败
        throw new SeekMailError('操作结果待核对，请勿重复提交。', 'unknown', status)
      }
      const name =
        typeof error === 'object' && error !== null
          ? (error as { name?: unknown }).name
          : undefined
      if (timedOut || name === 'AbortError' || name === 'TimeoutError') {
        throw new SeekMailError('请求超时（25 秒），请检查网络后重试。', 'timeout', status)
      }
      throw new SeekMailError('读取服务端响应失败，请稍后重试。', 'unknown', status)
    }

    if (text.trim().length === 0) {
      // 写操作（send / read / flag）官方 200 未定义响应体，空响应按成功处理
      if (isWrite) return undefined
      if (status === 204) return undefined
      throw new SeekMailError('服务端返回了空响应，请稍后再试。', 'unknown', status)
    }

    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      throw new SeekMailError(isWrite ? '操作结果待核对，请勿重复提交。' : '服务端返回格式异常，请刷新或检查官方服务。', 'unknown', status)
    }
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      throw new SeekMailError(isWrite ? '成功状态中包含错误响应，操作结果待核对，请勿重复提交。' : '服务端返回了错误响应，请检查官方服务。', 'unknown', status)
    }
    return parsed as T
  } finally {
    if (isWrite) { clearMailReaderCache(); if (!keyOverride) invalidateLocalScope(seekCacheScope(key)) }
    clearTimeout(timer)
  }
}

/**
 * 读取二进制响应。只用于官方明确返回 octet-stream 的附件下载接口，
 * 不把二进制内容转成字符串，也不写入本地磁盘。
 */
export async function requestBinary(path: string, expectedSize?: number, keyOverride?: string, transport: typeof fetch = fetch): Promise<Data> {
  const safePath = validatePath(path)
  if (expectedSize !== undefined) {
    nonNegativeInt(expectedSize, '附件大小 ')
    if (expectedSize > ATTACHMENT_MEMORY_LIMIT) throw new SeekMailError('附件超过本客户端 25 MiB 单文件保护上限，请使用网站下载。', 'validation')
  }
  const key = keyOverride === undefined ? getKey() : normalizeKey(keyOverride)
  if (key.length === 0) {
    throw new SeekMailError('尚未填写 Seek Mail API Key，请先在设置中保存密钥。', 'auth')
  }
  assertKeyFormat(key)

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { controller.abort() } catch { /* ignore */ }
  }, REQUEST_TIMEOUT_MS)

  try {
    let response: Response
    try {
      response = await transport(`${API_BASE}${safePath}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/octet-stream' },
        signal: controller.signal,
        timeout: REQUEST_TIMEOUT_MS / 1000,
        handleRedirect: async () => null,
      })
    } catch (error) {
      throw transportError(error, 'GET', timedOut, false)
    }

    const redirected =
      (response.status >= 300 && response.status < 400) ||
      (response as Response & { redirected?: boolean }).redirected === true
    if (redirected) {
      throw new SeekMailError(
        '接口返回了重定向，已拒绝跟随以保护 API Key。请检查网络或代理设置。',
        'redirect',
        response.status
      )
    }
    if (!response.ok) throw httpError(response.status, false)

    try {
      const mime = (response.headers.get('Content-Type') || response.mimeType || '').split(';')[0].trim().toLowerCase()
      if (mime !== 'application/octet-stream') {
        controller.abort()
        throw new SeekMailError('附件接口没有返回规范声明的二进制类型，已停止导出，请在网页核对。', 'unknown')
      }
      const rawLength = response.headers.get('Content-Length')
      const length = rawLength === null ? response.expectedContentLength : Number(rawLength)
      if (typeof length === 'number' && Number.isFinite(length) && length > ATTACHMENT_MEMORY_LIMIT) {
        controller.abort()
        throw new SeekMailError('附件超过本客户端 25 MiB 单文件保护上限，请使用网站下载。', 'validation')
      }
      const reader = response.dataStream.getReader()
      const chunks: Data[] = []
      let total = 0
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) break
          if (!part.value) continue
          total += part.value.size
          if (total > ATTACHMENT_MEMORY_LIMIT) {
            controller.abort(); await reader.cancel()
            throw new SeekMailError('附件超过本客户端 25 MiB 单文件保护上限，请使用网站下载。', 'validation')
          }
          chunks.push(part.value)
        }
      } finally { reader.releaseLock() }
      if (expectedSize !== undefined && total !== expectedSize) {
        throw new SeekMailError('下载内容与附件列表中的大小不一致，已停止导出，请刷新附件信息或改用网页。', 'unknown')
      }
      return total === 0 ? Data.fromIntArray([]) : Data.combine(chunks)
    } catch (error) {
      if (error instanceof SeekMailError) throw error
      const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined
      if (timedOut || name === 'AbortError' || name === 'TimeoutError') {
        throw new SeekMailError('附件下载超时，请检查网络后重试。', 'timeout', response.status)
      }
      throw new SeekMailError('读取附件失败，请稍后重试。', 'unknown', response.status)
    }
  } finally {
    clearTimeout(timer)
  }
}

/* ------------------------------------------------------------------ */
/* 业务接口                                                            */
/* ------------------------------------------------------------------ */

/** 获取邮箱列表 GET /mailboxes */
export async function getMailboxes(keyOverride?: string): Promise<Mailbox[]> {
  const result = await request<Envelope<Mailbox[]>>(
    '/mailboxes',
    'GET',
    undefined,
    keyOverride
  )
  return normalizeListResponse<Mailbox>(result, 'getMailboxes').data
}

/** 邮件列表 GET /mails（limit 固定 LIST_LIMIT） */
export async function listMails(
  params: ListMailsParams = {}
): Promise<Envelope<Mail[]>> {
  if (params.mailboxId !== undefined && params.mailboxId !== null) {
    positiveInt(params.mailboxId, '邮箱 ID ')
  }
  if (params.offset !== undefined && params.offset !== null) {
    nonNegativeInt(params.offset, '分页偏移 ')
  }

  if (params.folderId !== undefined && params.folderId !== null) {
    positiveInt(params.folderId, '文件夹 ID ')
  }
  if (params.tagId !== undefined && params.tagId !== null) {
    positiveInt(params.tagId, '标签 ID ')
  }

  const query = buildQuery({
    // 官方查询参数名是 mailbox_id（对外 UI/TS 参数仍用 mailboxId）
    mailbox_id: params.mailboxId,
    folder: params.folder,
    folder_id: params.folderId,
    tag_id: params.tagId,
    search: params.search,
    offset: params.offset,
    limit: LIST_LIMIT,
  })
  const result = await request<Envelope<Mail[]>>(`/mails${query}`)
  return normalizeListResponse<Mail>(result, 'listMails')
}

/** 邮件详情 GET /mails/{id} */
export async function getMail(id: number): Promise<Mail> {
  const key = mailId(id)
  const result = await request<Envelope<Mail>>(`/mails/${key}`)
  return normalizeMailResponse(result, id)
}

/** Reader-only cache. All management/write read-backs continue to call fresh getMail(). */
export async function getMailForReader(id: number, force = false): Promise<Mail> {
  const key = mailId(id)
  const scope = getKey()
  if (!scope) { clearMailReaderCache(); throw new SeekMailError('尚未填写 Seek Mail API Key，请先在设置中保存密钥。', 'auth') }
  const persistentScope = seekCacheScope(scope)
  const token = cacheGeneration(persistentScope)
  const result=await readerCache.read(JSON.stringify([scope,token]), String(key), async () => {
    if (!force) {
      const stored = await cachedValue<Mail>(persistentScope,String(key),'body')
      if (stored && stored.id === id && getKey() === scope && token === cacheGeneration(persistentScope)) return stored
    }
    const mail = await getMail(id)
    if (getKey() !== scope || token !== cacheGeneration(persistentScope)) throw new SeekMailError('账户或邮件状态已变更，请返回收件箱重新打开邮件。', 'auth')
    await cacheSeekBody(persistentScope,mail,token)
    return mail
  }, force)
  if(getKey()!==scope||token!==cacheGeneration(persistentScope))throw new SeekMailError('账户或邮件状态已变更，请返回收件箱重新打开邮件。','auth')
  return result
}

/** 未读邮件（游标分页） GET /mails/unread（limit 固定 50） */
export async function listUnread(cursor?: string): Promise<UnreadPage> {
  const currentCursor = typeof cursor === 'string' ? cursor.trim() : ''
  const query = buildQuery({
    limit: UNREAD_LIMIT,
    cursor: currentCursor,
  })
  const result = await request<UnreadPage>(`/mails/unread${query}`)
  if (!result || typeof result !== 'object' || !result.page) {
    throw new SeekMailError('接口返回结构异常（listUnread），请稍后再试。', 'unknown')
  }
  const data = normalizeListResponse<UnreadMail>(result, 'listUnread').data
  const page = result.page
  const hasMore = Boolean(page.hasMore)
  const nextCursor =
    typeof page.nextCursor === 'string' ? page.nextCursor.trim() : ''

  // 防止无限分页：还有下一页时游标必须存在且必须前进
  if (hasMore && (nextCursor.length === 0 || nextCursor === currentCursor)) {
    throw new SeekMailError(
      '接口返回分页游标异常（缺失或未前进），请稍后再试。',
      'unknown'
    )
  }

  return {
    data,
    page: {
      limit: typeof page.limit === 'number' ? page.limit : UNREAD_LIMIT,
      hasMore,
      nextCursor,
    },
  }
}

/** 标记已读/未读 PUT /mails/{id}/read */
export async function setRead(id: number, read: boolean): Promise<void> {
  const key = mailId(id)
  await request<unknown>(`/mails/${key}/read`, 'PUT', { read: Boolean(read) })
}

/** 标记/取消星标 PUT /mails/{id}/flag */
export async function setFlag(id: number, flagged: boolean): Promise<void> {
  const key = mailId(id)
  await request<unknown>(`/mails/${key}/flag`, 'PUT', { flagged: Boolean(flagged) })
}

/** 附件列表 GET /mails/{id}/attachments */
export async function listAttachments(id: number): Promise<Attachment[]> {
  const key = mailId(id)
  const result = await request<Envelope<Attachment[]>>(
    `/mails/${key}/attachments`
  )
  return normalizeListResponse<Attachment>(result, 'listAttachments').data
}

/** 发送邮件 POST /send */
export async function sendMail(params: SendMailParams): Promise<void> {
  if (!params || typeof params !== 'object') {
    throw new SeekMailError('发送参数缺失，请检查后重试。', 'validation')
  }

  const mailboxId = positiveInt(params.mailboxId, '发件邮箱 ID ')
  const to = normalizeAddressList(params.to, '收件人', true)
  const cc = normalizeAddressList(params.cc, '抄送', false)
  const bcc = normalizeAddressList(params.bcc, '密送', false)

  const subject = typeof params.subject === 'string' ? params.subject.trim() : ''
  if (subject.length === 0) {
    throw new SeekMailError('请填写邮件主题。', 'validation')
  }

  const bodyText = typeof params.bodyText === 'string' ? params.bodyText : ''
  if (bodyText.trim().length === 0) {
    throw new SeekMailError('请填写邮件正文。', 'validation')
  }

  const payload: Record<string, unknown> = {
    mailboxId,
    to,
    subject,
    bodyText,
  }
  if (cc.length > 0) payload.cc = cc
  if (bcc.length > 0) payload.bcc = bcc
  if (typeof params.bodyHtml === 'string' && params.bodyHtml.trim().length > 0) payload.bodyHtml = params.bodyHtml

  lockPendingSend()
  try {
    await request<unknown>('/send', 'POST', payload)
  } catch (e) {
    // 明确拒绝/本地校验失败可清除；传输异常、重定向和未知响应必须人工核对。
    if (e instanceof SeekMailError && ['validation', 'auth', 'forbidden', 'not_found', 'conflict', 'rate_limit'].includes(e.code)) acknowledgePendingSend()
    throw e
  }
  acknowledgePendingSend()
}

/* ------------------------------------------------------------------ */
/* 资源管理接口                                                        */
/* ------------------------------------------------------------------ */

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SeekMailError(`请填写${label}。`, 'validation')
  }
  return value.trim()
}

function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new SeekMailError(`${label}格式不正确。`, 'validation')
  const result = value.trim()
  return result.length > 0 ? result : undefined
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SeekMailError(`${label}必须是 JSON 对象。`, 'validation')
  }
  return value as Record<string, unknown>
}

function mailboxAddress(value: unknown): string {
  const address = requiredText(value, '邮箱地址')
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
    throw new SeekMailError('邮箱地址格式不正确。', 'validation')
  }
  return address
}

function attachmentIndex(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SeekMailError('附件序号无效，请刷新后重试。', 'validation')
  }
  return value
}

export async function getMailbox(id: number): Promise<Mailbox> {
  const result = await request<Envelope<Mailbox>>(`/mailboxes/${positiveInt(id, '邮箱 ID ')}`)
  const mailbox = expectData(result, 'getMailbox')
  if (!mailbox || typeof mailbox !== 'object') throw new SeekMailError('接口返回结构异常（getMailbox），请稍后再试。', 'unknown')
  return mailbox
}

export async function checkMailboxAvailability(address: string): Promise<boolean> {
  const query = buildQuery({ address: mailboxAddress(address) })
  const result = await request<Envelope<{ available?: boolean }>>(`/mailboxes/check${query}`, 'POST')
  const data = expectData(result, 'checkMailboxAvailability')
  return Boolean(data && data.available)
}

export async function createMailbox(address: string): Promise<Mailbox> {
  const result = await request<Envelope<Mailbox>>('/mailboxes', 'POST', { address: mailboxAddress(address) })
  const mailbox = expectData(result, 'createMailbox', true)
  if (!mailbox || typeof mailbox !== 'object') throw new SeekMailError('接口返回结构异常（createMailbox），请稍后再试。', 'unknown')
  return mailbox
}

export async function requestMailboxRelease(id: number): Promise<{ releaseAfter?: string; mailbox?: MailboxReleaseHold }> {
  const result = await request<Envelope<{ releaseAfter?: string; mailbox?: MailboxReleaseHold }>>(
    `/mailboxes/${positiveInt(id, '邮箱 ID ')}`,
    'DELETE'
  )
  // 成功状态无响应体时同样不重试；随后由列表刷新核对保留期。
  if (result === undefined) return {}
  if (!result || typeof result !== 'object' || !('data' in result)) {
    throw new SeekMailError('接口返回结构异常（requestMailboxRelease），请先刷新保留期核对。', 'unknown')
  }
  return result.data || {}
}

export async function listMailboxReleaseHolds(): Promise<Envelope<MailboxReleaseHold[]>> {
  const result = await request<Envelope<MailboxReleaseHold[]>>('/mailbox-release-holds')
  return normalizeListResponse<MailboxReleaseHold>(result, 'listMailboxReleaseHolds')
}

export async function restoreMailboxRelease(id: number): Promise<void> {
  await request<unknown>(`/mailbox-release-holds/${positiveInt(id, '邮箱 ID ')}/restore`, 'POST')
}

export async function deleteMail(id: number): Promise<void> {
  await request<unknown>(`/mails/${mailId(id)}`, 'DELETE')
}

export async function moveMailToFolder(id: number, folderId: number | null): Promise<void> {
  if (folderId !== null) positiveInt(folderId, '文件夹 ID ')
  await request<unknown>(`/mails/${mailId(id)}/folder`, 'PUT', { folderId })
}

export async function addMailTag(id: number, tagId: number): Promise<void> {
  await request<unknown>(`/mails/${mailId(id)}/tags`, 'POST', { tagId: positiveInt(tagId, '标签 ID ') })
}

export async function removeMailTag(id: number, tagId: number): Promise<void> {
  await request<unknown>(`/mails/${mailId(id)}/tags/${positiveInt(tagId, '标签 ID ')}`, 'DELETE')
}

export const ATTACHMENT_MEMORY_LIMIT = 25 * 1024 * 1024

/** 仅独立上传，不把未知返回值误作可发送附件引用。 */
export async function uploadAttachment(bytes: Uint8Array | Data, filename: string, contentType = 'application/octet-stream'): Promise<void> {
  const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes instanceof Data ? bytes.size : -1
  if (size <= 0 || size > ATTACHMENT_MEMORY_LIMIT) {
    throw new SeekMailError('文件必须非空且不超过本客户端 25 MiB 单文件保护上限。', 'validation')
  }
  if (typeof filename !== 'string' || !filename.trim() || /["\\/\r\n\u0000-\u001f\u007f]/.test(filename)) {
    throw new SeekMailError('附件文件名无效。', 'validation')
  }
  if (typeof contentType !== 'string' || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)) {
    throw new SeekMailError('附件类型无效。', 'validation')
  }
  const form = new FormData()
  const data = bytes instanceof Data ? bytes : Data.fromUint8Array(bytes)
  if (!data || data.size !== size) throw new SeekMailError('文件数据无法安全读取。', 'validation')
  form.append('file', data, contentType, filename)
  await request<unknown>('/upload/attachment', 'POST', form)
}

export async function downloadAttachment(id: number, index: number, expectedSize?: number): Promise<Data> {
  const path=`/mails/${mailId(id)}/attachments/${attachmentIndex(index)}`
  if(expectedSize!==undefined){nonNegativeInt(expectedSize,'附件大小 ');if(expectedSize>ATTACHMENT_MEMORY_LIMIT)throw new SeekMailError('附件超过本客户端 25 MiB 单文件保护上限，请使用网站下载。','validation')}
  const credential=getKey(),scope=seekCacheScope(credential),token=cacheGeneration(scope),cacheId=`seek-attachment:${id}:${index}`
  if(credential){const stored=await cachedValue<{base64:string;size:number}>(scope,cacheId,'attachment');if(stored&&Number.isSafeInteger(stored.size)&&stored.size>=0&&stored.size<=8*1024*1024&&(expectedSize===undefined||expectedSize===stored.size)){const data=stored.size===0?Data.fromIntArray([]):Data.fromBase64String(stored.base64);if(data&&data.size===stored.size&&getKey()===credential&&token===cacheGeneration(scope))return data}}
  const data=await requestBinary(path,expectedSize)
  if(getKey()!==credential||token!==cacheGeneration(scope))throw new SeekMailError('账户或邮件状态已变化，附件结果已丢弃，请重新打开邮件。','auth')
  // Large exports keep the existing 25 MiB limit but do not duplicate huge blobs in cache memory.
  if(data.size<=8*1024*1024)await cacheValue(scope,cacheId,'attachment',{base64:data.toBase64String(),size:data.size},{},token)
  if(getKey()!==credential||token!==cacheGeneration(scope))throw new SeekMailError('账户或邮件状态已变化，附件结果已丢弃，请重新打开邮件。','auth')
  return data
}

export async function listFolders(): Promise<Folder[]> {
  const result = await request<Envelope<Folder[]>>('/folders')
  return normalizeListResponse<Folder>(result, 'listFolders').data
}

export interface FolderInput { name: string; color?: string; icon?: string }

export async function createFolder(input: FolderInput): Promise<Folder> {
  const payload: Record<string, unknown> = { name: requiredText(input?.name, '文件夹名称') }
  const color = optionalText(input?.color, '文件夹颜色')
  const icon = optionalText(input?.icon, '文件夹图标')
  if (color) payload.color = color
  if (icon) payload.icon = icon
  const result = await request<Envelope<Folder>>('/folders', 'POST', payload)
  return expectData(result, 'createFolder', true)
}

export async function updateFolder(id: number, input: Partial<FolderInput>): Promise<void> {
  const payload: Record<string, unknown> = {}
  if (input.name !== undefined) payload.name = requiredText(input.name, '文件夹名称')
  if (input.color !== undefined) payload.color = optionalText(input.color, '文件夹颜色') || ''
  if (input.icon !== undefined) payload.icon = optionalText(input.icon, '文件夹图标') || ''
  if (Object.keys(payload).length === 0) throw new SeekMailError('没有需要保存的文件夹修改。', 'validation')
  await request<unknown>(`/folders/${positiveInt(id, '文件夹 ID ')}`, 'PUT', payload)
}

export async function deleteFolder(id: number): Promise<void> {
  await request<unknown>(`/folders/${positiveInt(id, '文件夹 ID ')}`, 'DELETE')
}

export async function listTags(): Promise<Tag[]> {
  const result = await request<Envelope<Tag[]>>('/tags')
  return normalizeListResponse<Tag>(result, 'listTags').data
}

export interface TagInput { name: string; color?: string }

export async function createTag(input: TagInput): Promise<Tag> {
  const payload: Record<string, unknown> = { name: requiredText(input?.name, '标签名称') }
  const color = optionalText(input?.color, '标签颜色')
  if (color) payload.color = color
  const result = await request<Envelope<Tag>>('/tags', 'POST', payload)
  return expectData(result, 'createTag', true)
}

export async function updateTag(id: number, input: Partial<TagInput>): Promise<void> {
  const payload: Record<string, unknown> = {}
  if (input.name !== undefined) payload.name = requiredText(input.name, '标签名称')
  if (input.color !== undefined) payload.color = optionalText(input.color, '标签颜色') || ''
  if (Object.keys(payload).length === 0) throw new SeekMailError('没有需要保存的标签修改。', 'validation')
  await request<unknown>(`/tags/${positiveInt(id, '标签 ID ')}`, 'PUT', payload)
}

export async function deleteTag(id: number): Promise<void> {
  await request<unknown>(`/tags/${positiveInt(id, '标签 ID ')}`, 'DELETE')
}

export async function listContacts(query?: string): Promise<Contact[]> {
  const q = optionalText(query, '联系人搜索词')
  const result = await request<Envelope<Contact[]>>(`/contacts${buildQuery({ q, limit: 50 })}`)
  return normalizeListResponse<Contact>(result, 'listContacts').data
}

export interface ContactInput { email: string; name?: string }

export async function createContact(input: ContactInput): Promise<Contact> {
  const payload: Record<string, unknown> = { email: mailboxAddress(input?.email) }
  const name = optionalText(input?.name, '联系人姓名')
  if (name) payload.name = name
  const result = await request<Envelope<Contact>>('/contacts', 'POST', payload)
  return expectData(result, 'createContact', true)
}

export async function updateContact(id: number, input: Partial<ContactInput>): Promise<void> {
  const payload: Record<string, unknown> = {}
  if (input.email !== undefined) payload.email = mailboxAddress(input.email)
  if (input.name !== undefined) payload.name = optionalText(input.name, '联系人姓名') || ''
  if (Object.keys(payload).length === 0) throw new SeekMailError('没有需要保存的联系人修改。', 'validation')
  await request<unknown>(`/contacts/${positiveInt(id, '联系人 ID ')}`, 'PUT', payload)
}

export async function deleteContact(id: number): Promise<void> {
  await request<unknown>(`/contacts/${positiveInt(id, '联系人 ID ')}`, 'DELETE')
}

export interface FilterInput {
  name: string
  conditions: Record<string, unknown>
  actions: Record<string, unknown>
  priority?: number
  isActive?: boolean
}

export async function listFilters(): Promise<MailFilter[]> {
  const result = await request<Envelope<MailFilter[]>>('/filters')
  return normalizeListResponse<MailFilter>(result, 'listFilters').data
}

export async function createFilter(input: FilterInput): Promise<MailFilter> {
  const payload: Record<string, unknown> = {
    name: requiredText(input?.name, '规则名称'),
    conditions: objectValue(input?.conditions, '匹配条件'),
    actions: objectValue(input?.actions, '执行动作'),
  }
  if (input.priority !== undefined) {
    if (!Number.isSafeInteger(input.priority)) throw new SeekMailError('规则优先级无效。', 'validation')
    payload.priority = input.priority
  }
  if (input.isActive !== undefined) payload.isActive = Boolean(input.isActive)
  const result = await request<Envelope<MailFilter>>('/filters', 'POST', payload)
  return expectData(result, 'createFilter', true)
}

export async function updateFilter(id: number, input: Partial<FilterInput>): Promise<void> {
  const payload: Record<string, unknown> = {}
  if (input.name !== undefined) payload.name = requiredText(input.name, '规则名称')
  if (input.conditions !== undefined) payload.conditions = objectValue(input.conditions, '匹配条件')
  if (input.actions !== undefined) payload.actions = objectValue(input.actions, '执行动作')
  if (input.priority !== undefined) {
    if (!Number.isSafeInteger(input.priority)) throw new SeekMailError('规则优先级无效。', 'validation')
    payload.priority = input.priority
  }
  if (input.isActive !== undefined) payload.isActive = Boolean(input.isActive)
  if (Object.keys(payload).length === 0) throw new SeekMailError('没有需要保存的规则修改。', 'validation')
  await request<unknown>(`/filters/${positiveInt(id, '规则 ID ')}`, 'PUT', payload)
}

export async function deleteFilter(id: number): Promise<void> {
  await request<unknown>(`/filters/${positiveInt(id, '规则 ID ')}`, 'DELETE')
}

export interface SignatureInput {
  name: string
  contentText: string
  contentHtml?: string
  mailboxId?: number
  isDefault?: boolean
}

export async function listSignatures(): Promise<Signature[]> {
  const result = await request<Envelope<Signature[]>>('/signatures')
  return normalizeListResponse<Signature>(result, 'listSignatures').data
}

export async function createSignature(input: SignatureInput): Promise<Signature> {
  const payload: Record<string, unknown> = {
    name: requiredText(input?.name, '签名名称'),
    contentText: requiredText(input?.contentText, '签名文本'),
  }
  const contentHtml = optionalText(input?.contentHtml, '签名 HTML')
  if (contentHtml) payload.contentHtml = contentHtml
  if (input.mailboxId !== undefined) {
    payload.mailboxId = positiveInt(input.mailboxId, '邮箱 ID ')
  }
  if (input.isDefault !== undefined) payload.isDefault = Boolean(input.isDefault)
  const result = await request<Envelope<Signature>>('/signatures', 'POST', payload)
  return expectData(result, 'createSignature', true)
}

export async function updateSignature(id: number, input: Partial<SignatureInput>): Promise<void> {
  const payload: Record<string, unknown> = {}
  if (input.name !== undefined) payload.name = requiredText(input.name, '签名名称')
  if (input.contentText !== undefined) payload.contentText = requiredText(input.contentText, '签名文本')
  if (input.contentHtml !== undefined) payload.contentHtml = optionalText(input.contentHtml, '签名 HTML') || ''
  if (input.mailboxId !== undefined) payload.mailboxId = positiveInt(input.mailboxId, '邮箱 ID ')
  if (input.isDefault !== undefined) payload.isDefault = Boolean(input.isDefault)
  if (Object.keys(payload).length === 0) throw new SeekMailError('没有需要保存的签名修改。', 'validation')
  await request<unknown>(`/signatures/${positiveInt(id, '签名 ID ')}`, 'PUT', payload)
}

export async function deleteSignature(id: number): Promise<void> {
  await request<unknown>(`/signatures/${positiveInt(id, '签名 ID ')}`, 'DELETE')
}

export async function getStorageUsage(): Promise<StorageUsage> {
  const result = await request<Envelope<StorageUsage>>('/storage')
  return expectData(result, 'getStorageUsage')
}

export async function getQuotas(): Promise<Quota> {
  const result = await request<Envelope<Quota>>('/quotas')
  return expectData(result, 'getQuotas')
}