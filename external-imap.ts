import { connect } from 'node:tls'
import type { TLSSocket } from 'node:tls'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { ExternalAccount, ExternalAdapter, ExternalAttachment, ExternalFolder, ExternalMailError, ExternalMessage, ExternalSecret, EXTERNAL_BACKFILL_PAGE_SIZE, EXTERNAL_MAIL_LIMIT, EXTERNAL_PAGE_SIZE, ListExternalOptions, MailEndpoint, ProviderSession } from './external-types'
import { assemblePartialMessage, decodeHeaderWords, parseHeaderFields, parseImapBodyStructure, parseMimeMessage } from './external-mime'
import type { ImapBodyPart, ImapBodyStructure } from './external-mime'
import type { HeaderSyncOptions, HeaderSyncPage } from './external-types'
import { checkSyncCancelled, parseImapCheckpoint, parseImapCursor, isWindowCursor, ImapSyncCheckpoint, ImapWindowCursor } from './mail-sync-protocol'
import { validateDraft, validateEndpoint, validateAccount, validateDraft as validateSendDraft, opaqueId } from './external-validation'
import { MailTimeoutError } from './mail-network-retry'

const OP_TIMEOUT = 25_000
const IMAP_ABSOLUTE_TIMEOUT = 120_000
const MAX_PROTOCOL_LINE = 256 * 1024
const MAX_REPLY = EXTERNAL_MAIL_LIMIT + 1024 * 1024
// One idle TLS session per account. 90s sits inside the requested 60-120s window
// and is short enough that a phone-side socket is not held across long pauses.
const IMAP_SESSION_IDLE_MS = 90_000
const IMAP_NOOP_PROBE_AFTER_MS = 30_000
const IMAP_NOOP_TIMEOUT = 8_000
const IMAP_MAX_IDLE_SESSIONS = 4
const IMAP_FULL_RECONCILE_MS = 6 * 60 * 60 * 1000
const IMAP_CHECKPOINT_CLOCK_SKEW_MS = 5 * 60 * 1000
const MAX_PARTIAL_TEXT_BYTES = 2 * 1024 * 1024
// Bounded window/backfill contract. No cold path ever asks for a whole-mailbox
// UID list: EXAMINE reports EXISTS, then at most one bounded sequence window is
// fetched per call. These caps also keep a pathological server from turning a
// reconciliation into an unbounded reply or loop.
const IMAP_WINDOW_ANCHORS = 4
// Folder browsing/search must also bound each SEARCH reply. A sparse search may
// return an empty page with a continuation after scanning four 10k spans.
const IMAP_LIST_SEARCH_SPAN = 10000
const IMAP_LIST_SEARCH_BATCHES = 4
const IMAP_MAX_NEW_UIDS = 50000
// A SEARCH reply is a single protocol line (256 KiB). Bound the UID value span
// before issuing it; a sparse mailbox cannot turn the reply into an overlong line.
const IMAP_MAX_NEW_UID_SPAN = 10000
// Known-ID deletion checks use tiny UID FETCH batches, never a mailbox inventory.
const IMAP_KNOWN_UID_BATCH = 200
const IMAP_KNOWN_UID_MAX_BATCHES = 25
const IMAP_FLAG_BATCH = 50000
// Junk-code inspection is intentionally smaller than the reader fast path.
const IMAP_JUNK_TEXT_LIMIT = 128 * 1024
// RFC 2971 ID. Fixed, non-sensitive values only: never the address, device
// name, host, path, or any user data.
const IMAP_ID_ARGS = '("name" "Seek Mail" "version" "1.0.0" "vendor" "Seek Mail")'
let sessionIdleMs = IMAP_SESSION_IDLE_MS
type MailClock = { now(): number; setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>; clearTimeout(timer: ReturnType<typeof setTimeout>): void }
const realClock: MailClock = { now: () => Date.now(), setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) }
let tlsFactory: typeof connect = connect
let mailClock: MailClock = realClock
// Dependency injection is used only by the offline protocol regression suite.
export function __setImapTestHooks(hooks: { tlsConnect?: typeof connect; clock?: MailClock; sessionIdleMs?: number }): () => void {
  const previousFactory = tlsFactory; const previousClock = mailClock; const previousIdle = sessionIdleMs
  if (hooks.tlsConnect) tlsFactory = hooks.tlsConnect
  if (hooks.clock) mailClock = hooks.clock
  if (hooks.sessionIdleMs !== undefined) sessionIdleMs = Math.max(0, hooks.sessionIdleMs)
  // Close with the injected clock before restoring it, so virtual timers do not leak.
  return () => { closeImapSessions(); tlsFactory = previousFactory; mailClock = previousClock; sessionIdleMs = previousIdle }
}

