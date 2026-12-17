import { AbortController } from 'scripting'
import type { AbortSignal, ReadableStreamDefaultReader, RequestInit, Response } from 'scripting'
import { BIMI_DNS_ENDPOINT, BIMI_DNS_LIMIT, BIMI_SVG_LIMIT, publicBimiDomain, parseDnsAnswer, bimiRecordFromDns, bimiAddressesSafe, dnsTtl } from './mail-bimi-core'
import type { BimiResult, DnsAnswer } from './mail-bimi-core'
import { sanitizeBimiSvg } from './mail-bimi-svg'
export interface BimiIO { fetch: (url: string, init: RequestInit) => Promise<Response>; now: () => number }
export type BimiLease = { promise: Promise<BimiResult>; cancel: () => void }
function stopped(signal: AbortSignal) { if (signal.aborted) throw new Error('BIMI_CANCELLED') }
/** Bound decompressed bytes, MIME, redirects and the complete body read. No cookies,
 * Authorization, mail address, message ID, body, Referer or provider credentials. */
export async function readBimiText(io: BimiIO, url: string, limit: number, kind: 'dns' | 'svg', signal: AbortSignal): Promise<{ text: string; maxAge?: number }> {
  stopped(signal)
  const response = await io.fetch(url, { method: 'GET', headers: { Accept: kind === 'dns' ? 'application/dns-json' : 'image/svg+xml' }, handleRedirect: async () => null, timeout: 6, signal })
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    stopped(signal)
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (response.status !== 200 || response.url && response.url !== url || !(kind === 'dns' ? ['application/dns-json','application/json'].includes(mime) : mime === 'image/svg+xml')) throw new Error('BIMI_RESPONSE')
    const length = response.headers.get('content-length')
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit) || typeof response.expectedContentLength === 'number' && response.expectedContentLength > limit) throw new Error('BIMI_SIZE')
    reader = response.body.getReader()
    const chunks: Uint8Array[] = []; let size = 0
    while (true) {
      stopped(signal)
      const next = await reader.read()
      stopped(signal)
      if (next.done) break
      if (!(next.value instanceof Uint8Array) || (size += next.value.byteLength) > limit) throw new Error('BIMI_SIZE')
      chunks.push(next.value)
    }
    const bytes = new Uint8Array(size); let offset = 0
    for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength }
    const text = new TextDecoder().decode(bytes)
    if (text.includes('\ufffd')) throw new Error('BIMI_ENCODING')
    const policy = response.headers.get('cache-control') || '', age = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(policy)
    const maxAge = /(?:^|,)\s*(?:no-store|no-cache)\b/i.test(policy) ? 0 : age ? Math.min(86400,Number(age[1])) : undefined
    return { text, maxAge }
  } finally {
    // Also cancel a rejected status/MIME/length before its unconsumed body is buffered.
    try { await (reader || response.body.getReader()).cancel() } catch {}
  }
}
async function dns(io: BimiIO, question: string, type: number, signal: AbortSignal): Promise<DnsAnswer> {
  const url = `${BIMI_DNS_ENDPOINT}?name=${encodeURIComponent(question)}&type=${type}`
  return parseDnsAnswer(JSON.parse((await readBimiText(io,url,BIMI_DNS_LIMIT,'dns',signal)).text))
}
async function discover(io: BimiIO, domain: string, signal: AbortSignal): Promise<{ result: BimiResult; ttl: number }> {
  const empty = (status: BimiResult['status'], ttl = 300) => ({ result: { domain, status }, ttl })
  const question = `default._bimi.${domain}`
  const answer = await dns(io,question,16,signal)
  const found = bimiRecordFromDns(answer,question)
  if (!found.record) return empty(found.status === 'logo' ? 'invalid-record' : found.status)
  stopped(signal)
  const { logoUrl, authorityUrl } = found.record, host = new URL(logoUrl).hostname
  const addresses = await Promise.all([dns(io,host,1,signal),dns(io,host,28,signal)])
  if (!bimiAddressesSafe(addresses,host)) return empty('unsafe-host')
  stopped(signal)
  const response = await readBimiText(io,logoUrl,BIMI_SVG_LIMIT,'svg',signal)
  const svg = sanitizeBimiSvg(response.text)
  if (!svg) return empty('unsupported-logo')
  return { result: { domain, status: 'logo', svg, logoUrl, certificatePublished: !!authorityUrl }, ttl: Math.min(found.ttl,...addresses.map(dnsTtl),response.maxAge ?? 3600) }
}
type Job = { domain: string; users: number; epoch: number; controller: AbortController; promise: Promise<BimiResult>; resolve: (value: BimiResult) => void }
type Entry = { result: BimiResult; until: number; bytes: number }
/** Session-only LRU; deliberately no disk mail-domain history. At most two domains,
 * 24 queued domains, 96 entries / 2 MiB, plus positive/negative TTL and in-flight dedupe. */
