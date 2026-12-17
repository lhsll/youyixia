// Offline only: virtual time and injected sockets; no real mail, storage or timers.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter, __setImapTestHooks } from './external-imap'
import { ExternalMailError, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { FakeMailClock } from './qa-mail-clock'
import { MailTimeoutError } from './mail-network-retry'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
type Scenario = 'idle' | 'empty-data' | 'slow-lines' | 'slow-partial-line' | 'slow-literal' | 'literal-idle' | 'absolute' | 'absolute-literal' | 'write-callback-delay' | 'idle-edge' | 'just-before-idle' | 'just-before-absolute' | 'command-reset'
class FakeSocket {
  authorized = true
  destroyed = false
  destroyCalls = 0
  writes: string[] = []
  timeoutValues: number[] = []
  private listeners = new Map<string, Array<(...args: any[]) => void>>()
  private timers: Array<ReturnType<typeof setTimeout>> = []
  constructor(readonly clock: FakeMailClock, readonly scenario: Scenario) {}
  on(name: string, callback: (...args: any[]) => void) { const list = this.listeners.get(name) || []; list.push(callback); this.listeners.set(name, list); return this }
  emit(name: string, ...args: any[]) { for (const callback of [...(this.listeners.get(name) || [])]) callback(...args) }
  // Deliberately do not simulate native idle events: these tests isolate the application read budgets.
  setTimeout(ms: number, _callback?: () => void) { this.timeoutValues.push(ms); return this }
  defer(delay: number, callback: () => void) { this.timers.push(this.clock.setTimeout(() => { if (!this.destroyed) callback() }, delay)) }
  send(value: string) { if (!this.destroyed) this.emit('data', Buffer.from(value)) }
  start() { this.emit('secureConnect'); this.send('* OK offline budget fixture\r\n') }
  reply(tag: string) {
    const done = `${tag} OK examine\r\n`
    const uid = '* OK [UIDVALIDITY 5] fixture\r\n'
    if (this.scenario === 'idle') return
    if (this.scenario === 'empty-data') { for (let at = 5_000; at <= 30_000; at += 5_000) this.defer(at, () => this.send('')); return }
    if (this.scenario === 'write-callback-delay') { this.send(uid); this.defer(30_000, () => this.send(done)); return }
    if (this.scenario === 'idle-edge' || this.scenario === 'just-before-idle') { this.defer(this.scenario === 'idle-edge' ? 25_000 : 24_999, () => this.send(uid + done)); return }
    if (this.scenario === 'slow-partial-line') {
      this.send('* OK [UIDVALIDITY '); this.defer(20_000, () => this.send('5]')); this.defer(40_000, () => this.send(' fixture\r')); this.defer(60_000, () => this.send('\n' + done)); return
    }
    if (this.scenario === 'slow-literal' || this.scenario === 'literal-idle' || this.scenario === 'absolute-literal') {
      const count = this.scenario === 'absolute-literal' ? 7 : 4
      this.send(uid + `* OK {${count}}\r\n`)
      for (let i = 0; i < count; i++) this.defer((i + 1) * (this.scenario === 'literal-idle' ? 26_000 : 20_000), () => this.send('x' + (i === count - 1 ? '\r\n' + done : '')))
      return
    }
    this.send(uid)
    const finalAt = this.scenario === 'absolute' ? 140_000 : this.scenario === 'just-before-absolute' ? 119_999 : 80_000
    for (let at = 20_000; at < finalAt; at += 20_000) this.defer(at, () => this.send('* OK progress\r\n'))
    this.defer(finalAt, () => this.send(done))
  }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8'); this.writes.push(value)
    const tag = /^S\d+/.exec(value)?.[0] || 'S0000'
    if (/ EXAMINE /.test(value) && this.scenario === 'write-callback-delay') {
      this.defer(0, () => this.reply(tag)); this.defer(20_000, () => callback?.(null)); return true
    }
    this.defer(0, () => {
      callback?.(null)
      if (/ CAPABILITY\r\n$/.test(value)) this.send(`* CAPABILITY IMAP4rev1\r\n${tag} OK capability\r\n`)
      else if (/ LOGIN /.test(value)) {
        if (this.scenario === 'command-reset') {
          this.send('* OK login progress\r\n')
          for (const at of [20_000, 40_000, 60_000]) this.defer(at, () => this.send('* OK login progress\r\n'))
          this.defer(80_000, () => this.send(`${tag} OK login\r\n`))
        } else this.send(`${tag} OK login\r\n`)
      }
      else if (/ EXAMINE /.test(value)) this.reply(tag)
      else if (/ LIST /.test(value)) {
        this.send('* LIST (\\HasNoChildren) "/" "INBOX"\r\n')
        for (const at of [20_000, 40_000, 60_000]) this.defer(at, () => this.send('* OK next command progress\r\n'))
        this.defer(80_000, () => this.send(`${tag} OK list\r\n`))
      }
    }); return true
  }
  destroy() { this.destroyCalls++; if (!this.destroyed) { this.destroyed = true; for (const timer of this.timers) this.clock.clearTimeout(timer); this.emit('close') }; return this }
}
function session(): ProviderSession {
  return { account: validateAccount({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Offline only', readOnly: true, createdAt: 1 }), secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') } }
}
async function run(scenario: Scenario) {
  const clock = new FakeMailClock(); const sockets: FakeSocket[] = []; const current = session()
  const restore = __setImapTestHooks({ clock, tlsConnect: (() => { const socket = new FakeSocket(clock, scenario); sockets.push(socket); socket.defer(0, () => socket.start()); return socket }) as any })
  let settled = false; let success = false; let error: unknown; let elapsed = 0; let destroyCalls = 0
  try {
    const promise = imapAdapter.verify(current)
    void promise.then(() => { success = true; settled = true; elapsed = clock.now() }, caught => { error = caught; settled = true; elapsed = clock.now() })
    await clock.runUntil(() => settled, 200_000)
  } finally { destroyCalls = sockets[0]?.destroyCalls || 0; sockets.forEach(socket => socket.destroy()); current.secret = {}; restore() }
  return { success, error, elapsed, destroyCalls, socketCount: sockets.length, socket: sockets[0], pendingTimers: clock.pendingCount }
}
function timeout(result: Awaited<ReturnType<typeof run>>, at: number) { return !result.success && result.error instanceof ExternalMailError && result.error.code === 'network' && result.error.message.includes('操作超时') && result.elapsed === at }
async function main() {
  const idle = await run('idle')
  check(timeout(idle, 25_000), 'no incoming data times out at the unchanged 25 second IMAP idle budget')
  check(idle.error instanceof MailTimeoutError && idle.error.reason === 'READ_TIMEOUT' && idle.error.retryable, 'idle timeout exposes structured safe-read retry metadata')
  check(idle.socketCount === 1 && idle.destroyCalls > 0 && idle.pendingTimers === 0, 'idle read timeout is closed by adapter finally before cleanup without retry or leaked timers')
  check(timeout(await run('empty-data'), 25_000), 'zero-byte data events do not extend the idle budget')
  const lines = await run('slow-lines')
  check(lines.success && lines.elapsed === 80_000, 'continued incoming complete lines may take 80 seconds with no 25 second idle gap')
  const partial = await run('slow-partial-line')
  check(partial.success && partial.elapsed === 60_000, 'incoming partial-line bytes reset idle time before readLine can return')
  const literal = await run('slow-literal')
  check(literal.success && literal.elapsed === 80_000, 'readExact uses the same progress budget across several literal chunks')
  check(timeout(await run('literal-idle'), 25_000), 'readExact still fails at 25 seconds without actual payload progress')
  check(timeout(await run('write-callback-delay'), 25_000), 'starting readLine after a delayed write callback cannot restart time since the last data')
  const absolute = await run('absolute')
  check(timeout(absolute, 120_000), 'continuous complete-line progress cannot evade the 120 second absolute IMAP command cap')
  check(absolute.error instanceof MailTimeoutError && !absolute.error.retryable, 'absolute 120 second cap cannot trigger a fresh large-mail download')
  check(timeout(await run('absolute-literal'), 120_000), 'continuous literal-byte progress cannot evade the absolute cap')
  check(timeout(await run('idle-edge'), 25_000), 'data arriving exactly at an expired idle deadline cannot revive the command')
  const beforeIdle = await run('just-before-idle')
  check(beforeIdle.success && beforeIdle.elapsed === 24_999, 'response just before the idle boundary is accepted')
  const beforeAbsolute = await run('just-before-absolute')
  check(beforeAbsolute.success && beforeAbsolute.elapsed === 119_999, 'progressing response just before the absolute boundary is accepted')
  const reset = await run('command-reset')
  check(reset.success && reset.elapsed === 160_000, 'each IMAP command gets its own absolute cap instead of timing out an otherwise progressing connection at 120 seconds total')
  check(lines.socket.timeoutValues.length === 1 && lines.socket.timeoutValues[0] === 25_000, 'native socket timeout remains 25 seconds with no TLS security or timeout bypass')
  check([lines, partial, literal, beforeIdle, beforeAbsolute].every(result => result.destroyCalls === 1 && result.pendingTimers === 0), 'successful progress reads release their single socket and all virtual timers before cleanup')
  Script.exit({ passed: checks.length, checks, virtualTime: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_budget_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