// Only fixed categories leave this boundary. Never retain/display native error
// messages, hostnames, certificate subjects, addresses or protocol transcripts.
export function classifyMailConnectionError(error: unknown, writing = false, connected = false): ExternalMailError {
  if (error instanceof ExternalMailError) return error
  let code = ''
  try { if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') code = (error as { code: string }).code } catch {}
  if (code === 'ERR_PRO_REQUIRED') return new ExternalMailError('permission', '当前 Scripting 网络能力不可用（NET_ACCESS），请检查应用内访问权限。')
  if (['EACCES', 'EPERM', 'ERR_ACCESS_DENIED'].includes(code)) return new ExternalMailError('permission', '网络访问被系统或应用权限拒绝（NET_PERMISSION）。')
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return new ExternalMailError('network', '邮箱服务器域名解析失败（NET_DNS），请检查当前网络的 DNS。', false, !writing)
  if (['ERR_TLS_CERT_VERIFY_FAILED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(code)) return new ExternalMailError('network', '邮箱服务器证书未通过安全校验（TLS_CERT）；请检查设备时间与网络，不要关闭证书校验。')
  if (code === 'ERR_TLS_HANDSHAKE_TIMEOUT') return new MailTimeoutError('TLS_TIMEOUT', '邮箱安全握手超时（TLS_TIMEOUT），没有自动重试。')
  if (code === 'ETIMEDOUT') return new MailTimeoutError('NET_TIMEOUT', '邮箱服务器连接超时（NET_TIMEOUT），没有自动重试。', 1, !writing)
  if (code === 'ECONNREFUSED') return new ExternalMailError('network', '邮箱服务器端口拒绝连接（NET_REFUSED），请核对服务商与 TLS 端口。')
  if (['ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return new ExternalMailError('network', '当前网络无法到达邮箱服务器（NET_ROUTE），请检查网络连接。', false, !writing)
  if (['ECONNRESET', 'EPIPE', 'ERR_STREAM_DESTROYED'].includes(code)) return new ExternalMailError('network', '邮箱服务器连接被中断（NET_CLOSED），没有自动重试。', false, !writing)
  if (['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_UNSUPPORTED_PROTOCOL', 'ERR_TLS_PROTOCOL_VERSION_CONFLICT'].includes(code)) return new ExternalMailError('network', '邮箱安全协议协商失败（TLS_PROTOCOL），仅支持直接 TLS 连接。')
  return new ExternalMailError('network', writing ? '邮箱连接写入未完成（NET_WRITE），没有自动重试。' : connected ? '邮箱服务器连接被中断（NET_CLOSED），没有自动重试。' : '未能建立邮箱安全连接（NET_CONNECT），当前原因无法进一步分类。')
}
class BufferedTls {
  readonly socket: TLSSocket
  private chunks: Uint8Array[] = []
  private total = 0
  private waiter: (() => void) | null = null
  private ended = false
  private failure: ExternalMailError | null = null
  private secured = false
  /** True only while a write callback is outstanding; a socket reset during a
   *  write is never a safe transient read. */
  private writing = false
  private handshakeWaiter: (() => void) | null = null
  private operationDeadline: number | null = null
  private idleTimeout: number | null = null
  private lastDataAt: number
  private readonly clock: MailClock
  constructor(endpoint: MailEndpoint) {
    this.clock = mailClock
    this.lastDataAt = this.clock.now()
    const valid = validateEndpoint(endpoint)
    if (![465, 993].includes(valid.port)) throw new ExternalMailError('validation', 'QQ、Gmail 和 IMAP 邮箱仅支持当前预设的隐式 TLS 端口。')
    try { this.socket = tlsFactory({ host: valid.host, port: valid.port, servername: valid.host, minVersion: 'TLSv1.2' }) }
    catch (error) { throw classifyMailConnectionError(error) }
    this.socket.on('secureConnect', () => { this.secured = true; this.wake() })
    this.socket.on('data', (data: Uint8Array) => {
      const bytes = new Uint8Array(data)
      if (bytes.byteLength > 0) {
        const now = this.clock.now()
        // Reject data that arrives at/after an expired budget before allowing it
        // to refresh the idle clock; a late packet cannot revive the command.
        if (this.idleTimeout !== null && ((this.operationDeadline !== null && now >= this.operationDeadline) || now >= this.lastDataAt + this.idleTimeout)) {
          // The reader will reject with its existing timeout and adapter finally
          // will close. Do not turn a read timeout into write-style fail().
          this.wake(); return
        } else {
          this.lastDataAt = now
          this.chunks.push(bytes); this.total += bytes.byteLength
          if (this.total > MAX_REPLY) this.fail(new ExternalMailError('too-large', '邮箱服务响应超过安全上限。'))
        }
      }
      this.wake()
    })
    this.socket.on('end', () => { this.ended = true; this.wake() })
    this.socket.on('error', (error: unknown) => this.fail(classifyMailConnectionError(error, this.writing, this.secured)))
    this.socket.on('close', () => { this.ended = true; this.wake() })
    this.socket.setTimeout(OP_TIMEOUT, () => this.fail(new MailTimeoutError('NET_TIMEOUT', '邮箱服务器连接超时（NET_TIMEOUT），没有自动重试。')))
  }
  async ready(): Promise<void> {
    // Permanent constructor listeners record early events. Unlike once(error),
    // this leaves no stale handshake listener after success, and close/end
    // before secureConnect fail promptly rather than waiting out the timer.
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (error?: ExternalMailError) => {
        if (settled) return
        settled = true
        if (timer !== null) this.clock.clearTimeout(timer)
        if (this.handshakeWaiter === check) this.handshakeWaiter = null
        error ? reject(error) : resolve()
      }
      const check = () => {
        if (this.failure) { finish(this.failure); return }
        if (this.ended || this.socket.destroyed) { finish(new ExternalMailError('network', '邮箱在安全握手完成前关闭连接（TLS_CLOSED），没有自动重试。', false, true)); return }
        if (this.secured) finish(this.socket.authorized === true ? undefined : new ExternalMailError('network', '邮箱服务器证书未通过安全校验（TLS_CERT）；未发送登录凭据。'))
      }
      timer = this.clock.setTimeout(() => this.fail(new MailTimeoutError('TLS_TIMEOUT', '邮箱安全握手超时（TLS_TIMEOUT），没有自动重试。')), OP_TIMEOUT)
      this.handshakeWaiter = check
      check()
    })
  }
  private wake() { this.handshakeWaiter?.(); const fn = this.waiter; this.waiter = null; fn?.() }
  private fail(error: ExternalMailError) { if (!this.failure) this.failure = error; this.close() }
  now() { return this.clock.now() }
  usable() { return !this.failure && !this.ended && !this.socket.destroyed }
  /** The constructor arms a 25s native inactivity timeout. A pooled socket is
   *  deliberately idle for up to 90s, so that timer is disabled while parked and
   *  re-armed before the next command. */
  setNativeTimeout(ms: number) { try { this.socket.setTimeout(ms) } catch {} }
  /** A pooled socket may have been idle for minutes; a new command's idle
   *  budget starts now, not at the last byte received before parking. */
  beginOperation() { this.lastDataAt = this.clock.now() }
  setDeadline(deadline: number | null) { this.operationDeadline = deadline }
  setIdleTimeout(timeout: number | null) { this.idleTimeout = timeout }
  private readTimeout() {
    // A progressing command that already spent its 120s absolute budget must
    // not start over and download the same large MIME up to three times.
    const mayRetry = this.operationDeadline === null || this.clock.now() < this.operationDeadline
    return new MailTimeoutError('READ_TIMEOUT', '邮箱服务器操作超时，请稍后重试。', 1, mayRetry)
  }
  private checkReadBudget(deadline: number) {
    // Only IMAP opts into progress-based reads. Leave SMTP's existing handling
    // of buffered final replies, including a following EOF, unchanged.
    if (this.idleTimeout === null) return
    const now = this.clock.now()
    if (now >= deadline || now >= this.lastDataAt + this.idleTimeout) throw this.readTimeout()
  }
  private async ensure(length: number, deadline = this.operationDeadline ?? this.clock.now() + OP_TIMEOUT): Promise<void> {
    if (length > MAX_REPLY) throw new ExternalMailError('too-large', '邮件服务响应超过安全上限。')
    this.checkReadBudget(deadline)
    while (this.total < length) {
      if (this.failure instanceof ExternalMailError) throw this.failure
      if (this.failure) throw new ExternalMailError('network', '邮箱服务器连接中断，请稍后重试。')
      if (this.ended) throw new ExternalMailError('network', '邮箱服务器已关闭连接。', false, this.idleTimeout !== null && !this.writing)
      const now = this.clock.now()
      const absoluteRemaining = deadline - now
      const idleRemaining = this.idleTimeout === null ? Number.POSITIVE_INFINITY : this.lastDataAt + this.idleTimeout - now
      const remaining = Math.min(absoluteRemaining, idleRemaining)
      if (remaining <= 0) throw this.readTimeout()
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>
        const wake = () => { this.clock.clearTimeout(timer); resolve() }
        timer = this.clock.setTimeout(() => { if (this.waiter === wake) this.waiter = null; reject(this.readTimeout()) }, remaining)
        this.waiter = wake
      })
    }
    this.checkReadBudget(deadline)
  }
  private consume(length: number): Uint8Array {
    const output = new Uint8Array(length); let offset = 0
    while (offset < length) {
      const first = this.chunks[0]
      if (!first) break
      const count = Math.min(length - offset, first.byteLength)
      output.set(first.subarray(0, count), offset); offset += count; this.total -= count
      if (count === first.byteLength) this.chunks.shift()
      else this.chunks[0] = first.subarray(count)
    }
    return output
  }
  async readLine(): Promise<Uint8Array> {
    const deadline = this.operationDeadline ?? this.clock.now() + OP_TIMEOUT
    while (true) {
      this.checkReadBudget(deadline)
      let size = 0
      for (const chunk of this.chunks) {
        for (let i = 0; i < chunk.byteLength; i++) {
          if (chunk[i] === 10) {
            if (size + i + 1 > MAX_PROTOCOL_LINE) throw new ExternalMailError('too-large', '邮箱服务器协议行超过安全上限。')
            this.checkReadBudget(deadline)
            return this.consume(size + i + 1)
          }
        }
        size += chunk.byteLength
        if (size > MAX_PROTOCOL_LINE) throw new ExternalMailError('too-large', '邮箱服务器协议行超过安全上限。')
      }
      await this.ensure(this.total + 1, deadline)
    }
  }
  async readExact(length: number): Promise<Uint8Array> { await this.ensure(length); return this.consume(length) }
  // write() 的 25s 定时器只计量「写回调未返回」，不覆盖读进度；
  // 与 ensure() 的读预算两者语义不同：读超时只抛错、由调用方 finally 关闭，
  // 写超时则直接 fail() 关闭连接。
  write(data: string | Uint8Array): Promise<void> {
    if (this.failure || this.ended || this.socket.destroyed) return Promise.reject(this.failure || new ExternalMailError('network', '邮箱连接已关闭（NET_CLOSED），未继续写入。'))
    this.writing = true
    return new Promise<void>((resolve, reject) => {
      const timer = this.clock.setTimeout(() => { this.writing = false; const error = new MailTimeoutError('WRITE_TIMEOUT', '邮箱服务器写入超时。'); this.fail(error); reject(error) }, OP_TIMEOUT)
      try { this.socket.write(typeof data === 'string' ? data : new Uint8Array(data), (error?: Error | null) => { this.writing = false; this.clock.clearTimeout(timer); if (error) { const failure = classifyMailConnectionError(error, true); this.fail(failure); reject(failure) } else resolve() }) }
      catch (error) { this.writing = false; this.clock.clearTimeout(timer); const failure = classifyMailConnectionError(error, true); this.fail(failure); reject(failure) }
    })
  }
  close() { this.ended = true; try { this.socket.destroy() } catch {}; this.wake() }
}
interface RecordPart { line: string; literal?: Uint8Array }
function text(bytes: Uint8Array): string { return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\r?\n$/, '') }
interface FetchRecord { uid: number; parts: RecordPart[]; text: string }
/** Split untagged FETCH responses into records and bind each to its own UID. */
function fetchRecords(parts: RecordPart[]): FetchRecord[] {
  const records: FetchRecord[] = []
  let current: RecordPart[] | null = null
  const flush = () => {
    if (!current || !current.length) return
    const text = current.map(part => part.line).join(' ')
    records.push({ uid: uidFromRecord(text), parts: current, text })
    current = null
  }
  for (const part of parts) {
    if (/^\* \d+ FETCH\b/i.test(part.line)) { flush(); current = [part]; continue }
    if (current) {
      if (/^S\d+\s/i.test(part.line)) { flush(); break }
      current.push(part)
    } else if (/^S\d+\s/i.test(part.line)) break
  }
  flush()
  return records
}
/** Extract one balanced parenthesized expression, honoring quoted strings. */
function balancedExpression(value: string, start: number): string | null {
  if (value[start] !== '(') return null
  let depth = 0; let quoted = false
  for (let index = start; index < value.length; index++) {
    const char = value[index]
    if (quoted) {
      if (char === '\\') index++
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '(') depth++
    else if (char === ')') { depth--; if (depth === 0) return value.slice(start, index + 1) }
  }
  return null
}
function safeProtocolFailure(error: unknown): never {
  if (error instanceof ExternalMailError) throw error
  throw new ExternalMailError('network', '邮箱服务器连接中断或协议响应超时，请稍后重试。')
}
function requireSecret(session: ProviderSession): string {
  const account = validateAccount(session.account)
  if (!session.secret.password || session.secret.password.length > 512 || /[\r\n\x00]/.test(session.secret.password)) throw new ExternalMailError('auth', '请重新输入邮箱授权码或应用专用密码。')
  return account.address
}
function q(value: string): string {
  if (/[\r\n\x00]/.test(value)) throw new ExternalMailError('validation', '协议参数中不能包含换行。')
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}
function folderRaw(id: string): string {
  const value = opaqueId(id)
  if (!value.startsWith('imap:')) throw new ExternalMailError('validation', '文件夹标识无效，请刷新目录。')
  try {
    const decoded = Buffer.from(value.slice(5), 'base64url').toString('utf8')
    if (!decoded || /[\r\n\x00]/.test(decoded)) throw new Error()
    return decoded
  } catch { throw new ExternalMailError('validation', '文件夹标识无效，请刷新目录。') }
}
function folderId(raw: string): string { return `imap:${Buffer.from(raw, 'utf8').toString('base64url')}` }
function modifiedUtf7Decode(raw: string): string {
  return raw.replace(/&([^-]*)-/g, (all, part: string) => {
    if (!part) return '&'
    try { const b64 = part.replace(/,/g, '/') + '='.repeat((4 - part.length % 4) % 4); const bytes = Buffer.from(b64, 'base64'); const pairs: number[] = []; for (let i = 0; i + 1 < bytes.length; i += 2) pairs.push(bytes[i] * 256 + bytes[i + 1]); return String.fromCharCode(...pairs) } catch { return '�' }
  })
}
function parseListName(part: RecordPart, includeNoselect = false): string | null {
  const match = /^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) ("(?:[^"\\]|\\.)*"|[^\s]+)$/i.exec(part.line)
  if (!match || (!includeNoselect && /\\(?:Noselect|NonExistent)\b/i.test(match[1]))) return null
  let value = match[2]
  if (/^\{\d+\+?\}$/.test(value)) {
    if (!part.literal) throw new ExternalMailError('protocol', '邮箱目录名称缺少原始数据。')
    value = Buffer.from(part.literal).toString('utf8')
  } else if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\([\\"])/g, '$1')
  if (!value || value.length > 4096 || /[\r\n\x00]/.test(value)) throw new ExternalMailError('protocol', '邮箱目录名称无效或过长。')
  // IDs retain the exact server name (normally modified UTF-7); decode once,
  // and only for the display name. EXAMINE/SELECT reuse the raw name unchanged.
  return value
}
// RFC 3501 7.1: the tagged LOGIN OK carries the authoritative post-auth
// capability set when it changed. Only that response code is trusted; the
// pre-auth CAPABILITY must never stand in for it (many servers advertise MOVE
// only after authentication). Absence means "ask", never "unchanged".
function capabilityFromOk(parts: RecordPart[], tag: string): Set<string> | null {
  const line = parts.map(part => part.line).find(value => value.toUpperCase().startsWith(tag + ' ')) || ''
  const match = new RegExp('^' + tag + ' OK\\s+\\[CAPABILITY\\s+([^\\]]*)\\]', 'i').exec(line)
  if (!match) return null
  const caps = new Set<string>()
  for (const value of match[1].split(/\s+/)) if (value) caps.add(value.toUpperCase())
  return caps.size ? caps : null
}
function uidValidity(parts: RecordPart[]): string {
  for (const item of parts) { const found = /\bUIDVALIDITY\s+(\d+)/i.exec(item.line); if (found) return found[1] }
  throw new ExternalMailError('protocol', '邮箱服务器缺少 UIDVALIDITY，已停止读取以防邮件串号。')
}
function capabilitySet(parts: RecordPart[]): Set<string> {
  const caps = new Set<string>()
  for (const part of parts) if (/^\* CAPABILITY\s/i.test(part.line)) for (const value of part.line.split(/\s+/).slice(2)) caps.add(value.toUpperCase())
  return caps
}
/** EXAMINE/SELECT must report EXISTS. A missing or malformed count is a strict
 *  protocol fault: do not guess, and do not fall back to a mailbox-wide search. */
function mailboxExists(parts: RecordPart[]): number {
  let found: number | null = null
  for (const part of parts) {
    const match = /^\*\s+(\d+)\s+EXISTS\b/i.exec(part.line)
    if (!match) continue
    const value = Number(match[1])
    if (!Number.isSafeInteger(value) || value < 0 || value > 4294967295) throw new ExternalMailError('protocol', '邮箱服务器返回的邮件数量无效，已停止同步。')
    found = value
  }
  if (found === null) throw new ExternalMailError('protocol', '邮箱服务器没有返回邮件数量（EXISTS），已停止同步以防漏读。')
  return found
}
/** NetEase requires RFC 2971 ID before LOGIN even when CAPABILITY omits it. */
function isNeteaseHost(host: string): boolean {
  const lower = host.toLowerCase()
  return ['163.com', '126.com', 'yeah.net', '188.com', 'netease.com'].some(suffix => lower === suffix || lower.endsWith('.' + suffix))
}
function parseKnownUid(id: string, validity: string): number | null {
  if (typeof id !== 'string' || !id.startsWith(validity + ':')) return null
  const uid = Number(id.slice(validity.length + 1))
  return Number.isSafeInteger(uid) && uid >= 1 && uid <= 4294967295 ? uid : null
}
function parseCursor(cursor?: string): { validity: string; uid: number } | null {
  if (!cursor) return null
  const match = /^(\d{1,20}):(\d{1,20})$/.exec(cursor)
  if (!match) throw new ExternalMailError('validation', '翻页标识无效，请重新加载邮件。')
  const uid = Number(match[2])
  if (!Number.isSafeInteger(uid) || uid < 1) throw new ExternalMailError('validation', '翻页标识无效，请重新加载邮件。')
  return { validity: match[1], uid }
}
interface ImapListCursor { v: 1; k: 'list'; s: string; validity: string; uid: number; anchors: number[] }
function parseListCursor(raw: string | undefined, scope: string): ImapListCursor | null {
  if (!raw) return null
  // Old folder pages used the message ID as a cursor. Retain it as a UID bound
  // and anchor, without turning it back into an unbounded UID SEARCH.
  if (!raw.startsWith('{')) {
    const legacy = parseCursor(raw)!
    if (!validUid(legacy.uid)) throw new ExternalMailError('validation', '翻页标识无效，请重新加载邮件。')
    return { v: 1, k: 'list', s: scope, ...legacy, anchors: [legacy.uid] }
  }
  try {
    if (raw.length > 4096) throw new Error()
    const p = JSON.parse(raw)
    if (p.v !== 1 || p.k !== 'list' || p.s !== scope || typeof p.validity !== 'string' || !/^[1-9]\d{0,19}$/.test(p.validity) || !validUid(p.uid)) throw new Error()
    if (!Array.isArray(p.anchors) || !p.anchors.length || p.anchors.length > IMAP_WINDOW_ANCHORS || p.anchors.some((uid: number, index: number) => !validUid(uid) || uid < p.uid || (index > 0 && uid <= p.anchors[index - 1]))) throw new Error()
    return { v: 1, k: 'list', s: scope, validity: p.validity, uid: p.uid, anchors: p.anchors }
  } catch { throw new ExternalMailError('validation', '翻页标识与当前文件夹或搜索不匹配，请重新加载邮件。') }
}
function makeMailId(validity: string, uid: number): string { return `${validity}:${uid}` }
function validUid(value: number): boolean { return Number.isSafeInteger(value) && value >= 1 && value <= 4294967295 }
/** Read UID only from unquoted FETCH tokens, never from a parameter value. */
function uidFromRecord(record: string): number {
  const unquoted = record.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  const uid = Number(/\bUID\s+(\d+)/i.exec(unquoted)?.[1] || 0)
  return validUid(uid) ? uid : 0
}
function parseId(value: string): { validity: string; uid: number } {
  const parsed = parseCursor(opaqueId(value)); if (!parsed) throw new ExternalMailError('validation', '邮件标识无效。'); return parsed
}
function parseFlags(line: string): { isRead: boolean; isFlagged: boolean } { const flags = /\bFLAGS\s*\(([^)]*)\)/i.exec(line)?.[1] || ''; return { isRead: /\\Seen/i.test(flags), isFlagged: /\\Flagged/i.test(flags) } }
function normalizeDate(value?: string): string | undefined { if (!value) return undefined; const date = new Date(value); return isNaN(date.getTime()) ? undefined : date.toISOString() }
function parseInternalDate(line: string): string | undefined { const match = /\bINTERNALDATE\s+"([^"]+)"/i.exec(line); return normalizeDate(match?.[1]) }
const decodeWord = decodeHeaderWords
// Checkpoint timing contract (adapter-owned, still opaque to the service):
//   { ..., at: <ms>, fullAt: <ms> }
// - `at` is when the snapshot was produced; `fullAt` is the last full UID scan.
// - A missing/invalid pair means an older checkpoint: run one full scan to migrate.
// - A full scan runs at most once per IMAP_FULL_RECONCILE_MS per folder; otherwise
//   the first page uses new-UID search + CHANGEDSINCE and never SEARCH ALL.
// - Continuation pages carry the pending UID list in the cursor and need no timing.
function readCheckpointTiming(raw: string | undefined): { at: number; fullAt: number } | null {
  if (!raw) return null
  let parsed: any
  try { parsed = JSON.parse(raw) } catch { return null }
  const at = parsed?.at; const fullAt = parsed?.fullAt
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(fullAt) || fullAt < 0 || fullAt > at + 60_000) return null
  // A future timestamp (clock skew or a forged cache) must not suppress reconciliation.
  if (at > mailClock.now() + IMAP_CHECKPOINT_CLOCK_SKEW_MS) return null
  return { at, fullAt }
}
function messageFromHeader(uid: number, validity: string, flags: { isRead: boolean; isFlagged: boolean }, date: string | undefined, raw: Uint8Array, folder: string): ExternalMessage {
  const h = parseHeaderFields(raw)
  const from = decodeWord(h.from || '')
  const angle = /<([^<>]+)>/.exec(from)
  const address = angle?.[1] || from.replace(/^"?|"?$/g, '').trim()
  const display = angle ? from.slice(0, from.indexOf('<')).replace(/["']/g, '').trim() : ''
  const subject = decodeWord(h.subject || '').slice(0, 2048)
  return { id: makeMailId(validity, uid), folderId: folder, fromAddress: address.slice(0, 320), fromName: display.slice(0, 256) || undefined, toAddress: decodeWord(h.to || '').slice(0, 2048), subject, receivedAt: normalizeDate(date) || normalizeDate(h.date), snippet: subject.slice(0, 300), isRead: flags.isRead, isFlagged: flags.isFlagged, hasAttachments: /\b(?:multipart\/mixed|name\s*=|filename\s*=)/i.test(h['content-type'] || '') || /\bfilename\s*=/.test(h['content-disposition'] || '') }
}
class ImapConnection {
  private transport: BufferedTls
  private sequence = 0
  private selectedValidity = ''
  private postAuthCaps: Set<string> | null = null
  private address = ''
  private password = ''
  private constructor(endpoint: MailEndpoint) { this.transport = new BufferedTls(endpoint) }
  static async open(endpoint: MailEndpoint, session: ProviderSession): Promise<ImapConnection> {
    const client = new ImapConnection(endpoint)
    try {
      client.address = requireSecret(session); client.password = session.secret.password!
      await client.transport.ready()
      const greeting = text(await client.transport.readLine())
      if (!/^\* OK\b/i.test(greeting)) throw new ExternalMailError('protocol', '邮箱服务器未接受 IMAP 连接。')
      const caps = await client.command('CAPABILITY')
      if (/\* BYE/i.test(caps.map(p => p.line).join('\n'))) throw new ExternalMailError('protocol', '邮箱服务器拒绝连接。')
      const preAuthCaps = capabilitySet(caps)
      const netease = isNeteaseHost(endpoint.host)
      // ID before LOGIN is what NetEase actually requires; the standard path
      // sends it when the server advertises RFC 2971 support. NO/BAD is ignored
      // inside sendId, while timeouts/closed sockets still abort the login.
      if (preAuthCaps.has('ID') || netease) await client.sendId()
      session.assertCurrent?.()
      const auth = await client.command('LOGIN', `${q(client.address)} ${q(client.password)}`)
      if (!auth.some(part => new RegExp(`^${client.lastTag()} OK\\b`, 'i').test(part.line))) throw new ExternalMailError('auth', '邮箱登录失败，请确认 IMAP 已开启并使用授权码或应用专用密码。')
      client.postAuthCaps = capabilityFromOk(auth, client.lastTag())
      client.password = ''
      // The post-auth capability set is authoritative when the tagged OK
      // carries it. Without one, the pre-auth advertisement is the only known
      // signal and is reused rather than forcing an extra CAPABILITY command.
      const idAfterLogin = client.postAuthCaps ? client.postAuthCaps.has('ID') : (preAuthCaps.has('ID') || netease)
      if (idAfterLogin) await client.sendId()
      return client
    } catch (e) { client.close(); throw classifyMailConnectionError(e) }
  }
  private currentTag = ''
  private lastTag() { return this.currentTag }
  /** RFC 2971 ID with fixed, non-sensitive fields. A tagged NO/BAD means the
   *  server ignores or does not implement ID and is safe to skip; a network or
   *  read timeout is a real failure and must not be swallowed. */
  private async sendId(): Promise<void> {
    // Only an explicit tagged NO/BAD is optional. A malformed tagged response,
    // network fault or timeout must abort the session instead of being hidden.
    await this.command('ID', IMAP_ID_ARGS, IMAP_ABSOLUTE_TIMEOUT, OP_TIMEOUT, true)
  }
  private async command(name: string, args = '', budget = IMAP_ABSOLUTE_TIMEOUT, idle = OP_TIMEOUT, ignoreReject = false, maxLiteralBytes = EXTERNAL_MAIL_LIMIT): Promise<RecordPart[]> {
    if (!/^[A-Z]+$/.test(name) || /[\r\n\x00]/.test(args) || args.length > 4096) throw new ExternalMailError('validation', 'IMAP 请求参数无效。')
    const tag = `S${String(++this.sequence).padStart(4, '0')}`; this.currentTag = tag
    // IMAP reads use both budgets: 25 seconds since the last non-empty data
    // event, and 120 seconds total for this command. Data progress refreshes
    // only the idle clock; SMTP continues to use its unchanged fixed 25s read.
    this.transport.beginOperation()
    this.transport.setDeadline(this.transport.now() + budget)
    this.transport.setIdleTimeout(idle)
    try {
    await this.transport.write(`${tag} ${name}${args ? ' ' + args : ''}\r\n`)
    const parts: RecordPart[] = []; let count = 0; let total = 0
    while (true) {
      const bytes = await this.transport.readLine(); total += bytes.byteLength
      const line = text(bytes); const literalMatch = /\{(\d+)(?:\+)?\}$/.exec(line)
      const part: RecordPart = { line }; parts.push(part)
      if (literalMatch) {
        const length = Number(literalMatch[1])
        if (!Number.isSafeInteger(length) || length < 0 || length > maxLiteralBytes || (count += length) > maxLiteralBytes) throw new ExternalMailError('too-large', maxLiteralBytes < EXTERNAL_MAIL_LIMIT ? '垃圾邮件巡检文本超过 128 KiB 的安全上限。' : '邮件原文超过 8 MiB 的安全上限。')
        // Read only after the known declared length passed the per-command cap;
        // a lying server cannot make us consume a larger literal.
        part.literal = await this.transport.readExact(length); total += length
      }
      if (total > MAX_REPLY) throw new ExternalMailError('too-large', '邮箱服务器响应超过安全上限。')
      if (line.toUpperCase().startsWith(tag + ' ')) {
        if (!new RegExp(`^${tag} OK\\b`, 'i').test(line)) {
          // NetEase reports "Unsafe Login" on LOGIN and sometimes on
          // EXAMINE/SELECT. It is an auth policy outcome, never a transport
          // retry, so classify every occurrence as auth.
          if (/unsafe\s+login|privacyrequired|安全登录|客户端识别/i.test(line)) throw new ExternalMailError('auth', '邮箱服务器要求先识别客户端（Unsafe Login）。请确认已在服务商开启 IMAP 并使用授权码；没有自动重试。')
          // Only a syntactically valid tagged NO/BAD may be ignored (ID).
          const taggedReject = new RegExp(`^${tag}\\s+(?:NO|BAD)\\b`, 'i').test(line)
          if (ignoreReject && taggedReject) return parts
          if (/\bNO\b/i.test(line)) {
            if (name === 'LOGIN') throw new ExternalMailError('auth', '邮箱登录未通过（IMAP_AUTH），请核对授权码或应用专用密码；没有自动重试。')
            throw new ExternalMailError('protocol', '邮箱服务器拒绝了请求。')
          }
          throw new ExternalMailError('protocol', '邮箱协议响应无效。')
        }
        return parts
      }
      if (/^\* NO\b/i.test(line) && /unsafe\s+login|privacyrequired|安全登录|客户端识别/i.test(line)) throw new ExternalMailError('auth', '邮箱服务器要求先识别客户端（Unsafe Login）。请确认已在服务商开启 IMAP 并使用授权码；没有自动重试。')
      if (/^\* BYE\b/i.test(line)) throw new ExternalMailError('network', '邮箱服务器已关闭连接。')
    }
    } catch (error) {
      // LOGIN may already have reached the server even when its reply times out.
      // Never replay authentication on an ambiguous result; retry only the
      // surrounding idempotent connection/read phases after a fresh command.
      if (name === 'LOGIN' && error instanceof MailTimeoutError && error.retryable) {
        throw new MailTimeoutError(error.reason, error.message, error.attempts, false)
      }
      throw error
    } finally { this.transport.setDeadline(null); this.transport.setIdleTimeout(null) }
  }
  usable() { return this.transport.usable() }
  setIdleMode(idle: boolean) { this.transport.setNativeTimeout(idle ? 0 : OP_TIMEOUT) }
  /** Cheap liveness check for a pooled session. NOOP is idempotent and is the
   *  only command allowed to run before deciding whether to reconnect. */
  async noop(): Promise<void> { await this.command('NOOP', '', IMAP_NOOP_TIMEOUT, IMAP_NOOP_TIMEOUT) }
  private async capabilities(): Promise<Set<string>> {
    if (this.postAuthCaps) return this.postAuthCaps
    const parts = await this.command('CAPABILITY')
    const caps = new Set<string>()
    for (const part of parts) if (/^\* CAPABILITY\s/i.test(part.line)) for (const value of part.line.split(/\s+/).slice(2)) caps.add(value.toUpperCase())
    return caps
  }
  async select(name: string, readonly = true): Promise<string> {
    // Folder IDs preserve the server's modified-UTF7 name; do not encode it twice.
    const parts = await this.command(readonly ? 'EXAMINE' : 'SELECT', q(name))
    this.selectedValidity = uidValidity(parts)
    return this.selectedValidity
  }
  async listFolders(): Promise<ExternalFolder[]> {
    const parts = await this.command('LIST', '"" "*"')
    const found = new Map<string, { name: string; junk: boolean; searchUse?: 'archive' | 'trash' | 'all'; selectable?: false }>()
    for (const part of parts) {
      const raw = parseListName(part, true); if (!raw) continue
      const attrs = /^\* LIST \(([^)]*)\)/i.exec(part.line)?.[1]?.split(/\s+/) || []
      const previous = found.get(raw)
      // Only an explicit RFC 6154 \Junk attribute becomes specialUse. A Trash
      // folder, guessed name, or \All folder is never treated as Junk.
      const junk = (previous?.junk ?? false) || attrs.some(value => value.toLowerCase() === '\\junk')
      // RFC 6154 roles are read-only hints. Contradictory roles on one folder
      // are not guessed; only a single explicit role is retained.
      const roles = [...new Set(attrs.map(value => value.toLowerCase()).filter(value => value === '\\archive' || value === '\\trash' || value === '\\all'))]
      const declaredRole = roles.length === 1 ? roles[0].slice(1) as 'archive' | 'trash' | 'all' : undefined
      if (roles.length > 1 || declaredRole && previous?.searchUse && declaredRole !== previous.searchUse) throw new ExternalMailError('protocol', '邮箱目录返回了冲突的特殊用途，无法安全选择文件夹。')
      const searchUse = declaredRole || previous?.searchUse
      const selectable = attrs.some(value => /^\\(?:Noselect|NonExistent)$/i.test(value)) || previous?.selectable === false ? false as const : undefined
      found.set(raw, { name: previous?.name ?? modifiedUtf7Decode(raw), junk, ...(searchUse ? { searchUse } : {}), ...(selectable === false ? { selectable } : {}) })
    }
    if (!found.has('INBOX')) found.set('INBOX', { name: 'INBOX', junk: false })
    // A partial directory must never masquerade as the whole mailbox. Keep a
    // bounded directory, but fail explicitly rather than silently dropping >200.
    if (found.size > 500) throw new ExternalMailError('too-large', '邮箱可访问目录超过 500 个，本次未能完整列出，已停止目录搜索；请使用官方客户端核对未覆盖位置。')
    return [...found].map(([raw, item]) => ({ id: folderId(raw), name: item.name, ...(item.junk ? { specialUse: 'junk' as const } : {}), ...(item.searchUse ? { searchUse: item.searchUse } : {}), ...(item.selectable === false ? { selectable: false } : {}) })).sort((a, b) => a.name.toLowerCase() === 'inbox' ? -1 : b.name.toLowerCase() === 'inbox' ? 1 : a.name.localeCompare(b.name))
  }
  async search(folder: string, query: string | undefined, cursor: string | undefined, identity: string): Promise<{ ids: number[]; validity: string; nextCursor?: string }> {
    const term = query?.trim().slice(0, 200) || ''
    // Bind new cursors to the effective folder/query, without retaining the query.
    const scope = createHash('sha256').update(JSON.stringify([identity, folder, term])).digest('hex')
    const parsed = parseListCursor(cursor, scope)
    const { validity, exists } = await this.examine(folder, false)
    if (parsed && parsed.validity !== validity) throw new ExternalMailError('protocol', '邮箱文件夹已重建，邮件列表已变化；请刷新后重新加载。')
    const beforeUid = parsed?.uid ?? 4294967296
    if (!exists || beforeUid <= 1) return { ids: [], validity }
    const limit = cursor ? EXTERNAL_BACKFILL_PAGE_SIZE : EXTERNAL_PAGE_SIZE
    // Sequence offsets are not persistent identities. Re-anchor on a previously
    // scanned UID; if every anchor vanished, restart at the newest bounded span
    // with the old UID ceiling, permitting overlap but never skipping history.
    const anchored = parsed ? await this.anchorSequence(parsed.anchors) : null
    let hi = anchored === null ? exists : Math.min(exists, anchored - 1)
    const span = term ? IMAP_LIST_SEARCH_SPAN : limit
    const maxBatches = term ? IMAP_LIST_SEARCH_BATCHES : 1
    const criteria = term ? ` OR FROM ${q(term)} OR SUBJECT ${q(term)} BODY ${q(term)}` : ''
    const searchSpan = async (lo: number, end: number, filter: string): Promise<number[]> => {
      const bound = beforeUid <= 4294967295 ? ` UID 1:${beforeUid - 1}` : ''
      const ids = await this.searchIdList(`CHARSET UTF-8 ${lo}:${end}${bound}${filter}`, () => {})
      if (ids.length > end - lo + 1) throw new ExternalMailError('protocol', '邮箱服务器返回了超出列表窗口的 UID 清单。')
      return ids.filter(uid => uid < beforeUid).sort((a, b) => b - a)
    }
    const next = (uids: number[], ceiling = beforeUid): string => {
      const anchors = [...new Set(uids)].sort((a, b) => a - b).slice(0, IMAP_WINDOW_ANCHORS)
      if (!anchors.length) throw new ExternalMailError('protocol', '邮箱列表在读取期间已变化，请刷新后重试。')
      return JSON.stringify({ v: 1, k: 'list', s: scope, validity, uid: Math.min(ceiling, anchors[0]), anchors } satisfies ImapListCursor)
    }
    const found = new Set<number>()
    for (let batch = 0; hi >= 1 && batch < maxBatches; batch++) {
      const lo = Math.max(1, hi - span + 1)
      for (const uid of await searchSpan(lo, hi, criteria)) found.add(uid)
      const ids = [...found].sort((a, b) => b - a).slice(0, limit)
      if (ids.length === limit) {
        // A filtered span may contain more than one page. Anchor on the last
        // emitted match, not the span's bottom, so remaining matches survive.
        return { ids, validity, ...(term || lo > 1 ? { nextCursor: next(ids) } : {}) }
      }
      if (lo === 1) return { ids, validity }
      if (batch + 1 === maxBatches) {
        // No/too few matches is not end-of-mailbox. Probe a tiny unfiltered
        // boundary so the next page advances even through sparse searches.
        // Do not apply the old UID ceiling to this probe: after anchor loss its
        // newest spans may contain only already-delivered UIDs.
        const boundary = await this.searchIdList(`CHARSET UTF-8 ${lo}:${Math.min(hi, lo + IMAP_WINDOW_ANCHORS - 1)}`, () => {})
        if (boundary.length > IMAP_WINDOW_ANCHORS) throw new ExternalMailError('protocol', '邮箱服务器返回了超出列表窗口的 UID 清单。')
        return { ids, validity, nextCursor: next(boundary, ids.length ? Math.min(beforeUid, ids[ids.length - 1]) : beforeUid) }
      }
      hi = lo - 1
    }
    return { ids: [...found].sort((a, b) => b - a), validity }
  }
  async fetchHeaders(folderIdValue: string, ids: number[], validity: string, alreadySelected = false): Promise<ExternalMessage[]> {
    if (!ids.length) return []
    const rawFolder = folderRaw(folderIdValue); const current = alreadySelected ? this.selectedValidity : await this.select(rawFolder, true)
    if (current !== validity) throw new ExternalMailError('protocol', '邮箱文件夹已重建，邮件列表已变化；请刷新。')
    const parts = await this.command('UID', `FETCH ${ids.join(',')} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)])`)
    const messages: ExternalMessage[] = []; const seen = new Set<number>()
    for (const record of fetchRecords(parts)) {
      const headers = record.parts.filter(part => part.literal && /\bBODY\[HEADER\.FIELDS\b/i.test(part.line))
      // A reused selected session can receive unsolicited FLAGS-only FETCHes.
      // They are not a header result and must never fabricate an empty mail row.
      if (!headers.length) continue
      if (!validUid(record.uid) || headers.length !== 1 || seen.has(record.uid)) throw new ExternalMailError('protocol', '邮箱服务器返回的邮件头无法与唯一 UID 核对，已停止显示。')
      if (!ids.includes(record.uid)) continue
      seen.add(record.uid)
      messages.push(messageFromHeader(record.uid, validity, parseFlags(record.text), parseInternalDate(record.text), headers[0].literal!, folderIdValue))
    }
    return messages.sort((a, b) => parseId(b.id).uid - parseId(a.id).uid)
  }
  /** EXAMINE that also requires the mailbox count for bounded sync/list reads. */
  private async examine(name: string, condstore: boolean): Promise<{ validity: string; exists: number; modseq?: string }> {
    const parts = await this.command('EXAMINE', `${q(name)}${condstore ? ' (CONDSTORE)' : ''}`)
    const validity = uidValidity(parts)
    const exists = mailboxExists(parts)
    this.selectedValidity = validity
    const modseq = condstore ? /\[HIGHESTMODSEQ\s+([1-9]\d*)\]/i.exec(parts.map(p => p.line).join(' '))?.[1] : undefined
    return { validity, exists, ...(modseq ? { modseq } : {}) }
  }
  private checkpointJson(folder: string, validity: string, high: number, modseq: string | undefined, at: number, fullAt: number): string {
    return JSON.stringify({ v: 1, f: folder, validity, high, ...(modseq ? { modseq } : {}), at, fullAt })
  }
  private snapshotCursor(folder: string, validity: string, high: number, modseq: string | undefined, now: number, nextSequence: number, beforeUid: number, anchorUids: number[], total: number): string {
    return JSON.stringify({ v: 1, f: folder, validity, high, ...(modseq ? { modseq } : {}), at: now, fullAt: now, nextSequence, beforeUid, anchorUids, total })
  }
  /** UID SEARCH without the old >50k hard failure. Callers decide whether the
   *  result is small enough to queue; a huge mailbox falls back to windows. */
  private async searchIdList(criteria: string, check: () => void): Promise<number[]> {
    check()
    const parts = await this.command('UID', `SEARCH ${criteria}`)
    check()
    const lines = parts.filter(p => /^\* SEARCH(?:\s|$)/i.test(p.line))
    if (lines.length !== 1) throw new ExternalMailError('protocol', '服务器未返回可核对的 UID 清单。')
    const ids = lines[0].line.replace(/^\* SEARCH\s*/i, '').split(/\s+/).filter(Boolean).map(Number)
    if (ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 4294967295) || new Set(ids).size !== ids.length) throw new ExternalMailError('protocol', '服务器返回的 UID 清单无效，已停止同步。')
    return ids
  }
  /** Only changed messages are returned, but a pathological server could still
   *  answer "everything changed". Batch by SEQUENCE span so no single reply can
   *  exceed the transport budget. UID spans are wrong here: sparse UIDs far
   *  above EXISTS would silently skip their flag changes forever. */
  private async fetchChangedUids(since: string, exists: number, check: () => void): Promise<number[]> {
    const changed = new Set<number>()
    // Scan from the end downward. An EXPUNGE shifts only later sequence
    // numbers down, so already-scanned higher batches may repeat but a lower
    // batch can never be skipped. Ascending batches could skip after a shift.
    for (let end = exists; end >= 1; end -= IMAP_FLAG_BATCH) {
      check()
      const start = Math.max(1, end - IMAP_FLAG_BATCH + 1)
      const parts = await this.command('FETCH', `${start}:${end} (UID FLAGS) (CHANGEDSINCE ${since})`)
      check()
      for (const part of parts) {
        if (!/^\*\s+\d+\s+FETCH\b/i.test(part.line)) continue
        const uid = Number(/\bUID\s+(\d+)/i.exec(part.line.replace(/"(?:[^"\\]|\\.)*"/g, '""'))?.[1] || 0)
        if (validUid(uid)) changed.add(uid)
      }
    }
    return [...changed]
  }
  /** Highest UID in the mailbox. `UID FETCH *` is one tiny record; the sequence
   *  fallback covers servers that mishandle the special value. */
  private async maxUid(exists: number, check: () => void): Promise<number | null> {
    if (exists <= 0) return 0
    check()
    const parts = await this.command('UID', 'FETCH * (UID)')
    check()
    let max = 0
    for (const record of fetchRecords(parts)) if (validUid(record.uid) && record.uid > max) max = record.uid
    if (max > 0) return max
    check()
    const fallback = await this.command('FETCH', `${exists} (UID)`)
    check()
    for (const record of fetchRecords(fallback)) if (validUid(record.uid) && record.uid > max) max = record.uid
    return max > 0 ? max : null
  }
  /** New UIDs are discovered only inside a bounded UID value span. Anything
   *  larger falls back to the sequence window before a SEARCH line can exceed
   *  MAX_PROTOCOL_LINE. No unbounded `UID x:*` search is ever sent. */
  private async probeNewUids(high: number, exists: number, check: () => void): Promise<{ kind: 'none' } | { kind: 'list'; ids: number[] } | { kind: 'window' }> {
    if (exists <= 0) return { kind: 'none' }
    const max = await this.maxUid(exists, check)
    if (max === null) return { kind: 'window' }
    if (max <= high) return { kind: 'none' }
    if (max - high > IMAP_MAX_NEW_UID_SPAN) return { kind: 'window' }
    const searched = await this.searchIdList(`UID ${high + 1}:${max}`, check)
    const ids = searched.filter(uid => uid > high && uid <= max)
    if (ids.length > IMAP_MAX_NEW_UIDS) return { kind: 'window' }
    return { kind: 'list', ids }
  }
  /** Deletion detection only, and only for IDs the caller explicitly supplied.
   *  A small UID FETCH batch proves existence per UID; unchecked IDs are never
   *  reported. This never walks the mailbox or asks for SEARCH ALL. */
  private async missingKnownUids(knownIds: string[], validity: string, check: () => void): Promise<string[]> {
    const byUid = new Map<number, string>()
    for (const id of knownIds) {
      const uid = parseKnownUid(id, validity)
      if (uid !== null && !byUid.has(uid)) byUid.set(uid, id)
    }
    // Newest first: if the batch cap is reached, recent deletions are checked.
    const items = [...byUid.entries()].sort((a, b) => b[0] - a[0])
    const missing: string[] = []
    let batches = 0
    for (let start = 0; start < items.length; start += IMAP_KNOWN_UID_BATCH) {
      if (batches++ >= IMAP_KNOWN_UID_MAX_BATCHES) break
      check()
      const batch = items.slice(start, start + IMAP_KNOWN_UID_BATCH)
      const parts = await this.command('UID', `FETCH ${batch.map(item => item[0]).join(',')} (UID)`)
      check()
      const present = new Set<number>()
      for (const record of fetchRecords(parts)) if (validUid(record.uid)) present.add(record.uid)
      for (const item of batch) if (!present.has(item[0])) missing.push(item[1])
    }
    return missing
  }
  /** Fetch one bounded sequence window. Every header is bound to the UID that
   *  the server reported in the same record; records already covered by the
   *  snapshot boundary are dropped as EXPUNGE-induced duplicates. */
  private async fetchHeadersSequenced(folderIdValue: string, lo: number, hi: number, validity: string, beforeUid: number, alreadySelected = false): Promise<{ items: ExternalMessage[]; minSequence: number | null }> {
    if (lo > hi) return { items: [], minSequence: null }
    const rawFolder = folderRaw(folderIdValue)
    const current = alreadySelected ? this.selectedValidity : await this.select(rawFolder, true)
    if (current !== validity) throw new ExternalMailError('protocol', '邮箱文件夹已重建，邮件列表已变化；请刷新。')
    const parts = await this.command('FETCH', `${lo}:${hi} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)])`)
    const messages: ExternalMessage[] = []
    const seen = new Set<number>()
    let minSequence: number | null = null
    for (const record of fetchRecords(parts)) {
      const headers = record.parts.filter(part => part.literal && /\bBODY\[HEADER\.FIELDS\b/i.test(part.line))
      if (!headers.length) continue
      if (!validUid(record.uid) || headers.length !== 1 || seen.has(record.uid)) throw new ExternalMailError('protocol', '邮箱服务器返回的邮件头无法与唯一 UID 核对，已停止显示。')
      const sequence = Number(/^\*\s+(\d+)\s+FETCH\b/i.exec(record.parts[0]?.line || '')?.[1] || 0)
      if (!Number.isSafeInteger(sequence) || sequence < lo || sequence > hi) throw new ExternalMailError('protocol', '邮箱服务器返回了窗口外的邮件序号，已停止同步。')
      minSequence = minSequence === null ? sequence : Math.min(minSequence, sequence)
      seen.add(record.uid)
      if (record.uid >= beforeUid) continue
      messages.push(messageFromHeader(record.uid, validity, parseFlags(record.text), parseInternalDate(record.text), headers[0].literal!, folderIdValue))
    }
    return { items: messages.sort((a, b) => parseId(b.id).uid - parseId(a.id).uid), minSequence }
  }
  /** Current sequence of the oldest surviving delivered UID. This is the only
   *  stable anchor: sequence numbers below it are exactly the unsent history. */
  private async anchorSequence(anchorUids: number[]): Promise<number | null> {
    if (!anchorUids.length) return null
    const parts = await this.command('UID', `FETCH ${anchorUids.join(',')} (UID)`)
    let best: number | null = null
    for (const record of fetchRecords(parts)) {
      if (!anchorUids.includes(record.uid)) continue
      const sequence = Number(/^\*\s+(\d+)\s+FETCH\b/i.exec(record.parts[0]?.line || '')?.[1] || 0)
      if (Number.isSafeInteger(sequence) && sequence > 0 && (best === null || sequence < best)) best = sequence
    }
    return best
  }
  private nextAnchors(items: ExternalMessage[], previous: number[]): number[] {
    const uids = items.map(item => parseId(item.id).uid).sort((a, b) => a - b).slice(0, IMAP_WINDOW_ANCHORS)
    return uids.length ? uids : previous
  }
  async syncHeaders(options: HeaderSyncOptions): Promise<HeaderSyncPage> {
    const folder = folderRaw(options.folderId)
    const check = () => checkSyncCancelled(options.isCancelled)
    check()
    const caps = await this.capabilities(); check()
    const condstore = caps.has('CONDSTORE')
    const selection = await this.examine(folder, condstore); check()
    const validity = selection.validity
    const exists = selection.exists
    const modseq = selection.modseq
    const previous = parseImapCheckpoint(options.checkpoint, options.folderId)
    const timing = readCheckpointTiming(options.checkpoint)
    // A monotonic MODSEQ is the only trustworthy replacement for a full flag
    // inventory. Without it, the bounded header window is the safe path.
    const trustModseq = !!previous && previous.validity === validity && !!previous.modseq && !!modseq && BigInt(modseq) >= BigInt(previous.modseq)
    const continuation = options.cursor ? parseImapCursor(options.cursor, options.folderId) : undefined
    const reset = (!!previous && previous.validity !== validity) || (!!continuation && continuation.validity !== validity)
    const now = mailClock.now()
    if (continuation && !reset) {
      if (isWindowCursor(continuation)) return this.continueWindow(options, continuation, validity, exists, check)
      // Legacy cursors still carry an explicit pending list. They are already
      // bounded by the previous page size and need no inventory or search.
      const ids = continuation.pending.slice(0, EXTERNAL_BACKFILL_PAGE_SIZE)
      const items = await this.fetchHeaders(options.folderId, ids, validity, true); check()
      if (items.some(item => !ids.includes(parseId(item.id).uid))) throw new ExternalMailError('protocol', '服务器返回了批次外邮件，已停止同步。')
      const pending = continuation.pending.slice(ids.length)
      let high = continuation.high
      for (const item of items) { const uid = parseId(item.id).uid; if (uid > high) high = uid }
      const cursorTiming = readCheckpointTiming(options.cursor)
      const fullAt = cursorTiming?.fullAt ?? 0
      return {
        items, removedIds: [], reset: false,
        nextCursor: pending.length ? JSON.stringify({ v: 1, f: options.folderId, validity, high, ...(modseq ? { modseq } : {}), at: now, fullAt, pending }) : undefined,
        checkpoint: pending.length ? undefined : this.checkpointJson(options.folderId, validity, high, modseq, now, fullAt),
      }
    }
    const due = !timing || now - timing.fullAt >= IMAP_FULL_RECONCILE_MS
    const delta = trustModseq && !!previous && !reset && previous.validity === validity && previous.high > 0 && previous.high < 4294967295
    if (delta) {
      const base = previous!
      const probe = await this.probeNewUids(base.high, exists, check)
      if (probe.kind === 'window') {
        // A burst larger than the bounded UID span is handled by the window
        // pass; its checkpoint does not advance until every header was scanned.
        return this.startWindow(options, previous, validity, exists, modseq, reset, now, check)
      }
      const newIds = probe.kind === 'list' ? probe.ids : []
      let removedIds: string[] = []
      // A legacy checkpoint has no timing. Never build the local ID inventory
      // on that first page: run the trusted delta now, keep fullAt at 0 and let
      // the next periodic reconcile do the bounded known-ID checks.
      const reconcile = due && !!timing
      if (reconcile) {
        const knownIds = Array.isArray(options.knownIds) ? options.knownIds : (options.loadKnownIds ? await options.loadKnownIds() : [])
        check()
        if (knownIds.length) { removedIds = await this.missingKnownUids(knownIds, validity, check); check() }
      }
      // HIGHESTMODSEQ only moves when flags/metadata change. New UIDs are
      // already covered by the UID search, so skip CHANGEDSINCE when unchanged.
      const changed = base.modseq && modseq && base.modseq !== modseq ? await this.fetchChangedUids(base.modseq, exists, check) : []
      check()
      const newSet = new Set(newIds)
      const pending = [...newIds].sort((a, b) => b - a)
      for (const uid of [...changed].filter(uid => !newSet.has(uid)).sort((a, b) => b - a)) pending.push(uid)
      let high = base.high
      for (const uid of newIds) if (uid > high) high = uid
      // Changed UIDs are already known, but a server may report a newer UID.
      for (const uid of changed) if (uid > high) high = uid
      const fullAt = due ? (timing ? now : 0) : (timing ? timing.fullAt : 0)
      return this.finishSnapshot(options, validity, pending, high, modseq, now, fullAt, removedIds, reset, check)
    }
    return this.startWindow(options, previous, validity, exists, modseq, reset, now, check)
  }
  /** First page of a bounded sequence-window snapshot. Used for cold starts,
   *  legacy checkpoints, untrusted MODSEQ, validity resets, and huge deltas. */
  private async startWindow(
    options: HeaderSyncOptions, previous: ImapSyncCheckpoint | undefined, validity: string, exists: number,
    modseq: string | undefined, reset: boolean, now: number, check: () => void,
  ): Promise<HeaderSyncPage> {
    const sameValidity = !!previous && !reset && previous.validity === validity
    let high = sameValidity ? previous!.high : 0
    // A first header page never waits for a mailbox inventory. Deletion
    // reconciliation is deferred to the trusted MODSEQ reconcile (or to an
    // explicit knownIds array, checked in tiny UID batches after this page).
    if (exists === 0) {
      const removedIds = !reset && Array.isArray(options.knownIds) ? options.knownIds.filter(id => parseKnownUid(id, validity) !== null) : []
      return { items: [], removedIds, reset, checkpoint: this.checkpointJson(options.folderId, validity, high, modseq, now, now) }
    }
    const lo = Math.max(1, exists - EXTERNAL_PAGE_SIZE + 1)
    const page = await this.fetchHeadersSequenced(options.folderId, lo, exists, validity, 4294967296, true); check()
    const items = page.items
    let removedIds: string[] = []
    if (!reset && Array.isArray(options.knownIds) && options.knownIds.length) {
      // Opt-in and after the header fetch: a known-ID check never delays the
      // newest page, never walks the mailbox, and never reports unchecked IDs.
      removedIds = await this.missingKnownUids(options.knownIds, validity, check); check()
    }
    for (const item of items) { const uid = parseId(item.id).uid; if (uid > high) high = uid }
    const nextSequence = page.minSequence !== null ? page.minSequence - 1 : lo - 1
    if (nextSequence < 1) {
      return { items, removedIds, reset, checkpoint: this.checkpointJson(options.folderId, validity, high, modseq, now, now) }
    }
    const beforeUid = items.length ? Math.min(...items.map(item => parseId(item.id).uid)) : 4294967296
    const anchors = items.length ? items.map(item => parseId(item.id).uid).sort((a, b) => a - b).slice(0, IMAP_WINDOW_ANCHORS) : []
    return {
      items, removedIds, reset,
      nextCursor: this.snapshotCursor(options.folderId, validity, high, modseq, now, nextSequence, beforeUid, anchors, exists),
      checkpoint: undefined,
    }
  }
  private async continueWindow(
    options: HeaderSyncOptions, cursor: ImapWindowCursor, validity: string, exists: number,
    check: () => void,
  ): Promise<HeaderSyncPage> {
    const now = mailClock.now()
    // Freeze the snapshot's start MODSEQ. A later EXAMINE may see a newer
    // HIGHESTMODSEQ, but advancing the checkpoint past flags that changed for
    // already-read pages would lose them forever.
    const snapshotModseq = cursor.modseq
    if (cursor.nextSequence < 1) {
      return { items: [], removedIds: [], reset: false, checkpoint: this.checkpointJson(options.folderId, validity, cursor.high, snapshotModseq, now, now) }
    }
    const anchored = await this.anchorSequence(cursor.anchorUids); check()
    if (anchored === null) {
      // Every delivered anchor was expunged. Instead of guessing a shifted
      // sequence offset, restart the bounded snapshot from the newest message.
      return this.restartWindow(options, cursor, validity, exists, check)
    }
    const hi = anchored - 1
    if (hi < 1) {
      return { items: [], removedIds: [], reset: false, checkpoint: this.checkpointJson(options.folderId, validity, cursor.high, snapshotModseq, now, now) }
    }
    const lo = Math.max(1, hi - EXTERNAL_BACKFILL_PAGE_SIZE + 1)
    const page = await this.fetchHeadersSequenced(options.folderId, lo, hi, validity, cursor.beforeUid, true); check()
    const items = page.items
    let high = cursor.high
    for (const item of items) { const uid = parseId(item.id).uid; if (uid > high) high = uid }
    const beforeUid = items.length ? Math.min(cursor.beforeUid, ...items.map(item => parseId(item.id).uid)) : cursor.beforeUid
    const anchors = this.nextAnchors(items, cursor.anchorUids)
    const nextSequence = page.minSequence !== null ? page.minSequence - 1 : lo - 1
    if (nextSequence < 1) {
      return { items, removedIds: [], reset: false, checkpoint: this.checkpointJson(options.folderId, validity, high, snapshotModseq, now, now) }
    }
    return {
      items, removedIds: [], reset: false,
      nextCursor: this.snapshotCursor(options.folderId, validity, high, snapshotModseq, now, nextSequence, beforeUid, anchors, cursor.total),
      checkpoint: undefined,
    }
  }
  private async restartWindow(
    options: HeaderSyncOptions, cursor: ImapWindowCursor, validity: string, exists: number,
    check: () => void,
  ): Promise<HeaderSyncPage> {
    const now = mailClock.now()
    if (exists === 0) {
      return { items: [], removedIds: [], reset: false, checkpoint: this.checkpointJson(options.folderId, validity, cursor.high, cursor.modseq, now, now) }
    }
    const lo = Math.max(1, exists - EXTERNAL_PAGE_SIZE + 1)
    const page = await this.fetchHeadersSequenced(options.folderId, lo, exists, validity, 4294967296, true); check()
    const items = page.items
    let high = cursor.high
    for (const item of items) { const uid = parseId(item.id).uid; if (uid > high) high = uid }
    const nextSequence = page.minSequence !== null ? page.minSequence - 1 : lo - 1
    if (nextSequence < 1) {
      return { items, removedIds: [], reset: false, checkpoint: this.checkpointJson(options.folderId, validity, high, cursor.modseq, now, now) }
    }
    const beforeUid = items.length ? Math.min(...items.map(item => parseId(item.id).uid)) : 4294967296
    const anchors = items.length ? items.map(item => parseId(item.id).uid).sort((a, b) => a - b).slice(0, IMAP_WINDOW_ANCHORS) : []
    return {
      items, removedIds: [], reset: false,
      nextCursor: this.snapshotCursor(options.folderId, validity, high, cursor.modseq, now, nextSequence, beforeUid, anchors, exists),
      checkpoint: undefined,
    }
  }
  private async finishSnapshot(
    options: HeaderSyncOptions, validity: string, pending: number[], high: number, modseq: string | undefined,
    at: number, fullAt: number, removedIds: string[], reset: boolean, check: () => void,
  ): Promise<HeaderSyncPage> {
    const ids = pending.slice(0, EXTERNAL_PAGE_SIZE)
    const items = await this.fetchHeaders(options.folderId, ids, validity, true); check()
    if (items.some(item => !ids.includes(parseId(item.id).uid))) throw new ExternalMailError('protocol', '服务器返回了批次外邮件，已停止同步。')
    const rest = pending.slice(ids.length)
    return {
      items, removedIds, reset,
      nextCursor: rest.length ? JSON.stringify({ v: 1, f: options.folderId, validity, high, ...(modseq ? { modseq } : {}), at, fullAt, pending: rest }) : undefined,
      checkpoint: rest.length ? undefined : this.checkpointJson(options.folderId, validity, high, modseq, at, fullAt),
    }
  }

  /** Fetch only BODYSTRUCTURE + small headers. Returns null when the server or
   *  structure cannot be used safely; the caller then uses the bounded full MIME. */
  private async fetchStructure(uid: number): Promise<{ structure: ImapBodyStructure; headers: Record<string, string>; record: string } | null> {
    const response = await this.command('UID', `FETCH ${uid} (UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)])`)
    const records = fetchRecords(response)
    if (records.length !== 1 || records[0].uid !== uid) return null
    const recordParts = records[0].parts
    const record = records[0].text
    const headerPart = recordParts.find(part => /\bBODY\[HEADER\.FIELDS\b/i.test(part.line) && part.literal)
    if (!headerPart?.literal || !headerPart.literal.byteLength) return null
    // A literal in the structure means BODYSTRUCTURE itself spans protocol
    // literals; strict reconstruction is not attempted here.
    if (recordParts.some(part => part !== headerPart && part.literal)) return null
    const marker = /\bBODYSTRUCTURE\s+/i.exec(record)
    if (!marker) return null
    const expression = balancedExpression(record, marker.index + marker[0].length)
    if (!expression) return null
    try {
      const structure = parseImapBodyStructure(expression)
      if (!structure.safe) return null
      return { structure, headers: parseHeaderFields(headerPart.literal), record }
    } catch { return null }
  }
  private async fetchBinarySizes(uid: number, parts: ImapBodyPart[]): Promise<Map<string, number> | null> {
    if (!parts.length) return new Map()
    const items = parts.map(part => `BINARY.SIZE[${part.section}]`).join(' ')
    try {
      const response = await this.command('UID', `FETCH ${uid} (${items})`)
      const records = fetchRecords(response)
      if (records.length !== 1 || records[0].uid !== uid) return null
      const body = records[0].text
      const sizes = new Map<string, number>()
      for (const match of body.matchAll(/BINARY\.SIZE\[([^\]]*)\]\s+(\d+)/gi)) {
        const size = Number(match[2])
        const section = match[1].trim()
        if (!Number.isSafeInteger(size) || size < 0 || size > 4294967295 || sizes.has(section)) return null
        sizes.set(section, size)
      }
      for (const part of parts) if (!sizes.has(part.section)) return null
      return sizes
    } catch (error) {
      if (error instanceof ExternalMailError && error.code === 'protocol') return null
      throw error
    }
  }
  /** Text-only body path. Attachment bytes are never requested here. Metadata is
   *  emitted only when BINARY.SIZE can prove exact decoded sizes. */
  private async tryPartialMessage(uid: number, folder: string, id: string): Promise<ExternalMessage | null> {
    try {
      const info = await this.fetchStructure(uid)
      if (!info) return null
      const structure = info.structure
      let attachments: ExternalAttachment[] | undefined
      const hasAttachments = structure.attachments.length > 0
      if (hasAttachments) {
        const caps = await this.capabilities()
        // Fastpath condition: exact decoded sizes are required because export
        // re-checks bytes against the cached size. BODYSTRUCTURE only exposes
        // transfer-encoded octets. Without BINARY.SIZE, use the bounded 8 MiB
        // full-MIME fallback so the attachment list and export stay functional.
        if (!caps.has('BINARY')) return null
        const sizes = await this.fetchBinarySizes(uid, structure.attachments)
        if (!sizes) return null
        // PostalMime may omit an empty MIME leaf. Preserve its canonical member
        // numbering rather than publishing a phantom zero-byte fastpath entry.
        if (structure.attachments.some(part => sizes.get(part.section) === 0)) return null
        attachments = structure.attachments.map((part, index) => ({
          id: String(index),
          filename: part.filename || 'attachment-' + String(index + 1),
          contentType: (part.type || 'application') + '/' + (part.subtype || 'octet-stream'),
          size: sizes.get(part.section) ?? 0,
          isInline: part.disposition === 'inline',
          contentId: part.contentId,
          related: part.related,
        }))
      }
      const textParts = structure.text
      const request = textParts.map(part => `BODY.PEEK[${part.section}]`).join(' ')
      const response = await this.command('UID', `FETCH ${uid} (${request})`)
      const records = fetchRecords(response)
      // Exactly one FETCH record, bound to the requested UID. A foreign or
      // repeated record can never donate bytes to this message. Duplicate
      // sections are rejected rather than last-write-wins.
      if (records.length !== 1 || records[0].uid !== uid) return null
      const literals = new Map<string, Uint8Array>()
      for (const part of records[0].parts) {
        if (!part.literal) continue
        const match = /\bBODY\[([^\]]*)\](\s+\{\d+\+?\})$/i.exec(part.line)
        const section = match?.[1]?.trim()
        if (section === undefined || !textParts.some(item => item.section === section) || literals.has(section)) return null
        literals.set(section, part.literal)
      }
      let total = 0
      for (const part of textParts) {
        const bytes = literals.get(part.section)
        // A size mismatch means the structure and payload disagree; never parse
        // a partial or re-encoded fragment as the whole body.
        if (!bytes || bytes.byteLength !== part.octets) return null
        total += bytes.byteLength
      }
      if (total > MAX_PARTIAL_TEXT_BYTES) return null
      return await assemblePartialMessage({
        id, folderId: folder, flags: parseFlags(info.record), headers: info.headers,
        internalDate: parseInternalDate(info.record),
        textParts: textParts.map(part => ({ part, bytes: literals.get(part.section)! })),
        attachments, hasAttachments,
      })
    } catch (error) {
      if (error instanceof ExternalMailError) {
        if (error.code === 'protocol' || error.code === 'validation') return null
        throw error
      }
      // Parser/decoder disagreement is a format fallback, not a connection fault.
      return null
    }
  }
  /** Junk-code inspection only: EXAMINE, BODYSTRUCTURE + headers, and at most
   *  128 KiB of encoded text. It never requests full MIME or attachment bytes
   *  and never falls back to getMessage(). Null means "skip this mail". */
  async getJunkMessage(folder: string, folderIdValue: string, id: string): Promise<ExternalMessage | null> {
    const wanted = parseId(id)
    const validity = await this.select(folder, true)
    if (wanted.validity !== validity) return null
    const info = await this.fetchStructure(wanted.uid)
    if (!info) return null
    const structure = info.structure
    // Any attachment/inline image would need bytes we intentionally never fetch.
    // The service is forbidden from falling back to the full reader for junk.
    if (structure.attachments.length > 0 || !structure.safe) return null
    const candidates = structure.text
      .filter(part => part.type.toLowerCase() === 'text' && (part.subtype.toLowerCase() === 'plain' || part.subtype.toLowerCase() === 'html'))
      .filter(part => part.disposition !== 'attachment' && !part.related && !part.contentId)
      .sort((a, b) => Number(a.subtype.toLowerCase() === 'plain' ? 0 : 1) - Number(b.subtype.toLowerCase() === 'plain' ? 0 : 1))
    // Budget from BODYSTRUCTURE octets before the FETCH. Prefer plain text;
    // a part that alone exceeds the budget is never requested.
    const selected: ImapBodyPart[] = []
    let budget = 0
    for (const part of candidates) {
      if (!Number.isSafeInteger(part.octets) || part.octets < 0 || part.octets > IMAP_JUNK_TEXT_LIMIT) continue
      if (budget + part.octets > IMAP_JUNK_TEXT_LIMIT) continue
      selected.push(part); budget += part.octets
    }
    if (!selected.length) return null
    const request = selected.map(part => `BODY.PEEK[${part.section}]`).join(' ')
    // The per-command literal cap rejects a lying server before any oversized
    // payload is consumed; let that error propagate so the session is evicted.
    const response = await this.command('UID', `FETCH ${wanted.uid} (${request})`, IMAP_ABSOLUTE_TIMEOUT, OP_TIMEOUT, false, IMAP_JUNK_TEXT_LIMIT)
    const records = fetchRecords(response)
    if (records.length !== 1 || records[0].uid !== wanted.uid) return null
    const literals = new Map<string, Uint8Array>()
    let received = 0
    for (const part of records[0].parts) {
      if (!part.literal) continue
      const match = /\bBODY\[([^\]]*)\]\s+\{\d+\+?\}$/i.exec(part.line)
      const section = match?.[1]?.trim()
      if (section === undefined || !selected.some(item => item.section === section) || literals.has(section)) return null
      received += part.literal.byteLength
      if (received > IMAP_JUNK_TEXT_LIMIT) return null
      literals.set(section, part.literal)
    }
    let total = 0
    for (const part of selected) {
      const bytes = literals.get(part.section)
      if (!bytes || bytes.byteLength !== part.octets) return null
      total += bytes.byteLength
    }
    if (total > IMAP_JUNK_TEXT_LIMIT) return null
    try {
      return await assemblePartialMessage({
        id, folderId: folderIdValue, flags: parseFlags(info.record), headers: info.headers,
        internalDate: parseInternalDate(info.record),
        textParts: selected.map(part => ({ part, bytes: literals.get(part.section)! })),
        attachments: undefined, hasAttachments: false,
      })
    } catch {
      // Parser/decoder disagreement after all literals were consumed is a
      // format skip; the connection is still in sync.
      return null
    }
  }
  async getMessage(folder: string, id: string, forceFull = false): Promise<ExternalMessage> {
    const wanted = parseId(id); const validity = await this.select(folder, true)
    if (wanted.validity !== validity) throw new ExternalMailError('protocol', '该邮件标识已过期，请刷新列表后重新打开。')
    // Explicit attachment export must see the complete MIME and its member
    // bytes; never serve a text-only fastpath body there.
    if (!forceFull) {
      const partial = await this.tryPartialMessage(wanted.uid, folderId(folder), id)
      if (partial) return partial
    }
    const parts = await this.command('UID', `FETCH ${wanted.uid} (UID FLAGS INTERNALDATE BODY.PEEK[])`)
    const recordParts: RecordPart[] = []
    let inFetch = false
    for (const part of parts) {
      if (/^\* \d+ FETCH\b/i.test(part.line)) { if (inFetch) break; inFetch = true }
      if (inFetch) recordParts.push(part)
      else if (/^S\d+\s/i.test(part.line)) break
    }
    const record = recordParts.map(part => part.line).join(' ')
    const uid = uidFromRecord(record)
    const literal = recordParts.find(part => part.literal)?.literal
    if (!recordParts.length || uid !== wanted.uid || !literal) throw new ExternalMailError('protocol', '邮件已不存在或内容超过可读取范围。')
    const parsed = await parseMimeMessage(literal, folderId(folder), id, parseFlags(record))
    parsed.receivedAt = parsed.receivedAt || parseInternalDate(record)
    return parsed
  }
  async changeFlags(folder: string, id: string, patch: { isRead?: boolean; isFlagged?: boolean }): Promise<void> {
    const wanted = parseId(id); const validity = await this.select(folder, false)
    if (wanted.validity !== validity) throw new ExternalMailError('protocol', '该邮件标识已过期，请刷新列表。')
    for (const [value, flag] of [[patch.isRead, '\\Seen'], [patch.isFlagged, '\\Flagged']] as Array<[boolean | undefined, string]>) {
      if (value === undefined) continue
      await this.command('UID', `STORE ${wanted.uid} ${value ? '+FLAGS.SILENT' : '-FLAGS.SILENT'} (${flag})`)
    }
  }
  async moveSpecial(folder: string, id: string, target: 'archive' | 'trash', beforeWrite?: () => void, gmail = false): Promise<void> {
    const wanted = parseId(id)
    // RFC 6851: require UID MOVE; do not synthesize COPY/STORE/EXPUNGE.
    const caps = await this.capabilities()
    if (!caps.has('MOVE')) throw new ExternalMailError('permission', '服务器不支持安全的 UID MOVE，未移动邮件，请使用官方客户端。')
    // RFC 6154: only trust explicit special-use attributes, never guessed names.
    const args = caps.has('SPECIAL-USE') ? '\"\" \"*\" RETURN (SPECIAL-USE)' : '\"\" \"*\"'
    const parts = await this.command('LIST', args)
    const flag = target === 'archive' ? '\\Archive' : '\\Trash'
    const candidates = new Set<string>()
    const gmailAll = new Set<string>()
    for (const part of parts) {
      const attrs = /^\* LIST \(([^)]*)\)/i.exec(part.line)?.[1]?.split(/\s+/) || []
      const raw = parseListName(part)
      if (!raw) continue
      if (attrs.some(value => value.toLowerCase() === flag.toLowerCase())) candidates.add(raw)
      // Gmail documents \\All as its All Mail special-use folder. Only this
      // provider + declared X-GM-EXT-1 may use it as an archive target.
      // https://developers.google.com/workspace/gmail/imap/imap-extensions
      if (gmail && caps.has('X-GM-EXT-1') && attrs.some(value => value.toLowerCase() === '\\all')) gmailAll.add(raw)
    }
    if (target === 'archive' && candidates.size === 0 && gmail && gmailAll.size === 1) candidates.add([...gmailAll][0])
    if (candidates.size !== 1) throw new ExternalMailError('permission', target === 'archive' ? '服务器未明确提供唯一归档文件夹，未移动邮件。请使用官方客户端，或在详情中标记已读。' : '服务器未明确提供唯一垃圾箱，未删除邮件。请使用官方客户端。')
    const destination = [...candidates][0]
    if (destination === folder) throw new ExternalMailError('validation', '邮件已经位于目标文件夹，未继续移动。')
    const validity = await this.select(folder, false)
    if (validity !== wanted.validity) throw new ExternalMailError('protocol', '邮件标识已过期，未移动邮件。请刷新列表。')
    const found = await this.command('UID', `FETCH ${wanted.uid} (UID)`)
    if (!found.some(part => /^\* \d+ FETCH\b/i.test(part.line) && Number(/\bUID\s+(\d+)/i.exec(part.line)?.[1]) === wanted.uid)) throw new ExternalMailError('protocol', '邮件已不存在，未移动邮件。')
    beforeWrite?.()
    try { await this.command('UID', `MOVE ${wanted.uid} ${q(destination)}`) }
    catch { throw new ExternalMailError('unknown', '邮件移动结果待核对，请先在服务商查看源文件夹与目标文件夹，不要重复操作。', true) }
  }
  close() { this.password = ''; this.transport.close() }
}
// ---- Per-account idle TLS session pool -------------------------------------
// One authenticated session per account, reused for up to 90 seconds. Commands
// are serialized by an account gate: IMAP is stateful, so two readers must not
// interleave tags/selected folders. A session may be dropped between operations;
// it is never used to replay LOGIN or a command that already reached the wire.
interface PooledImapSession {
  key: string
  fingerprint: string
  client: ImapConnection
  idleAt: number
  busy: boolean
  timer: ReturnType<typeof setTimeout> | null
}
const pooledImapSessions = new Map<string, PooledImapSession>()
interface ImapGate { tail: Promise<void>; count: number }
const imapGates = new Map<string, ImapGate>()
// SHA-256 over a local JSON tuple: epoch + account + provider + endpoint +
// address + readOnly + password. Nothing is written or logged. Legacy sessions
// without connectionEpoch still hash every available field with a fixed marker.
function credentialFingerprint(session: ProviderSession, endpoint: MailEndpoint): string {
  const payload = JSON.stringify({
    v: 2,
    epoch: session.connectionEpoch || 'legacy-no-epoch',
    account: session.account.id,
    provider: session.account.provider,
    address: session.account.address,
    endpoint: { host: endpoint.host, port: endpoint.port },
    readOnly: session.account.readOnly === true,
    password: session.secret.password || '',
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}
function evictImapSession(entry: PooledImapSession): void {
  if (entry.timer !== null) { mailClock.clearTimeout(entry.timer); entry.timer = null }
  if (pooledImapSessions.get(entry.key) === entry) pooledImapSessions.delete(entry.key)
  try { entry.client.close() } catch {}
}
/** Credential changes close every matching lease. Backgrounding only closes idle
 * sessions, so a submitted STORE/MOVE is never interrupted just by app chrome. */
export function closeImapSessions(accountId?: string, idleOnly = false): void {
  for (const [key, entry] of [...pooledImapSessions]) if ((accountId === undefined || key === accountId) && (!idleOnly || !entry.busy)) evictImapSession(entry)
}
function enforceIdleSessionLimit(keep: PooledImapSession): void {
  while (pooledImapSessions.size > IMAP_MAX_IDLE_SESSIONS) {
    let oldest: PooledImapSession | undefined
    for (const entry of pooledImapSessions.values()) if (entry !== keep && !entry.busy && (!oldest || entry.idleAt < oldest.idleAt)) oldest = entry
    if (!oldest) break
    evictImapSession(oldest)
  }
}
async function acquireImapGate(key: string): Promise<() => void> {
  let gate = imapGates.get(key)
  if (!gate) { gate = { tail: Promise.resolve(), count: 0 }; imapGates.set(key, gate) }
  gate.count++
  const previous = gate.tail
  let release: () => void = () => {}
  gate.tail = previous.then(() => new Promise<void>(resolve => { release = resolve }))
  await previous.catch(() => {})
  let released = false
  return () => {
    if (released) return
    released = true
    release()
    gate!.count--
    if (!gate!.count && imapGates.get(key) === gate) imapGates.delete(key)
  }
}
async function borrowImapSession(account: ExternalAccount, session: ProviderSession, endpoint: MailEndpoint): Promise<PooledImapSession> {
  const key = account.id
  const fingerprint = credentialFingerprint(session, endpoint)
  let entry = pooledImapSessions.get(key)
  if (entry) {
    const now = mailClock.now()
    const reusable = sessionIdleMs > 0 && entry.fingerprint === fingerprint && entry.client.usable() && now - entry.idleAt < sessionIdleMs
    if (!reusable) evictImapSession(entry)
    else {
      if (entry.timer !== null) { mailClock.clearTimeout(entry.timer); entry.timer = null }
      // Re-arm the native 25s inactivity timeout that was disabled while idle.
      entry.client.setIdleMode(false)
      // A long-idle TLS socket is verified with a cheap NOOP before borrowing.
      // If that fails, open a fresh connection; no user command has been written.
      if (now - entry.idleAt >= IMAP_NOOP_PROBE_AFTER_MS) {
        try { await entry.client.noop() } catch { evictImapSession(entry) }
      }
    }
  }
  entry = pooledImapSessions.get(key)
  if (!entry) {
    session.assertCurrent?.()
    const client = await ImapConnection.open(endpoint, session)
    entry = { key, fingerprint, client, idleAt: mailClock.now(), busy: true, timer: null }
    pooledImapSessions.set(key, entry)
    enforceIdleSessionLimit(entry)
  }
  entry.busy = true
  if (entry.timer !== null) { mailClock.clearTimeout(entry.timer); entry.timer = null }
  return entry
}
function releaseImapSession(entry: PooledImapSession): void {
  entry.busy = false
  // Account removal/background cleanup may have detached this lease while it
  // was busy. Never re-park a closed/detached socket or leave a stray idle timer.
  if (pooledImapSessions.get(entry.key) !== entry || !entry.client.usable()) { evictImapSession(entry); return }
  entry.idleAt = mailClock.now()
  if (sessionIdleMs <= 0) { evictImapSession(entry); return }
  // Park without the 25s native read timeout; the 90s pool timer owns cleanup.
  entry.client.setIdleMode(true)
  enforceIdleSessionLimit(entry)
  if (entry.timer !== null) mailClock.clearTimeout(entry.timer)
  entry.timer = mailClock.setTimeout(() => {
    entry.timer = null
    if (!entry.busy && pooledImapSessions.get(entry.key) === entry) evictImapSession(entry)
  }, sessionIdleMs)
}
async function withImapSession<T>(session: ProviderSession, action: (client: ImapConnection) => Promise<T>, oneShot = false): Promise<T> {
  const account = validateAccount(session.account)
  if (!account.imap) throw new ExternalMailError('validation', 'IMAP 服务器尚未配置。')
  if (account.imap.port !== 993) throw new ExternalMailError('validation', 'IMAP 必须使用直接 TLS 993 端口。')
  const releaseGate = await acquireImapGate(account.id)
  let entry: PooledImapSession | undefined
  let healthy = false
  try {
    // Re-check before opening/reusing, and again immediately before any user
    // command: the account may be removed while this lease waits in the gate.
    session.assertCurrent?.()
    entry = await borrowImapSession(account, session, account.imap)
    session.assertCurrent?.()
    const result = await action(entry.client)
    healthy = entry.client.usable()
    return result
  } finally {
    // Never transparently replay LOGIN or a failed command. The opt-in read retry
    // layer, if enabled at the service boundary, decides whether a fresh socket
    // is allowed. Writes never enter that layer.
    if (entry) { if (!healthy || oneShot) evictImapSession(entry); else releaseImapSession(entry) }
    releaseGate()
  }
}
function b64utf8(value: string): string { return Buffer.from(value, 'utf8').toString('base64') }
function encodedSubject(subject: string): string { return /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${b64utf8(subject)}?=` }
function displayList(addresses: string[]): string { return addresses.join(', ') }
class SmtpRejectedError extends ExternalMailError {
  constructor() { super('protocol', 'SMTP 邮件服务器拒绝了请求。'); this.name = 'SmtpRejectedError' }
}
function smtpReplyCode(lines: string[], expected: number | number[]): void {
  const code = Number(/^\d{3}/.exec(lines[lines.length - 1] || '')?.[0])
  const accepted = Array.isArray(expected) ? expected : [expected]
  if (!accepted.includes(code)) {
    if (code >= 400 && code < 600) throw new SmtpRejectedError()
    throw new ExternalMailError('protocol', 'SMTP 服务器返回了非预期状态。')
  }
}
async function smtpRead(transport: BufferedTls): Promise<string[]> {
  const lines: string[] = []; let code = ''
  transport.setDeadline(transport.now() + OP_TIMEOUT)
  transport.setIdleTimeout(null)
  try {
  for (let i = 0; i < 100; i++) {
    const line = text(await transport.readLine())
    const match = /^(\d{3})([ -])/.exec(line)
    if (!match || (code && match[1] !== code)) throw new ExternalMailError('protocol', 'SMTP 响应格式无效。')
    code = match[1]; lines.push(line.slice(0, 4))
    if (match[2] === ' ') return lines
  }
  throw new ExternalMailError('protocol', 'SMTP 多行响应超过安全上限。')
  } finally { transport.setDeadline(null) }
}
async function smtpCommand(transport: BufferedTls, line: string, expected: number): Promise<void> { await transport.write(line + '\r\n'); smtpReplyCode(await smtpRead(transport), expected) }
async function sendSmtp(session: ProviderSession, draftInput: any): Promise<{ accepted: true }> {
  const account = validateAccount(session.account)
  if (account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能发送邮件。')
  const from = requireSecret(session); const password = session.secret.password!
  const draft = validateSendDraft(draftInput)
  if (!account.smtp) throw new ExternalMailError('validation', 'SMTP 服务器尚未配置。')
  if (account.smtp.port !== 465) throw new ExternalMailError('validation', 'SMTP 必须使用直接 TLS 465 端口。')
  const transport = new BufferedTls(account.smtp)
  let dataStarted = false
  try {
    await transport.ready(); smtpReplyCode(await smtpRead(transport), 220)
    await smtpCommand(transport, 'EHLO seek-mail.local', 250)
    await smtpCommand(transport, 'AUTH LOGIN', 334)
    await smtpCommand(transport, b64utf8(from), 334)
    await smtpCommand(transport, b64utf8(password), 235)
    await smtpCommand(transport, `MAIL FROM:<${from}>`, 250)
    for (const address of [...draft.to, ...draft.cc, ...draft.bcc]) { await transport.write(`RCPT TO:<${address}>\r\n`); smtpReplyCode(await smtpRead(transport), [250, 251, 252]) }
    await smtpCommand(transport, 'DATA', 354)
    // 非幂等发送保持保守策略：DATA 后断链、读超时、写回调超时或格式错误
    // 一律 uncertain 并保留 pending 锁。仅合法且明确的最终 4xx/5xx 才确定失败。
    // smtpRead 仍固定 25s，正文 write 单独计 25s；不得套用 IMAP 进度延期。
    dataStarted = true
    const messageId = `${randomBytes(16).toString('hex')}@${account.smtp.host}`
    const headers = [`Date: ${new Date().toUTCString()}`, `Message-ID: <${messageId}>`, `From: ${from}`, `To: ${displayList(draft.to)}`, ...(draft.cc.length ? [`Cc: ${displayList(draft.cc)}`] : []), `Subject: ${encodedSubject(draft.subject)}`, `MIME-Version: 1.0`, `Content-Type: text/plain; charset=UTF-8`, `Content-Transfer-Encoding: base64`]
    const body64 = b64utf8(draft.body).replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '')
    const message = `${headers.join('\r\n')}\r\n\r\n${body64}`.split(/\r\n/).map(line => line.startsWith('.') ? '.' + line : line).join('\r\n')
    await transport.write(`${message}\r\n.\r\n`)
    smtpReplyCode(await smtpRead(transport), 250)
    await transport.write('QUIT\r\n').catch(() => {})
    return { accepted: true }
  } catch (error) {
    if (error instanceof SmtpRejectedError) throw error
    if (error instanceof ExternalMailError && !dataStarted) throw error
    // Once the server accepted DATA, even a failed write callback may race with
    // bytes already handed to TLS/the peer. Only a valid explicit final SMTP
    // rejection is definitive; all other outcomes retain the no-repeat lock.
    throw new ExternalMailError(dataStarted ? 'unknown' : 'network', dataStarted ? '邮件正文开始提交后连接结果不明。请检查“已发送邮件”，不要重复发送。' : 'SMTP 邮件服务器连接失败，请检查服务器和授权码。', dataStarted)
  } finally { transport.close() }
}
export const imapAdapter: ExternalAdapter = {
  async attachment(session,message,attachment) {
    if(attachment.content instanceof Uint8Array)return attachment.content
    const members=message.attachments?.filter(item=>item.id===attachment.id&&item.filename===attachment.filename&&item.size===attachment.size&&item.contentType.toLowerCase()===attachment.contentType.toLowerCase())||[]
    if(members.length!==1)throw new ExternalMailError('protocol','附件不属于当前邮件，请重新打开。')
    // Cached readers retain metadata only. Explicit export reopens the MIME on
    // demand; a matching member is required before returning any bytes.
    return withImapSession(session, async client => {
      const full=await client.getMessage(folderRaw(message.folderId),message.id,true)
      const members=full.attachments?.filter(item=>item.id===attachment.id&&item.size===attachment.size&&item.filename===attachment.filename&&item.contentType.toLowerCase()===attachment.contentType.toLowerCase())||[]
      if(members.length!==1||!(members[0].content instanceof Uint8Array))throw new ExternalMailError('protocol','附件与当前邮件无法核对，已停止导出。')
      return members[0].content
    })
  },
  async sync(session, options) {
    checkSyncCancelled(options.isCancelled)
    return withImapSession(session, client => client.syncHeaders(options))
  },
  async verify(session) {
    const address = requireSecret(session)
    // Explicit verification is a one-shot health check; keeping it idle would
    // leave a socket behind for a diagnostic the user is not about to reuse.
    return withImapSession(session, async client => { await client.select('INBOX', true); return { address } }, true)
  },
  async folders(session) {
    return withImapSession(session, client => client.listFolders())
  },
  async list(session, options: ListExternalOptions) {
    const rawFolder = folderRaw(options.folderId)
    return withImapSession(session, async client => {
      const result = await client.search(rawFolder, options.query, options.cursor, JSON.stringify([session.account.id, session.connectionEpoch || '']))
      const items = await client.fetchHeaders(options.folderId, result.ids, result.validity)
      return { items, nextCursor: result.nextCursor }
    })
  },
  async get(session, folder, id) {
    return withImapSession(session, client => client.getMessage(folderRaw(folder), id))
  },
  async getForJunk(session, folder, id) {
    // Read-only, bounded; the service never falls back to get() for a null.
    return withImapSession(session, client => client.getJunkMessage(folderRaw(folder), folder, id))
  },
  async flags(session, folder, id, patch) {
    if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，请重新授权后再修改。')
    return withImapSession(session, client => client.changeFlags(folderRaw(folder), id, patch))
  },
  async moveSpecial(session, folder, id, target, beforeWrite) {
    if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能移动邮件。')
    const account = validateAccount(session.account)
    const raw = folderRaw(folder); parseId(id)
    return withImapSession(session, client => client.moveSpecial(raw, id, target, beforeWrite, account.provider === 'gmail'))
  },
  async send(session, draft) { return sendSmtp(session, draft) },
}
