// Offline only: SMTP transcript fixture, fake account storage and virtual time.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { __setImapTestHooks, imapAdapter } from './external-imap'
import { ExternalAccountStore, SecureAccountStorage } from './external-store'
import { ExternalDraft, ExternalMailError, ExternalSecret } from './external-types'
import { ExternalMailService } from './external-service'
import { validateAccount } from './external-validation'
import { FakeMailClock } from './qa-mail-clock'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
type Scenario = 'success' | 'success-eof' | 'reject-550' | 'final-timeout' | 'final-close' | 'final-error' | 'data-write-timeout' | 'ehlo-timeout' | 'ehlo-multiline' | 'pre-data-write-timeout'
class MemoryStorage implements SecureAccountStorage {
  data: string | null = null
  get(_key: string) { return this.data }
  set(_key: string, value: string) { this.data = value; return true }
}
class FakeSocket {
  authorized = true
  destroyed = false
  writes: string[] = []
  dataWrites = 0
  private listeners = new Map<string, Array<(...args: any[]) => void>>()
  private timers: Array<ReturnType<typeof setTimeout>> = []
  private dataMode = false
  private authStep = 0
  constructor(readonly clock: FakeMailClock, readonly scenario: Scenario) {}
  on(name: string, callback: (...args: any[]) => void) { const list = this.listeners.get(name) || []; list.push(callback); this.listeners.set(name, list); return this }
  emit(name: string, ...args: any[]) { for (const callback of [...(this.listeners.get(name) || [])]) callback(...args) }
  setTimeout(_ms: number, _callback?: () => void) { return this }
  later(ms: number, callback: () => void) { this.timers.push(this.clock.setTimeout(() => { if (!this.destroyed) callback() }, ms)) }
  send(text: string) { if (!this.destroyed) this.emit('data', Buffer.from(text)) }
  start() { this.emit('secureConnect'); this.send('220 offline SMTP ready\r\n') }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8')
    this.writes.push(value)
    if (this.dataMode && value.endsWith('\r\n.\r\n')) {
      this.dataWrites++; this.dataMode = false
      if (this.scenario === 'data-write-timeout') { this.later(1, () => this.send('250 accepted\r\n')); return true }
      this.later(0, () => callback?.(null))
      if (this.scenario === 'final-timeout') return true
      if (this.scenario === 'final-error') { this.later(1, () => this.emit('error', new Error('synthetic transport error'))); return true }
      if (this.scenario === 'final-close') { this.later(1, () => { this.emit('end'); this.emit('close') }); return true }
      this.later(1, () => {
        this.send(this.scenario === 'reject-550' ? '550 rejected\r\n' : '250 accepted\r\n')
        if (this.scenario === 'success-eof') { this.emit('end'); this.emit('close') }
      })
      return true
    }
    if (this.scenario === 'pre-data-write-timeout' && /^AUTH LOGIN\r\n$/.test(value)) return true
    this.later(0, () => {
      callback?.(null)
      const line = value.trimEnd()
      if (/^EHLO\b/i.test(line)) {
        if (this.scenario === 'ehlo-timeout') return
        if (this.scenario === 'ehlo-multiline') {
          this.send('250-slow\r\n')
          this.later(20_000, () => this.send('250-still-slow\r\n'))
          this.later(30_000, () => this.send('250 AUTH LOGIN\r\n'))
        } else this.send('250-smtp\r\n250 AUTH LOGIN\r\n')
      } else if (line === 'AUTH LOGIN') { this.authStep = 1; this.send('334 username\r\n') }
      else if (/^[A-Za-z0-9+/]+=*$/.test(line) && this.authStep === 1) { this.authStep = 2; this.send('334 password\r\n') }
      else if (/^[A-Za-z0-9+/]+=*$/.test(line) && this.authStep === 2) { this.authStep = 3; this.send('235 authenticated\r\n') }
      else if (/^MAIL FROM:/i.test(line)) this.send('250 sender ok\r\n')
      else if (/^RCPT TO:/i.test(line)) this.send('250 recipient ok\r\n')
      else if (line === 'DATA') { this.dataMode = true; this.send('354 continue\r\n') }
      else if (line === 'QUIT') this.send('221 bye\r\n')
    })
    return true
  }
  destroy() { if (!this.destroyed) { this.destroyed = true; for (const timer of this.timers) this.clock.clearTimeout(timer); this.emit('close') }; return this }
}
const draft: ExternalDraft = { to: ['friend@example.net'], cc: [], bcc: [], subject: 'Offline', body: 'Synthetic only' }
async function run(scenario: Scenario) {
  const clock = new FakeMailClock(); const sockets: FakeSocket[] = []; const storage = new MemoryStorage(); const store = new ExternalAccountStore(storage)
  const saved = store.save(validateAccount({ id: 'b'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline only', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1 }), { password: 'not-a-real-secret' } as ExternalSecret)
  const service = new ExternalMailService(store, { imap: imapAdapter, microsoft: imapAdapter })
  const restore = __setImapTestHooks({ clock, tlsConnect: ((options: any) => { const socket = new FakeSocket(clock, scenario); sockets.push(socket); socket.later(0, () => socket.start()); return socket }) as any })
  let settled = false; let success = false; let error: unknown; let elapsed = 0; let secondError: unknown
  try {
    void service.send(saved.id, draft).then(() => { success = true; settled = true; elapsed = clock.now() }, caught => { error = caught; settled = true; elapsed = clock.now() })
    await clock.runUntil(() => settled, 90_000)
    if (error instanceof ExternalMailError && error.uncertain) {
      try { await service.send(saved.id, draft) } catch (caught) { secondError = caught }
    }
  } finally { sockets.forEach(socket => socket.destroy()); restore() }
  return { success, error, elapsed, secondError, pending: service.pending(saved), socketCount: sockets.length, dataWrites: sockets.reduce((sum, socket) => sum + socket.dataWrites, 0), pendingTimers: clock.pendingCount }
}
async function main() {
  const success = await run('success')
  check(success.success && !success.pending && success.dataWrites === 1, 'explicit final 250 completes once and clears pending lock')
  check(success.elapsed < 25_000 && success.pendingTimers === 0, 'successful SMTP uses immediate fixture responses and cleans all timers')
  const successEof = await run('success-eof')
  check(successEof.success && !successEof.pending, 'an explicit buffered final 250 followed by EOF remains accepted rather than incorrectly becoming uncertain')
  const rejected = await run('reject-550')
  check(!rejected.success && rejected.error instanceof ExternalMailError && !rejected.error.uncertain && !rejected.pending, 'explicit final 550 is a definitive rejection and unlocks')
  const finalTimeout = await run('final-timeout')
  check(!finalTimeout.success && finalTimeout.error instanceof ExternalMailError && finalTimeout.error.uncertain && finalTimeout.pending && finalTimeout.elapsed === 25_000, 'missing final response after DATA times out as uncertain and retains pending lock')
  check(finalTimeout.secondError instanceof ExternalMailError && finalTimeout.secondError.uncertain && finalTimeout.socketCount === 1 && finalTimeout.dataWrites === 1, 'pending lock blocks a second send attempt after final response timeout')
  const finalClose = await run('final-close')
  check(finalClose.error instanceof ExternalMailError && finalClose.error.uncertain && finalClose.pending && finalClose.socketCount === 1, 'EOF without a final DATA reply remains uncertain and blocks a second provider call')
  const finalError = await run('final-error')
  check(finalError.error instanceof ExternalMailError && finalError.error.uncertain && finalError.pending, 'unknown socket error after DATA is uncertain and retains pending lock')
  const writeTimeout = await run('data-write-timeout')
  check(writeTimeout.error instanceof ExternalMailError && writeTimeout.error.uncertain && writeTimeout.pending && writeTimeout.elapsed === 25_000, 'DATA write callback timeout remains uncertain even if a final reply races in')
  check(writeTimeout.secondError instanceof ExternalMailError && writeTimeout.socketCount === 1 && writeTimeout.dataWrites === 1, 'DATA write timeout cannot cause an automatic retry')
  const ehloTimeout = await run('ehlo-timeout')
  check(ehloTimeout.error instanceof ExternalMailError && !ehloTimeout.error.uncertain && !ehloTimeout.pending && ehloTimeout.elapsed === 25_000, 'pre-DATA read timeout uses fixed 25 second deadline and releases pending lock')
  const multiline = await run('ehlo-multiline')
  check(multiline.error instanceof ExternalMailError && !multiline.error.uncertain && !multiline.pending && multiline.elapsed === 25_000, 'SMTP multiline read does not extend its absolute 25 second command deadline')
  const writeBeforeData = await run('pre-data-write-timeout')
  check(writeBeforeData.error instanceof ExternalMailError && !writeBeforeData.error.uncertain && !writeBeforeData.pending && writeBeforeData.elapsed === 25_000, 'pre-DATA write callback timeout is definitive and releases pending lock')
  check([finalTimeout, writeTimeout, ehloTimeout, multiline, writeBeforeData].every(result => result.pendingTimers === 0), 'timeout and uncertainty cases close sockets and release virtual timers')
  Script.exit({ passed: checks.length, checks, virtualTime: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realSmtpMessages: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'smtp_budget_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realSmtpMessages: 0 }))
