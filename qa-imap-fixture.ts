// Offline-only IMAP fixture: virtual clock, injected TLS, no storage or network.
import { Buffer } from 'node:buffer'
import { __setImapTestHooks } from './external-imap'
import { FakeMailClock } from './qa-mail-clock'

export function encode(value: string): Uint8Array { return new TextEncoder().encode(value) }
export function joinBytes(parts: ArrayLike<number>[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { output.set(part, offset); offset += part.length }
  return output
}
export interface FixtureCommand { tag: string; name: string; args: string; line: string }
export type FixtureHandler = (command: FixtureCommand, socket: FixtureSocket) => void | Promise<void>
export class FixtureSocket {
  authorized = true
  destroyed = false
  destroyCalls = 0
  writes: string[] = []
  timeoutValues: number[] = []
  private listeners = new Map<string, Array<(...args: any[]) => void>>()
  private timers: Array<ReturnType<typeof setTimeout>> = []
  constructor(readonly clock: FakeMailClock, readonly handler: FixtureHandler) {}
  on(name: string, callback: (...args: any[]) => void) { const list = this.listeners.get(name) || []; list.push(callback); this.listeners.set(name, list); return this }
  emit(name: string, ...args: any[]) { for (const callback of [...(this.listeners.get(name) || [])]) callback(...args) }
  setTimeout(ms: number, _callback?: () => void) { this.timeoutValues.push(ms); return this }
  later(delay: number, callback: () => void) { this.timers.push(this.clock.setTimeout(() => { if (!this.destroyed) callback() }, delay)) }
  start(greeting = '* OK offline fixture\r\n') { this.emit('secureConnect'); this.send(greeting) }
  send(value: string | Uint8Array) { if (!this.destroyed) this.emit('data', typeof value === 'string' ? Buffer.from(value) : value) }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8')
    this.writes.push(value)
    this.later(0, () => {
      callback?.(null)
      const match = /^(S\d+) ([A-Z]+)(?: ([^\r\n]*))?\r\n$/.exec(value)
      if (!match) return
      try { void this.handler({ tag: match[1], name: match[2], args: match[3] || '', line: value }, this) } catch { this.emit('error', new Error('fixture_handler')) }
    })
    return true
  }
  destroy() { this.destroyCalls++; if (!this.destroyed) { this.destroyed = true; for (const timer of this.timers) this.clock.clearTimeout(timer); this.emit('close') }; return this }
}
export class ImapFixture {
  readonly clock = new FakeMailClock()
  readonly sockets: FixtureSocket[] = []
  private restore: () => void
  constructor(handler: FixtureHandler, options: { sessionIdleMs?: number } = {}) {
    this.restore = __setImapTestHooks({
      clock: this.clock,
      sessionIdleMs: options.sessionIdleMs,
      tlsConnect: (() => {
        const socket = new FixtureSocket(this.clock, handler)
        this.sockets.push(socket)
        socket.later(0, () => socket.start())
        return socket
      }) as any,
    })
  }
  async settle<T>(promise: Promise<T>, limit = 240_000): Promise<{ result?: T; error?: unknown; settled: boolean }> {
    let settled = false; let result: T | undefined; let error: unknown
    void promise.then(value => { result = value; settled = true }, caught => { error = caught; settled = true })
    await this.clock.runUntil(() => settled, limit)
    return { result, error, settled }
  }
  advance(ms: number) { return this.clock.advance(ms) }
  close() { this.restore() }
}