export class BimiResolver {
  private cache = new Map<string,Entry>()
  private jobs = new Map<string,Job>()
  private queue: Job[] = []
  private active = 0
  private epoch = 0
  private cacheBytes = 0
  constructor(private readonly io: BimiIO) {}
  acquire(domain: string): BimiLease {
    const unavailable: BimiResult = { domain, status: 'unavailable' }
    if (publicBimiDomain(domain) !== domain || domain.length > 239) return { promise: Promise.resolve(unavailable), cancel: () => {} }
    const cached = this.cache.get(domain)
    if (cached && cached.until > this.io.now()) {
      this.cache.delete(domain); this.cache.set(domain,cached)
      return { promise: Promise.resolve(cached.result), cancel: () => {} }
    }
    if (cached) { this.cache.delete(domain); this.cacheBytes -= cached.bytes }
    let job = this.jobs.get(domain)
    if (!job) {
      if (this.jobs.size >= 26) return { promise: Promise.resolve(unavailable), cancel: () => {} }
      let resolve!: (value: BimiResult) => void
      const promise = new Promise<BimiResult>(done => { resolve = done })
      job = { domain, users: 0, epoch: this.epoch, controller: new AbortController(), promise, resolve }
      this.jobs.set(domain,job); this.queue.push(job)
    }
    const own = job; own.users++
    let released = false
    this.pump()
    return { promise: own.promise, cancel: () => {
      if (released) return
      released = true
      if (--own.users === 0) {
        own.controller.abort()
        if (this.jobs.get(domain) === own) this.jobs.delete(domain)
        const queued = this.queue.indexOf(own)
        if (queued >= 0) { this.queue.splice(queued,1); own.resolve({domain,status:'unavailable'}) }
        this.pump()
      }
    } }
  }
  cancelPending() {
    this.epoch++
    for (const job of this.jobs.values()) job.controller.abort()
    this.jobs.clear()
    for (const job of this.queue.splice(0)) job.resolve({domain:job.domain,status:'unavailable'})
  }
  clear() { this.cache.clear(); this.cacheBytes = 0; this.cancelPending() }
  private pump() {
    while (this.active < 2 && this.queue.length) {
      const job = this.queue.shift()!
      if (!job.users || job.epoch !== this.epoch || job.controller.signal.aborted) { job.resolve({domain:job.domain,status:'unavailable'}); continue }
      this.active++
      void this.run(job).finally(() => { this.active--; this.pump() })
    }
  }
  private async run(job: Job) {
    let result: BimiResult = { domain:job.domain, status:'unavailable' }, ttl = 60
    const timer = setTimeout(() => job.controller.abort(),20000)
    try {
      const found = await discover(this.io,job.domain,job.controller.signal)
      result = found.result; ttl = found.ttl
    } catch { /* fixed status only: do not log message domains, URLs or native errors */ }
    finally { clearTimeout(timer) }
    const current = job.users > 0 && job.epoch === this.epoch && !job.controller.signal.aborted
    // Timeout/cancellation never poison the cache or revive a disabled feature.
    if (!current) result = {domain:job.domain,status:'unavailable'}
    const frozen = Object.freeze(result)
    if (current && ttl > 0) this.store(job.domain,frozen,ttl)
    if (this.jobs.get(job.domain) === job) this.jobs.delete(job.domain)
    job.resolve(frozen)
  }
  private store(domain: string, result: BimiResult, ttl: number) {
    const bytes = (result.svg?.length || 0) * 2 + 4096
    this.cache.set(domain,{ result, until:this.io.now()+Math.min(86400,ttl)*1000, bytes }); this.cacheBytes += bytes
    while (this.cache.size > 96 || this.cacheBytes > 2*1024*1024) {
      const key = this.cache.keys().next().value as string
      this.cacheBytes -= this.cache.get(key)!.bytes; this.cache.delete(key)
    }
  }
}
