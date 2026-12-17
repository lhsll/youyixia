// Offline only: injected TLS sockets, synthetic passwords and no native storage.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter, __setImapTestHooks, classifyMailConnectionError } from './external-imap'
import { ExternalMailError, ProviderSession } from './external-types'
import { normalizeExternalImapPassword, validateAccount } from './external-validation'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function invalid(action: () => unknown) { try { action(); return false } catch (error) { return error instanceof ExternalMailError && error.code === 'validation' } }
const marker = 'PRIVATE_native_message_123'
function nativeError(code: string) { return Object.assign(new Error(marker), { code, hostname: marker, certificate: marker }) }
type Mode = 'success' | 'close' | 'end' | 'error' | 'unauthorized' | 'socket-timeout' | 'write-error' | 'auth-no' | 'close-after-secure' | 'end-after-secure' | 'error-after-secure' | 'fragmented-greeting'
class FakeSocket {
  authorized = true
  destroyed = false
  destroyCalls = 0
  writes: string[] = []
  private listeners = new Map<string, Array<{ once: boolean; fn: (...args: any[]) => void }>>()
  private timeout: (() => void) | undefined
  constructor(readonly mode: Mode, readonly code: string) {}
  on(name: string, fn: (...args: any[]) => void) { const current = this.listeners.get(name) || []; current.push({ once: false, fn }); this.listeners.set(name, current); return this }
  once(name: string, fn: (...args: any[]) => void) { const current = this.listeners.get(name) || []; current.push({ once: true, fn }); this.listeners.set(name, current); return this }
  emit(name: string, ...args: any[]) { const current = this.listeners.get(name) || []; this.listeners.set(name, current.filter(entry => !entry.once)); for (const entry of [...current]) entry.fn(...args) }
  setTimeout(_ms: number, callback?: () => void) { this.timeout = callback; return this }
  destroy() { this.destroyCalls++; if (this.destroyed) return this; this.destroyed = true; this.emit('close'); return this }
  simulatePeerClose() { if (this.destroyed) return this; this.destroyed = true; this.emit('close'); return this }
  start() {
    if (this.mode === 'close') { this.simulatePeerClose(); return }
    if (this.mode === 'end') { this.emit('end'); return }
    if (this.mode === 'error') { this.emit('error', nativeError(this.code)); return }
    if (this.mode === 'socket-timeout') { this.timeout?.(); return }
    this.authorized = this.mode !== 'unauthorized'
    this.emit('secureConnect')
    if (this.mode === 'close-after-secure') { this.simulatePeerClose(); return }
    if (this.mode === 'end-after-secure') { this.emit('end'); return }
    if (this.mode === 'error-after-secure') { this.emit('error', nativeError(this.code)); return }
    if (this.authorized && this.mode === 'fragmented-greeting') {
      this.emit('data', Buffer.from('* OK offline'))
      setTimeout(() => this.emit('data', Buffer.from(' fixture\r\n')), 0)
    } else if (this.authorized) this.emit('data', Buffer.from('* OK offline fixture\r\n'))
  }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8')
    this.writes.push(value)
    setTimeout(() => {
      if (this.mode === 'write-error') { callback?.(nativeError(this.code)); return }
      callback?.(null)
      const tag = /^S\d+/.exec(value)?.[0] || 'S0000'
      if (/ CAPABILITY\r\n$/.test(value)) this.emit('data', Buffer.from(`* CAPABILITY IMAP4rev1\r\n${tag} OK capability\r\n`))
      else if (/ LOGIN /.test(value)) this.emit('data', Buffer.from(`${tag} ${this.mode === 'auth-no' ? 'NO ' + marker : 'OK login'}\r\n`))
      else if (/ EXAMINE /.test(value)) this.emit('data', Buffer.from(`* OK [UIDVALIDITY 5] offline\r\n${tag} OK examine\r\n`))
    }, 0)
    return true
  }
}
function session(): ProviderSession {
  return { account: validateAccount({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Offline Gmail', readOnly: true, createdAt: 1 }), secret: { password: normalizeExternalImapPassword('gmail', 'abcd efgh ijkl mnop') }, saveSecret: () => { throw new Error('unexpected refresh') } }
}
async function verify(mode: Mode, code = '', synchronous = false) {
  const sockets: FakeSocket[] = []; const options: any[] = []
  const restore = __setImapTestHooks({ tlsConnect: ((input: any) => {
    options.push(input)
    if (synchronous) throw nativeError(code)
    const socket = new FakeSocket(mode, code); sockets.push(socket); setTimeout(() => socket.start(), 0); return socket
  }) as any })
  const current = session(); const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let error: unknown; let passed = false; let destroyedBeforeCleanup: boolean[] = []; let destroyCallsBeforeCleanup: number[] = []
  try {
    await Promise.race([imapAdapter.verify(current), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('test_deadline')), 1500) })])
    passed = true
  } catch (caught) { error = caught }
  finally { if (timer !== undefined) clearTimeout(timer); destroyedBeforeCleanup = sockets.map(socket => socket.destroyed); destroyCallsBeforeCleanup = sockets.map(socket => socket.destroyCalls); sockets.forEach(socket => socket.destroy()); current.secret = {}; restore() }
  return { passed, error, elapsed: Date.now() - started, sockets, options, destroyedBeforeCleanup, destroyCallsBeforeCleanup }
}
async function main() {
  check(normalizeExternalImapPassword('gmail', 'abcd efgh ijkl mnop') === 'abcdefghijklmnop', 'production and checker share Gmail grouped-password normalization')
  check(normalizeExternalImapPassword('gmail', 'abcdefghijklmnop') === 'abcdefghijklmnop', 'plain Gmail app password stays unchanged')
  check(normalizeExternalImapPassword('qq', ' literal password ') === ' literal password ' && normalizeExternalImapPassword('imap', ' literal password ') === ' literal password ', 'QQ and custom IMAP retain literal spaces')
  for (const value of ['short', 'abcdefghijklmnop\n', 'abcd\tefghijklmnop', 'abcdefghijklmnop\u00a0', 'abcdefghijklmnop\x00']) check(invalid(() => normalizeExternalImapPassword('gmail', value)), 'reject invalid Gmail format before connection: ' + checks.length)
  check(invalid(() => normalizeExternalImapPassword('imap', 'bad\r\nvalue')) && invalid(() => normalizeExternalImapPassword('microsoft', 'not-an-imap-secret')), 'reject injection and OAuth password misuse')

  for (const [code, label, category] of [
    ['ENOTFOUND', 'NET_DNS', 'network'], ['EAI_AGAIN', 'NET_DNS', 'network'],
    ['ERR_TLS_CERT_VERIFY_FAILED', 'TLS_CERT', 'network'], ['ERR_TLS_CERT_ALTNAME_INVALID', 'TLS_CERT', 'network'], ['CERT_HAS_EXPIRED', 'TLS_CERT', 'network'],
    ['ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS_TIMEOUT', 'network'], ['ETIMEDOUT', 'NET_TIMEOUT', 'network'],
    ['ECONNREFUSED', 'NET_REFUSED', 'network'], ['ENETUNREACH', 'NET_ROUTE', 'network'], ['EHOSTUNREACH', 'NET_ROUTE', 'network'],
    ['ECONNRESET', 'NET_CLOSED', 'network'], ['EPIPE', 'NET_CLOSED', 'network'],
    ['ERR_PRO_REQUIRED', 'NET_ACCESS', 'permission'], ['EACCES', 'NET_PERMISSION', 'permission'],
    ['ERR_SSL_WRONG_VERSION_NUMBER', 'TLS_PROTOCOL', 'network'], ['UNKNOWN_' + marker, 'NET_CONNECT', 'network'],
  ] as const) {
    const error = classifyMailConnectionError(nativeError(code))
    check(error.code === category && error.message.includes(label) && !error.message.includes(marker), `fixed category and redacted native fields: ${label}/${code.split('_' + marker)[0]}`)
  }
  check(classifyMailConnectionError(new Error(marker), true).message.includes('NET_WRITE') && !classifyMailConnectionError(new Error(marker), true).message.includes(marker), 'unknown write error stays fixed and redacted')
  check(classifyMailConnectionError(nativeError('UNKNOWN_' + marker), false, true).message.includes('NET_CLOSED') && !classifyMailConnectionError(nativeError('UNKNOWN_' + marker), false, true).message.includes(marker), 'unknown post-handshake error reuses the existing fixed closed-connection wording')
  check(classifyMailConnectionError(nativeError('UNKNOWN_' + marker), true, true).message.includes('NET_WRITE') && !classifyMailConnectionError(nativeError('UNKNOWN_' + marker), true, true).message.includes(marker), 'unknown writing-stage failure takes precedence over the connected fallback')
  check(classifyMailConnectionError(nativeError('EPIPE'), true, true).message.includes('NET_CLOSED'), 'known mapped transport errors retain their existing code-specific classification even during writes')
  const hostile = Object.defineProperty({}, 'code', { get: () => { throw new Error(marker) } })
  check(classifyMailConnectionError(hostile).message.includes('NET_CONNECT'), 'throwing native-code getter cannot escape redaction boundary')

  for (const mode of ['close', 'end'] as const) {
    const result = await verify(mode)
    check(!result.passed && result.error instanceof ExternalMailError && result.error.message.includes('TLS_CLOSED') && result.elapsed < 1200, `${mode} before secureConnect settles promptly instead of waiting 25 seconds`)
    check(result.sockets.length === 1 && result.destroyedBeforeCleanup.length === 1 && result.destroyedBeforeCleanup[0] && result.destroyCallsBeforeCleanup[0] > 0 && result.sockets.every(socket => socket.writes.length === 0), `${mode} before handshake never writes credentials and closes its single socket`)
  }
  for (const [code, label] of [['ENOTFOUND', 'NET_DNS'], ['ERR_TLS_CERT_VERIFY_FAILED', 'TLS_CERT'], ['ECONNREFUSED', 'NET_REFUSED'], ['ERR_PRO_REQUIRED', 'NET_ACCESS'], ['ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS_TIMEOUT'], ['UNKNOWN_' + marker, 'NET_CONNECT']] as const) {
    const result = await verify('error', code)
    check(!result.passed && result.error instanceof ExternalMailError && result.error.message.includes(label) && !result.error.message.includes(marker), `socket error preserves only fixed classification ${label}`)
    check(result.sockets.length === 1 && result.destroyedBeforeCleanup[0] && result.destroyCallsBeforeCleanup[0] > 0 && result.sockets[0].writes.length === 0, `socket error ${label} closes once without login or retry`)
  }
  const sync = await verify('error', 'ERR_PRO_REQUIRED', true)
  check(!sync.passed && sync.error instanceof ExternalMailError && sync.error.code === 'permission' && sync.error.message.includes('NET_ACCESS') && sync.options.length === 1 && sync.sockets.length === 0, 'synchronous TLS factory access errors are safely classified without retry')
  const unauth = await verify('unauthorized')
  check(!unauth.passed && unauth.error instanceof ExternalMailError && unauth.error.message.includes('TLS_CERT') && unauth.sockets[0].writes.length === 0, 'unauthorized secure event cannot send LOGIN')
  const timeout = await verify('socket-timeout')
  check(!timeout.passed && timeout.error instanceof ExternalMailError && timeout.error.message.includes('NET_TIMEOUT') && timeout.sockets[0].destroyed, 'native socket timeout terminates handshake and closes the socket')
  const write = await verify('write-error', 'EPIPE')
  check(!write.passed && write.error instanceof ExternalMailError && write.error.message.includes('NET_CLOSED') && !write.error.message.includes(marker) && write.sockets[0].destroyed, 'first command write failure is classified and closed without exposing raw native message')
  const auth = await verify('auth-no')
  check(!auth.passed && auth.error instanceof ExternalMailError && auth.error.code === 'auth' && auth.error.message.includes('IMAP_AUTH') && !auth.error.message.includes(marker), 'LOGIN NO is an authentication failure rather than a generic protocol or TLS error')
  const closed = await verify('close-after-secure')
  check(!closed.passed && closed.error instanceof ExternalMailError && closed.error.message.includes('邮箱服务器已关闭连接') && closed.elapsed < 1200 && closed.destroyedBeforeCleanup[0] && closed.destroyCallsBeforeCleanup[0] > 0 && closed.sockets[0].writes.length === 0, 'close immediately after secure event is promptly classified, self-closes, and never continues to login')
  const endedAfterSecure = await verify('end-after-secure')
  check(!endedAfterSecure.passed && endedAfterSecure.error instanceof ExternalMailError && endedAfterSecure.error.message.includes('邮箱服务器已关闭连接') && endedAfterSecure.elapsed < 1200 && endedAfterSecure.destroyedBeforeCleanup[0] && endedAfterSecure.destroyCallsBeforeCleanup[0] > 0 && endedAfterSecure.sockets[0].writes.length === 0, 'peer EOF after secureConnect fails promptly and closes without login')
  const postSecureError = await verify('error-after-secure', 'UNKNOWN_' + marker)
  check(!postSecureError.passed && postSecureError.error instanceof ExternalMailError && postSecureError.error.message.includes('NET_CLOSED') && !postSecureError.error.message.includes(marker) && postSecureError.elapsed < 1200 && postSecureError.destroyedBeforeCleanup[0] && postSecureError.destroyCallsBeforeCleanup[0] > 0 && postSecureError.sockets[0].writes.length === 0, 'unknown post-handshake socket error reuses fixed closed-connection wording, is redacted, and closes before login')
  const fragmented = await verify('fragmented-greeting')
  check(fragmented.passed && fragmented.destroyedBeforeCleanup[0] && fragmented.destroyCallsBeforeCleanup[0] > 0 && fragmented.sockets[0].writes.some(value => / LOGIN /.test(value)), 'greeting split across transport chunks is buffered and parsed successfully')
  const success = await verify('success')
  check(success.passed && success.sockets.length === 1 && success.destroyedBeforeCleanup[0] && success.destroyCallsBeforeCleanup[0] === 1, 'successful verify closes its connection before test cleanup')
  check(success.sockets[0].writes.filter(value => / LOGIN /.test(value)).length === 1 && success.sockets[0].writes.some(value => value.includes('"abcdefghijklmnop"')), 'successful verify sends normalized Gmail password exactly once')
  check(success.options[0].host === 'imap.gmail.com' && success.options[0].port === 993 && success.options[0].servername === 'imap.gmail.com' && success.options[0].minVersion === 'TLSv1.2' && success.options[0].rejectUnauthorized !== false && !success.options[0].checkServerIdentity, 'fixed Gmail endpoint SNI and secure TLS settings remain unchanged without a bypass')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0, nativePagePresentations: 0 })
}
main().catch(() => Script.exit({ error: 'mail_connection_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, realWrites: 0 }))
