// Offline only: fake TLS, virtual time and synthetic credentials. No native stores.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter, __setImapTestHooks, classifyMailConnectionError } from './external-imap'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { MailTimeoutError, MailTimeoutReason, withImapReadRetry, __setMailRetryTestHooks } from './mail-network-retry'
import { FakeMailClock } from './qa-mail-clock'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
async function caught(action: () => Promise<unknown>) { try { await action() } catch (error) { return error }; return undefined }
const privateMarker = 'PRIVATE_fixture_never_display'
const timeout = () => new MailTimeoutError('NET_TIMEOUT', 'fixed timeout')
function session(): ProviderSession {
  return { account: validateAccount({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Offline', readOnly: true, createdAt: 1 }), secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected refresh') } }
}
type Mode = 'ok' | 'socket-timeout' | 'tls-timeout' | 'silent' | 'greeting-stall' | 'capability-stall' | 'login-stall' | 'examine-stall' | 'write-stall' | 'auth-no' | 'cert' | 'dns' | 'close'
class Socket {
  authorized = true
  destroyed = false
  destroyCalls = 0
  writes: string[] = []
  private timeout?: () => void
  private listeners = new Map<string, Array<(...args: any[]) => void>>()
  constructor(readonly mode: Mode, private clock: FakeMailClock) {}
  on(event: string, fn: (...args: any[]) => void) { this.listeners.set(event, [...(this.listeners.get(event) || []), fn]); return this }
  emit(event: string, ...args: any[]) { for (const fn of this.listeners.get(event) || []) fn(...args) }
  setTimeout(_ms: number, callback?: () => void) { this.timeout = callback; return this }
  destroy() { this.destroyCalls++; if (!this.destroyed) { this.destroyed = true; this.emit('close') }; return this }
  start() {
    if (this.mode === 'silent') return
    if (this.mode === 'socket-timeout') { this.timeout?.(); return }
    if (this.mode === 'tls-timeout' || this.mode === 'dns') { this.emit('error', Object.assign(new Error(privateMarker), { code: this.mode === 'dns' ? 'ENOTFOUND' : 'ERR_TLS_HANDSHAKE_TIMEOUT' })); return }
    if (this.mode === 'close') { this.emit('end'); return }
    this.authorized = this.mode !== 'cert'; this.emit('secureConnect')
    if (this.authorized && this.mode !== 'greeting-stall') this.emit('data', Buffer.from('* OK fixture\r\n'))
  }
  write(value: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const input = typeof value === 'string' ? value : Buffer.from(value).toString('utf8'); this.writes.push(input)
    this.clock.setTimeout(() => {
      if (this.destroyed || this.mode === 'write-stall') return
      callback?.(null)
      const tag = /^S\d+/.exec(input)?.[0] || 'S0000'
      let reply = ''
      if (/ CAPABILITY\r\n$/.test(input) && this.mode !== 'capability-stall') reply = `* CAPABILITY IMAP4rev1\r\n${tag} OK caps\r\n`
      if (/ LOGIN /.test(input) && this.mode !== 'login-stall') reply = `${tag} ${this.mode === 'auth-no' ? 'NO ' + privateMarker : 'OK login'}\r\n`
      if (/ EXAMINE /.test(input) && this.mode !== 'examine-stall') reply = `* OK [UIDVALIDITY 7] selected\r\n${tag} OK selected\r\n`
      if (reply) this.emit('data', Buffer.from(reply))
    }, 1)
    return true
  }
}
async function protocol(modes: Mode[], wrapper = true, cancelDuringWait = false) {
  const clock = new FakeMailClock(), sockets: Socket[] = [], options: any[] = [], notices: number[][] = []
  let previousClosed = true, cancelled = false, done = false, result: unknown, error: unknown
  const restoreTls = __setImapTestHooks({ clock, tlsConnect: ((opts: any) => {
    if (sockets.length && !sockets[sockets.length - 1].destroyed) previousClosed = false
    const socket = new Socket(modes[sockets.length] || modes[modes.length - 1], clock)
    options.push(opts); sockets.push(socket); clock.setTimeout(() => socket.start(), 1); return socket
  }) as any })
  const restoreRetry = __setMailRetryTestHooks({ sleep: delay => new Promise(resolve => { clock.setTimeout(() => { if (cancelDuringWait) cancelled = true; resolve() }, delay) }) })
  try {
    const current = session(), action = () => imapAdapter.verify(current)
    const promise = wrapper ? withImapReadRetry(action, { isCancelled: () => cancelled, onRetry: (attempt, delay) => notices.push([attempt, delay]) }) : action()
    promise.then(value => { result = value; done = true }, failure => { error = failure; done = true })
    await clock.runUntil(() => done)
    return { result, error, sockets, options, notices, previousClosed, pending: clock.pendingCount }
  } finally { sockets.forEach(socket => socket.destroy()); restoreRetry(); restoreTls() }
}
async function main() {
  let delays: number[] = [], calls = 0, guardCalls = 0, notices: number[][] = []
  let restore = __setMailRetryTestHooks({ sleep: async delay => { delays.push(delay) } })
  try {
    const value = await withImapReadRetry(async () => { calls++; if (calls < 3) throw timeout(); return 42 }, { assertCurrent: () => { guardCalls++ }, onRetry: (n, d) => notices.push([n, d]) })
    check(value === 42 && calls === 3, 'third safe attempt can succeed')
    check(JSON.stringify(delays) === '[1000,2000]' && JSON.stringify(notices) === '[[2,1000],[3,2000]]', 'bounded one and two second exponential backoff and progress')
    check(guardCalls >= 6, 'current-account guard runs before and after attempts and waits')
    for (const reason of ['NET_TIMEOUT', 'TLS_TIMEOUT', 'READ_TIMEOUT'] as MailTimeoutReason[]) {
      calls = 0; delays = []
      const error = await caught(() => withImapReadRetry(async () => { calls++; throw new MailTimeoutError(reason, privateMarker) }))
      check(calls === 3 && delays.length === 2 && error instanceof MailTimeoutError && error.reason === reason && error.attempts === 3 && !error.retryable && error.message.includes(reason) && error.message.includes('3 次尝试') && !error.message.includes(privateMarker) && !error.message.includes('没有自动重试'), 'fixed exhausted diagnostic and exactly three attempts: ' + reason)
    }
    for (const failure of [new MailTimeoutError('WRITE_TIMEOUT', 'fixed write timeout'), new MailTimeoutError('READ_TIMEOUT', 'absolute cap', 1, false), new MailTimeoutError('NET_TIMEOUT', 'already exhausted', 3, false), new ExternalMailError('auth', 'IMAP_AUTH'), new ExternalMailError('network', 'TLS_CERT'), new ExternalMailError('network', 'NET_CLOSED'), new ExternalMailError('network', 'NET_TIMEOUT'), new ExternalMailError('permission', 'NET_ACCESS'), new ExternalMailError('protocol', 'bad reply'), new ExternalMailError('too-large', 'large'), new Error(privateMarker), Object.assign(new MailTimeoutError('READ_TIMEOUT', 'uncertain'), { uncertain: true })]) {
      calls = 0; delays = []
      const error = await caught(() => withImapReadRetry(async () => { calls++; throw failure }))
      check(calls === 1 && delays.length === 0 && error === failure, 'only typed certain timeouts replay; all other errors retain identity: ' + checks.length)
    }
    let cancel = true; calls = 0
    const before = await caught(() => withImapReadRetry(async () => { calls++; return 1 }, { isCancelled: () => cancel }))
    check(calls === 0 && before instanceof ExternalMailError && before.code === 'cancelled', 'cancel before starting creates no connection')
    cancel = false
    restore(); restore = __setMailRetryTestHooks({ sleep: async () => { cancel = true } })
    const during = await caught(() => withImapReadRetry(async () => { calls++; throw timeout() }, { isCancelled: () => cancel }))
    check(calls === 1 && during instanceof ExternalMailError && during.code === 'cancelled', 'cancel during backoff prevents another attempt')
    cancel = false; calls = 0
    const late = await caught(() => withImapReadRetry(async () => { calls++; cancel = true; return 1 }, { isCancelled: () => cancel }))
    check(calls === 1 && late instanceof ExternalMailError && late.code === 'cancelled', 'cancelled late success is not delivered')
    let current = true; calls = 0
    restore(); restore = __setMailRetryTestHooks({ sleep: async () => { current = false } })
    const stale = await caught(() => withImapReadRetry(async () => { calls++; throw timeout() }, { assertCurrent: () => { if (!current) throw new ExternalMailError('auth', 'credentials changed') } }))
    check(calls === 1 && stale instanceof ExternalMailError && stale.code === 'auth', 'credential replacement during wait prevents replay')
  } finally { restore() }
  const native = classifyMailConnectionError(Object.assign(new Error(privateMarker), { code: 'ETIMEDOUT' }))
  check(native instanceof MailTimeoutError && native.reason === 'NET_TIMEOUT' && !native.message.includes(privateMarker), 'native timeout enters structured redacted path')
  const tls = classifyMailConnectionError(Object.assign(new Error(privateMarker), { code: 'ERR_TLS_HANDSHAKE_TIMEOUT' }))
  check(tls instanceof MailTimeoutError && tls.reason === 'TLS_TIMEOUT', 'native TLS timeout enters structured path')
  const writeTimeout = classifyMailConnectionError(Object.assign(new Error(privateMarker), { code: 'ETIMEDOUT' }), true)
  check(writeTimeout instanceof MailTimeoutError && !writeTimeout.retryable, 'native write callback timeout cannot replay authentication or commands')
  for (const mode of ['socket-timeout', 'tls-timeout', 'silent', 'greeting-stall', 'capability-stall', 'examine-stall'] as Mode[]) {
    const p = await protocol([mode, 'ok'])
    check(!!p.result && !p.error && p.sockets.length === 2 && p.previousClosed && p.sockets.every(s => s.destroyed) && p.pending === 0, 'real verify wrapper reconnects after timeout, closes old socket first and clears timers: ' + mode)
  }
  const exhausted = await protocol(['socket-timeout'])
  check(exhausted.sockets.length === 3 && exhausted.previousClosed && exhausted.error instanceof ExternalMailError && exhausted.error.message.includes('NET_TIMEOUT') && exhausted.error.message.includes('已自动重试 2 次') && exhausted.pending === 0, 'protocol exhaustion closes all three sockets without a fourth connection')
  const once = await protocol(['socket-timeout', 'ok'], false)
  check(once.sockets.length === 1 && once.error instanceof MailTimeoutError && once.notices.length === 0, 'default adapter.verify remains single-shot for verify-once QA')
  const loginAmbiguous = await protocol(['login-stall', 'ok'])
  check(loginAmbiguous.sockets.length === 1 && loginAmbiguous.error instanceof MailTimeoutError && loginAmbiguous.error.reason === 'READ_TIMEOUT' && !loginAmbiguous.error.retryable && loginAmbiguous.sockets[0].writes.filter(w => / LOGIN /.test(w)).length === 1, 'ambiguous LOGIN reply timeout is not retried and credentials are submitted at most once')
  for (const mode of ['auth-no', 'cert', 'dns', 'close', 'write-stall'] as Mode[]) {
    const p = await protocol([mode, 'ok'])
    check(p.sockets.length === 1 && p.error instanceof ExternalMailError && p.notices.length === 0 && !p.error.message.includes(privateMarker), 'protocol non-timeout stops immediately without exposing native/server text: ' + mode)
    if (mode === 'cert') check(p.sockets[0].writes.length === 0, 'certificate failure sends no credentials')
  }
  const cancelled = await protocol(['socket-timeout', 'ok'], true, true)
  check(cancelled.sockets.length === 1 && cancelled.error instanceof ExternalMailError && cancelled.error.code === 'cancelled' && cancelled.pending === 0, 'cancelling a timed-out verification closes its socket and prevents reconnect')
  const secure = await protocol(['socket-timeout', 'ok'])
  check(secure.options.every(o => o.host === 'imap.gmail.com' && o.port === 993 && o.servername === o.host && o.minVersion === 'TLSv1.2' && o.rejectUnauthorized !== false && !o.checkServerIdentity), 'all retries retain fixed Gmail endpoint SNI and strict TLS without bypass')
  check(secure.sockets[0].writes.length === 0 && secure.sockets[1].writes.filter(w => / LOGIN /.test(w)).length === 1 && secure.sockets[1].writes.some(w => / EXAMINE "INBOX"/.test(w)), 'pre-auth timeout never sends credentials and successful retry uses read-only EXAMINE')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0, realWrites: 0 })
}
main().catch(() => Script.exit({ error: 'mail_retry_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0, realWrites: 0 }))
