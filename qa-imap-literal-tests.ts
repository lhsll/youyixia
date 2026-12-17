// Offline only: synthetic byte transcripts, injected TLS, no native storage or network.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter, __setImapTestHooks } from './external-imap'
import { EXTERNAL_MAIL_LIMIT, ExternalMailError, ExternalMessage, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'

// Explicit ArrayBuffer-backed fixture packets avoid SDK Buffer/SharedArrayBuffer inference.
function literalBytes(value:string,_encoding?:string):Uint8Array {return new TextEncoder().encode(value)}
function joinBytes(parts:ArrayLike<number>[]):Uint8Array {const output=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));let offset=0;for(const part of parts){output.set(part,offset);offset+=part.length};return output}
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const MAX_REPLY = EXTERNAL_MAIL_LIMIT + 1024 * 1024
const MAX_LINE = 256 * 1024
const inbox = `imap:${Buffer.from('INBOX').toString('base64url')}`
type Scenario = 'fragmented-body' | 'truncated-body' | 'literal-exact' | 'literal-over' | 'literal-single-over' | 'literal-unsafe' | 'literal-zero' | 'reply-exact' | 'reply-over' | 'buffer-over' | 'line-exact' | 'line-over'
const raw = literalBytes('From: sender@example.net\r\nTo: fixture@example.com\r\nSubject: split literal\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nliteral split 你好\r\nS9999 OK is body, not a response\r\n', 'utf8')
class FakeSocket {
  authorized = true
  destroyed = false
  destroyCalls = 0
  writes: string[] = []
  replyBytes = 0
  largestPacket = 0
  literalBytesSent = 0
  private listeners = new Map<string, Array<(...args: any[]) => void>>()
  private timers: Array<ReturnType<typeof setTimeout>> = []
  constructor(readonly scenario: Scenario) {}
  on(name: string, callback: (...args: any[]) => void) { const list = this.listeners.get(name) || []; list.push(callback); this.listeners.set(name, list); return this }
  emit(name: string, ...args: any[]) { for (const callback of [...(this.listeners.get(name) || [])]) callback(...args) }
  setTimeout(_ms: number, _callback?: () => void) { return this }
  defer(callback: () => void) { this.timers.push(setTimeout(() => { if (!this.destroyed) callback() }, 0)) }
  start() { this.emit('secureConnect'); this.emit('data', literalBytes('* OK offline literal fixture\r\n')) }
  send(bytes: Uint8Array<ArrayBufferLike>, literal = false) {
    if (this.destroyed) return
    this.replyBytes += bytes.byteLength; this.largestPacket = Math.max(this.largestPacket, bytes.byteLength)
    if (literal) this.literalBytesSent += bytes.byteLength
    this.emit('data', bytes)
  }
  stream(parts: Array<{ bytes: Uint8Array<ArrayBufferLike>; literal?: boolean }>, done?: () => void) {
    let index = 0
    const next = () => {
      const part = parts[index++]
      if (!part) { done?.(); return }
      this.send(part.bytes, part.literal); this.defer(next)
    }
    next()
  }
  literalParts(length: number) {
    const block = new Uint8Array(64 * 1024).fill(120)
    const parts: Array<{ bytes: Uint8Array<ArrayBufferLike>; literal?: boolean }> = []
    for (let offset = 0; offset < length; offset += block.length) parts.push({ bytes: block.subarray(0, Math.min(block.length, length - offset)), literal: true })
    return parts
  }
  sizeReply(tag: string, total: number) {
    const first = literalBytes('* OK [UIDVALIDITY 5] fixture\r\n')
    const last = literalBytes(`${tag} OK examine\r\n`)
    const parts: Array<{bytes:Uint8Array<ArrayBufferLike>;literal?:boolean}> = [{ bytes: first }]
    let remaining = total - first.byteLength - last.byteLength
    while (remaining > 0) {
      let length = Math.min(128 * 1024, remaining)
      if (remaining > length && remaining - length < 7) length -= 7
      if (length < 7) throw new Error('invalid size fixture')
      parts.push({ bytes: literalBytes('* OK ' + 'x'.repeat(length - 7) + '\r\n') }); remaining -= length
    }
    parts.push({ bytes: last }); this.stream(parts)
  }
  examine(tag: string) {
    this.replyBytes = 0; this.largestPacket = 0
    if (this.scenario === 'reply-exact' || this.scenario === 'reply-over') { this.sizeReply(tag, MAX_REPLY + (this.scenario === 'reply-over' ? 1 : 0)); return }
    if (this.scenario === 'buffer-over') { this.send(new Uint8Array(MAX_REPLY + 1)); return }
    const prefix = literalBytes('* OK [UIDVALIDITY 5] fixture\r\n')
    const suffix = literalBytes(`\r\n${tag} OK examine\r\n`)
    if (this.scenario === 'literal-exact' || this.scenario === 'literal-over') {
      const half = EXTERNAL_MAIL_LIMIT / 2
      const second = half + (this.scenario === 'literal-over' ? 1 : 0)
      this.stream([{ bytes: prefix }, { bytes: literalBytes(`* OK {${half}}\r\n`) }, ...this.literalParts(half), { bytes: literalBytes(`\r\n* OK {${second}}\r\n`) }, ...this.literalParts(second), { bytes: suffix }]); return
    }
    if (this.scenario === 'literal-single-over' || this.scenario === 'literal-unsafe') {
      this.send(literalBytes(`* OK {${this.scenario === 'literal-unsafe' ? '9007199254740992' : EXTERNAL_MAIL_LIMIT + 1}}\r\n`)); return
    }
    if (this.scenario === 'literal-zero') { this.send(literalBytes(`* OK [UIDVALIDITY 5] {0}\r\n\r\n${tag} OK examine\r\n`)); return }
    if (this.scenario === 'line-exact' || this.scenario === 'line-over') {
      const length = MAX_LINE + (this.scenario === 'line-over' ? 1 : 0)
      const line = literalBytes('* OK ' + 'x'.repeat(length - 7) + '\r\n')
      this.stream([{ bytes: prefix }, { bytes: line.subarray(0, 17) }, { bytes: line.subarray(17, line.length - 1) }, { bytes: line.subarray(line.length - 1) }, { bytes: suffix }]); return
    }
    this.send(literalBytes(`* OK [UIDVALIDITY 5] fixture\r\n${tag} OK examine\r\n`))
  }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void) {
    const value = typeof input === 'string' ? input : Buffer.from(input).toString('utf8'); this.writes.push(value)
    this.defer(() => {
      callback?.(null)
      const tag = /^S\d+/.exec(value)?.[0] || 'S0000'
      if (/ CAPABILITY\r\n$/.test(value)) this.send(literalBytes(`* CAPABILITY IMAP4rev1\r\n${tag} OK capability\r\n`))
      else if (/ LOGIN /.test(value)) this.send(literalBytes(`${tag} OK login\r\n`))
      else if (/ EXAMINE /.test(value)) this.examine(tag)
      else if (/ UID FETCH /.test(value)) {
        const prefix = literalBytes(`* 1 FETCH (BODY[] {${raw.byteLength}}\r\n`)
        if (this.scenario === 'truncated-body') { this.stream([{ bytes: prefix }, { bytes: raw.subarray(0, raw.length - 1), literal: true }], () => { this.destroyed = true; this.emit('close') }); return }
        const parts: Array<{ bytes: Uint8Array<ArrayBufferLike>; literal?: boolean }> = Array.from(prefix, byte => ({ bytes: new Uint8Array([byte]) }))
        for (let i = 0; i < raw.byteLength - 1; i++) parts.push({ bytes: raw.subarray(i, i + 1), literal: true })
        // The final literal byte, UID/FLAGS and command completion share one packet.
        parts.push({ bytes: joinBytes([raw.subarray(raw.length - 1), literalBytes(` UID 2 FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 12:00:00 +0000")\r\n${tag} OK fetch\r\n`)]), literal: true })
        this.stream(parts)
      }
    }); return true
  }
  destroy() { this.destroyCalls++; if (!this.destroyed) { this.destroyed = true; for (const timer of this.timers) clearTimeout(timer); this.emit('close') }; return this }
}
function session(): ProviderSession {
  return { account: validateAccount({ id: 'a'.repeat(32), provider: 'gmail', address: 'fixture@example.com', name: 'Offline only', readOnly: true, createdAt: 1 }), secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') } }
}
async function run(scenario: Scenario) {
  const sockets: FakeSocket[] = []
  const restore = __setImapTestHooks({ tlsConnect: (() => { const socket = new FakeSocket(scenario); sockets.push(socket); socket.defer(() => socket.start()); return socket }) as any, sessionIdleMs: 0 })
  const current = session(); let error: unknown; let message: ExternalMessage | undefined; let success = false
  let timer: ReturnType<typeof setTimeout> | undefined; let destroyCalls = 0
  try {
    const action = scenario === 'fragmented-body' || scenario === 'truncated-body' ? imapAdapter.get(current, inbox, '5:2').then(value => { message = value }) : imapAdapter.verify(current)
    await Promise.race([action, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('fixture deadline')), 15_000) })]); success = true
  } catch (caught) { error = caught }
  finally { if (timer !== undefined) clearTimeout(timer); destroyCalls = sockets[0]?.destroyCalls || 0; sockets.forEach(socket => socket.destroy()); current.secret = {}; restore() }
  return { success, error, message, socket: sockets[0], socketCount: sockets.length, destroyCalls }
}
function tooLarge(result: Awaited<ReturnType<typeof run>>) { return !result.success && result.error instanceof ExternalMailError && result.error.code === 'too-large' }
async function main() {
  const split = await run('fragmented-body')
  check(split.success && split.message?.bodyText?.includes('literal split 你好') && split.message.bodyText.includes('S9999 OK is body, not a response'), 'readExact reassembles one-byte chunks and split UTF-8 without treating body lines as IMAP replies')
  check(split.message?.id === '5:2' && split.message.isRead && split.message.subject === 'split literal', 'readExact consumes exactly the declared literal and leaves shared-packet UID FLAGS and completion intact')
  check(split.socketCount === 1 && split.destroyCalls === 1, 'fragmented successful get closes once before harness cleanup')
  const truncated = await run('truncated-body')
  check(!truncated.success && truncated.error instanceof ExternalMailError && truncated.error.code === 'network' && !truncated.message, 'EOF before the literal count rejects rather than parsing or returning a truncated body')
  check(truncated.destroyCalls > 0 && truncated.socketCount === 1, 'truncated literal closes without reconnect or retry')
  const exactLiteral = await run('literal-exact')
  check(exactLiteral.success && exactLiteral.socket.literalBytesSent === EXTERNAL_MAIL_LIMIT && exactLiteral.socket.largestPacket <= 64 * 1024, 'two fragmented literals at the exact combined 8 MiB limit succeed')
  const overLiteral = await run('literal-over')
  check(tooLarge(overLiteral) && overLiteral.socket.literalBytesSent === EXTERNAL_MAIL_LIMIT / 2, 'combined literal count over 8 MiB rejects before reading the second payload')
  const singleOver = await run('literal-single-over')
  check(tooLarge(singleOver) && singleOver.socket.literalBytesSent === 0, 'single literal above 8 MiB rejects before any literal bytes arrive')
  check(tooLarge(await run('literal-unsafe')), 'unsafe-integer literal declaration is rejected before allocation')
  check((await run('literal-zero')).success, 'zero-length literal does not wait for a nonexistent payload or consume the next record')
  const exactReply = await run('reply-exact')
  check(exactReply.success && exactReply.socket.replyBytes === MAX_REPLY && exactReply.socket.largestPacket <= 128 * 1024, 'streamed total response at exact MAX_REPLY succeeds after incremental consumption')
  const overReply = await run('reply-over')
  check(tooLarge(overReply) && overReply.socket.replyBytes === MAX_REPLY + 1 && overReply.socket.largestPacket <= 128 * 1024, 'cumulative MAX_REPLY plus one rejects even though each incoming packet is small and previously consumed')
  check(overReply.destroyCalls > 0 && overReply.socketCount === 1, 'cumulative response rejection closes before cleanup with no retry')
  check(tooLarge(await run('buffer-over')), 'single incoming buffer above MAX_REPLY fails closed')
  check((await run('line-exact')).success, 'protocol line including CRLF at exact 256 KiB succeeds across packets')
  check(tooLarge(await run('line-over')), 'protocol line one byte above 256 KiB rejects across packets')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_literal_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
