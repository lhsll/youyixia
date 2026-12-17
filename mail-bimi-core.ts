// Pure BIMI discovery, NOT message authentication. Never trust BIMI-Location or
// Authentication-Results from a raw message; no authenticated badge is produced.
export const BIMI_DNS_ENDPOINT = 'https://cloudflare-dns.com/dns-query'
export const BIMI_SVG_LIMIT = 64 * 1024
export const BIMI_DNS_LIMIT = 32 * 1024
export type BimiStatus = 'logo' | 'no-logo' | 'not-found' | 'invalid-record' | 'unsupported-logo' | 'unsafe-host' | 'unavailable'
export type BimiResult = { domain: string; status: BimiStatus; svg?: string; logoUrl?: string; certificatePublished?: boolean }
export type BimiRecord = { logoUrl: string; authorityUrl?: string }
export type DnsRecord = { type: number; name: string; data: string; TTL: number }
export type DnsAnswer = { status: number; records: DnsRecord[] }

/** ASCII/punycode public DNS names only. No IP literals, private suffixes or URL syntax. */
export function publicBimiDomain(value: string): string | null {
  if (typeof value !== 'string' || value.length > 253 || value !== value.trim() || /[^a-zA-Z0-9.-]/.test(value)) return null
  const domain = value.toLowerCase(), labels = domain.split('.')
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null
  if (!/^[a-z][a-z0-9-]*[a-z0-9]$/.test(labels[labels.length - 1])) return null
  if (/\.(?:local|localhost|internal|invalid|test|example|onion|home|lan|arpa|intranet)$/.test(domain)) return null
  return domain
}
export function bimiSenderDomain(address: string): string | null {
  if (typeof address !== 'string' || address.length > 320) return null
  const match = /^([^\s@<>,;:\\"]{1,64})@([^\s@<>]+)$/.exec(address.trim())
  const domain = match ? publicBimiDomain(match[2]) : null
  // The default._bimi. prefix must fit into a DNS name. Do not guess a parent domain.
  return domain && domain.length <= 239 ? domain : null
}
export function bimiLogoUrl(value: string): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value) || !/^https:\/\//i.test(value)) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !publicBimiDomain(url.hostname)) return null
    // Native URL implementations can preserve host case; canonicalize it explicitly.
    return `https://${publicBimiDomain(url.hostname)}${url.pathname || '/'}${url.search}`
  } catch { return null }
}
/** DoH JSON encodes TXT RR character strings as adjacent, quoted chunks. */
export function decodeDnsTxt(value: string): string | null {
  if (typeof value !== 'string' || value.length > 8192) return null
  value = value.replace(/^[ \t]+|[ \t]+$/g, '')
  if (!value.startsWith('"')) return /[\u0000-\u001f\u007f]/.test(value) ? null : value
  let out = '', i = 0, chunks = 0
  while (i < value.length) {
    while (value[i] === ' ' || value[i] === '\t') i++
    if (i === value.length) break
    if (value[i++] !== '"' || ++chunks > 64) return null
    let closed = false
    while (i < value.length) {
      let ch = value[i++]
      if (ch === '"') { closed = true; break }
      if (ch === '\\') {
        if (i >= value.length) return null
        if (/\d/.test(value[i])) {
          const digits = value.slice(i, i + 3)
          if (!/^\d{3}$/.test(digits) || Number(digits) > 255) return null
          ch = String.fromCharCode(Number(digits)); i += 3
        } else ch = value[i++]
      }
      if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126) return null
      out += ch
    }
    if (!closed || (i < value.length && !/[ \t]/.test(value[i]))) return null
  }
  return chunks ? out : null
}
export function parseBimiRecord(value: string): BimiRecord | null {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null
  const parts = value.split(';'), tags = new Map<string, string>()
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].trim() && i === parts.length - 1) continue
    const match = /^\s*([a-zA-Z][a-zA-Z0-9]*)\s*=\s*([^;]*?)\s*$/.exec(parts[i])
    if (!match || tags.has(match[1].toLowerCase())) return null
    const key = match[1].toLowerCase()
    if (i === 0 && (key !== 'v' || match[2] !== 'BIMI1')) return null
    tags.set(key, match[2])
  }
  if (tags.get('v') !== 'BIMI1') return null
  const location = tags.get('l') || ''
  const logoUrl = location ? bimiLogoUrl(location) : ''
  if (location && !logoUrl) return null
  const authority = tags.get('a') || ''
  const authorityUrl = authority ? bimiLogoUrl(authority) : undefined
  if (authority && !authorityUrl) return null
  return { logoUrl: logoUrl || '', authorityUrl: authorityUrl || undefined }
}
function dnsName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.endsWith('.') ? value.slice(0, -1) : value
  return name.length <= 253 && /^[a-zA-Z0-9_.-]+$/.test(name) ? name.toLowerCase() : null
}
export function parseDnsAnswer(value: unknown): DnsAnswer {
  const item = value as any
  if (!item || !Number.isInteger(item.Status) || ![0, 3].includes(item.Status) || (item.TC !== undefined && item.TC !== false) || (item.Answer !== undefined && !Array.isArray(item.Answer)) || (item.Answer?.length || 0) > 96) throw new Error('BIMI_DNS')
  const records: DnsRecord[] = (item.Answer || []).map((row: any) => {
    const name = dnsName(row?.name)
    if (!name || !Number.isInteger(row.type) || typeof row.data !== 'string' || row.data.length > 8192 || !Number.isFinite(row.TTL) || row.TTL < 0) throw new Error('BIMI_DNS')
    return { name, type: row.type, data: row.data, TTL: Math.min(86400, Math.floor(row.TTL)) }
  })
  return { status: item.Status, records }
}
/** Only accept terminal RRs from a single, bounded CNAME chain rooted at our question. */
export function dnsTerminal(answer: DnsAnswer, question: string, type: number): DnsRecord[] {
  let name = dnsName(question)
  if (!name || answer.status !== 0) return []
  const seen = new Set<string>()
  for (let i = 0; i < 6; i++) {
    if (seen.has(name)) throw new Error('BIMI_CNAME')
    seen.add(name)
    const aliases = answer.records.filter(row => row.name === name && row.type === 5)
    const rows = answer.records.filter(row => row.name === name && row.type === type)
    if (aliases.length > 1 || (aliases.length && rows.length)) throw new Error('BIMI_CNAME')
    if (!aliases.length) return rows
    name = dnsName(aliases[0].data)
    if (!name) throw new Error('BIMI_CNAME')
  }
  throw new Error('BIMI_CNAME')
}
export function dnsTtl(answer: DnsAnswer): number {
  // CNAME TTL also bounds a resolved record's lifetime. Zero means no positive cache.
  return answer.records.length ? Math.min(...answer.records.map(row => row.TTL)) : 300
}
export function bimiRecordFromDns(answer: DnsAnswer, question: string): { record?: BimiRecord; status: 'not-found' | 'invalid-record' | 'no-logo' | 'logo'; ttl: number } {
  const txt = dnsTerminal(answer, question, 16).map(row => decodeDnsTxt(row.data))
  const candidates = txt.filter(value => value !== null && /^\s*[vV]\s*=\s*BIMI1(?:\s*;|\s*$)/.test(value!)) as string[]
  if (txt.some(value => value === null)) return { status: 'invalid-record', ttl: 300 }
  if (!candidates.length) return { status: 'not-found', ttl: 300 }
  const record = candidates.length === 1 ? parseBimiRecord(candidates[0]) : null
  return !record ? { status: 'invalid-record', ttl: 300 } : record.logoUrl ? { record, status: 'logo', ttl: dnsTtl(answer) } : { status: 'no-logo', ttl: dnsTtl(answer) }
}
/** Preflight all published A/AAAA addresses; lexical host checks alone are insufficient. */
export function publicBimiAddress(value: string): boolean {
  if (typeof value !== 'string' || value !== value.trim() || /[\s\u0000-\u001f\u007f]/.test(value)) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const p = value.split('.').map(Number)
    if (p.some(x => x < 0 || x > 255) || value.split('.').some(x => x.length > 1 && x[0] === '0')) return false
    const [a,b,c] = p
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113))
  }
  if (!/^[0-9a-f:]+$/i.test(value) || !value.includes(':') || (value.match(/::/g)?.length || 0) > 1) return false
  const chunks = value.toLowerCase().split('::'), left = chunks[0] ? chunks[0].split(':') : [], right = chunks[1] ? chunks[1].split(':') : []
  if ([...left,...right].some(x => !/^[0-9a-f]{1,4}$/.test(x))) return false
  if (chunks.length === 1 ? left.length !== 8 : left.length + right.length >= 8) return false
  const words = [...left, ...Array(chunks.length === 2 ? 8 - left.length - right.length : 0).fill('0'), ...right].map(x => parseInt(x,16))
  // Only globally allocated unicast; reject transition/tunnel and documentation ranges.
  return (words[0] & 0xe000) === 0x2000 && !(words[0] === 0x2001 && (words[1] < 0x200 || words[1] === 0xdb8)) && words[0] !== 0x2002 && words[0] !== 0x3fff
}
export function bimiAddressesSafe(answers: DnsAnswer[], host: string): boolean {
  if (answers.length !== 2 || answers.some(answer => answer.status !== 0)) return false
  const records = answers.flatMap((answer,i) => dnsTerminal(answer, host, i === 0 ? 1 : 28))
  return records.length > 0 && records.length <= 32 && records.every(row => publicBimiAddress(row.data))
}
