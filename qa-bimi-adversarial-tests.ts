// Offline adversarial suite for mail-bimi-core.ts / mail-bimi-svg.ts.
// Pure functions only: no fetch, Keychain, Storage, persistent cache or native UI.
// BIMI discovery is a domain-published logo, NOT message authentication. The model
// deliberately has no "verified"/"authenticated" flag; certificatePublished (service)
// only means an a= URL was declared, never that a VMC/CMC chain was checked.
import { Script } from 'scripting'
import {
  publicBimiDomain,
  bimiSenderDomain,
  bimiLogoUrl,
  decodeDnsTxt,
  parseBimiRecord,
  parseDnsAnswer,
  dnsTerminal,
  dnsTtl,
  bimiRecordFromDns,
  publicBimiAddress,
  bimiAddressesSafe,
} from './mail-bimi-core'
import type { DnsAnswer, DnsRecord } from './mail-bimi-core'
import { sanitizeBimiSvg } from './mail-bimi-svg'

const checks: string[] = []
const gaps: string[] = []

function check(value: unknown, label: string): void {
  if (!value) throw new Error('failed: ' + label)
  checks.push(label)
}
function equal(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  checks.push(label)
}
function throws(action: () => unknown, label: string): void {
  try { action() } catch { checks.push(label); return }
  throw new Error('expected throw: ' + label)
}
// A gap is a correctness/compatibility issue, not a broken security invariant.
// It is reported separately so the rest of the adversarial suite still runs.
function gap(label: string, desired: boolean): void {
  if (!desired) gaps.push(label)
}
function rec(name: string, type: number, data: string, ttl = 300): DnsRecord {
  return { name, type, data, TTL: ttl }
}
function ans(status: number, records: DnsRecord[] = []): DnsAnswer {
  return { status, records }
}

const Q = 'default._bimi.example.com'
const LOGO = 'https://cdn.example.com/logo.svg'
const RECORD = `v=BIMI1; l=${LOGO}`
const TXT = `"${RECORD}"`

function main(): void {
  /* ------------------------------------------------------------------ */
  /* 1. Domain gate: ASCII/punycode public names only                    */
  /* ------------------------------------------------------------------ */
  equal(publicBimiDomain('example.com'), 'example.com', 'domain: basic')
  equal(publicBimiDomain('Example.COM'), 'example.com', 'domain: normalized to lowercase')
  equal(publicBimiDomain('sub.example.co.uk'), 'sub.example.co.uk', 'domain: multi-label')
  equal(publicBimiDomain('xn--80ak6aa92e.com'), 'xn--80ak6aa92e.com', 'domain: punycode accepted')
  equal(publicBimiDomain('a'.repeat(63) + '.com'), 'a'.repeat(63) + '.com', 'domain: 63-byte label accepted')
  equal(publicBimiDomain('a'.repeat(64) + '.com'), null, 'domain: 64-byte label rejected')
  const l63 = 'a'.repeat(63)
  const domain253 = `${l63}.${l63}.${l63}.${'b'.repeat(61)}`
  const domain254 = `${l63}.${l63}.${l63}.${'b'.repeat(62)}`
  equal(publicBimiDomain(domain253), domain253, 'domain: 253 chars accepted')
  equal(publicBimiDomain(domain254), null, 'domain: 254 chars rejected')
  equal(publicBimiDomain('  example.com'), null, 'domain: leading space rejected')
  equal(publicBimiDomain('example.com '), null, 'domain: trailing space rejected')
  equal(publicBimiDomain('example.com.'), null, 'domain: trailing root dot rejected')
  equal(publicBimiDomain('example.com..'), null, 'domain: double trailing dot rejected')
  equal(publicBimiDomain(''), null, 'domain: empty rejected')
  equal(publicBimiDomain('a'), null, 'domain: single label rejected')
  equal(publicBimiDomain('.a.com'), null, 'domain: empty first label rejected')
  equal(publicBimiDomain('a..com'), null, 'domain: empty inner label rejected')
  equal(publicBimiDomain('a_b.com'), null, 'domain: underscore rejected')
  equal(publicBimiDomain('-a.com'), null, 'domain: leading hyphen rejected')
  equal(publicBimiDomain('a-.com'), null, 'domain: trailing hyphen rejected')
  equal(publicBimiDomain('a.b'), null, 'domain: one-char TLD rejected')
  equal(publicBimiDomain('a.1com'), null, 'domain: numeric-leading TLD rejected')
  equal(publicBimiDomain('a.com-'), null, 'domain: hyphen-final TLD rejected')
  equal(publicBimiDomain('https://example.com'), null, 'domain: URL syntax rejected')
  equal(publicBimiDomain('example.com/path'), null, 'domain: path syntax rejected')
  equal(publicBimiDomain('example.com:443'), null, 'domain: port syntax rejected')
  equal(publicBimiDomain('user@example.com'), null, 'domain: address syntax rejected')
  equal(publicBimiDomain('a b.com'), null, 'domain: space rejected')
  equal(publicBimiDomain('例子.com'), null, 'domain: raw Unicode rejected')
  equal(publicBimiDomain('1.2.3.4'), null, 'domain: IPv4 literal rejected')
  equal(publicBimiDomain('127.0.0.1'), null, 'domain: loopback literal rejected')
  equal(publicBimiDomain('a.local'), null, 'domain: .local rejected')
  equal(publicBimiDomain('a.localhost'), null, 'domain: .localhost rejected')
  equal(publicBimiDomain('a.internal'), null, 'domain: .internal rejected')
  equal(publicBimiDomain('a.invalid'), null, 'domain: .invalid rejected')
  equal(publicBimiDomain('a.test'), null, 'domain: .test rejected')
  equal(publicBimiDomain('a.example'), null, 'domain: .example rejected')
  equal(publicBimiDomain('a.onion'), null, 'domain: .onion rejected')
  equal(publicBimiDomain('a.home'), null, 'domain: .home rejected')
  equal(publicBimiDomain('a.lan'), null, 'domain: .lan rejected')
  equal(publicBimiDomain('a.arpa'), null, 'domain: .arpa rejected')
  equal(publicBimiDomain('a.intranet'), null, 'domain: .intranet rejected')
  equal(publicBimiDomain('a.home.arpa'), null, 'domain: .home.arpa rejected via .arpa')
  equal(publicBimiDomain('a.local.evil.com'), 'a.local.evil.com', 'domain: blocked suffix only applies at the end')
  equal(publicBimiDomain('a.example.com'), 'a.example.com', 'domain: example.com is not the reserved .example suffix')
  equal(publicBimiDomain('a.test.com'), 'a.test.com', 'domain: .test.com is a normal public name')

  /* ------------------------------------------------------------------ */
  /* 2. Sender extraction: exact domain, no guessing or display names    */
  /* ------------------------------------------------------------------ */
  equal(bimiSenderDomain('user@example.com'), 'example.com', 'sender: plain address')
  equal(bimiSenderDomain('USER@EXAMPLE.COM'), 'example.com', 'sender: domain lowercased')
  equal(bimiSenderDomain(' user@example.com '), 'example.com', 'sender: surrounding whitespace trimmed')
  equal(bimiSenderDomain('user@sub.example.com'), 'sub.example.com', 'sender: subdomain kept exactly')
  equal(bimiSenderDomain('User <user@example.com>'), null, 'sender: display name rejected')
  equal(bimiSenderDomain('<user@example.com>'), null, 'sender: angle brackets rejected')
  equal(bimiSenderDomain('user@example.com (comment)'), null, 'sender: trailing comment rejected')
  equal(bimiSenderDomain('user@@example.com'), null, 'sender: double @ rejected')
  equal(bimiSenderDomain('@example.com'), null, 'sender: empty local part rejected')
  equal(bimiSenderDomain('user@'), null, 'sender: empty domain rejected')
  equal(bimiSenderDomain('user@example.com.'), null, 'sender: trailing dot rejected')
  equal(bimiSenderDomain('user@localhost'), null, 'sender: localhost rejected')
  equal(bimiSenderDomain('user@foo.local'), null, 'sender: .local rejected')
  equal(bimiSenderDomain('user@[192.0.2.1]'), null, 'sender: address literal rejected')
  equal(bimiSenderDomain('user@例子.com'), null, 'sender: raw Unicode domain rejected')
  equal(bimiSenderDomain('user@example.com:25'), null, 'sender: port rejected')
  equal(bimiSenderDomain('user@example.com\nBcc: evil@example.net'), null, 'sender: injected header rejected')
  equal(bimiSenderDomain('a'.repeat(64) + '@example.com'), 'example.com', 'sender: 64-char local part accepted')
  equal(bimiSenderDomain('a'.repeat(65) + '@example.com'), null, 'sender: 65-char local part rejected')
  const domain239 = `${l63}.${l63}.${l63}.${'b'.repeat(47)}`
  const domain240 = `${l63}.${l63}.${l63}.${'b'.repeat(48)}`
  equal(domain239.length, 239, 'sender: fixture is 239 chars')
  equal(bimiSenderDomain(`u@${domain239}`), domain239, 'sender: 239-char domain fits default._bimi prefix')
  equal(bimiSenderDomain(`u@${domain240}`), null, 'sender: 240-char domain cannot fit DNS name')
  equal(bimiSenderDomain('u@' + 'a'.repeat(320)), null, 'sender: overlong address rejected')

  /* ------------------------------------------------------------------ */
  /* 3. Logo URL: HTTPS, public host, no credentials/port/fragment       */
  /* ------------------------------------------------------------------ */
  equal(bimiLogoUrl(LOGO), LOGO, 'logo: plain HTTPS URL')
  equal(bimiLogoUrl('HTTPS://cdn.example.com/Logo.SVG'), 'https://cdn.example.com/Logo.SVG', 'logo: scheme normalized, path case kept')
  const upperHost = bimiLogoUrl('HTTPS://CDN.EXAMPLE.COM/Logo.SVG')
  equal(upperHost, 'https://cdn.example.com/Logo.SVG', 'logo: uppercase host canonicalized to lowercase')
  equal(bimiLogoUrl('https://cdn.example.com/logo.svg?v=1'), 'https://cdn.example.com/logo.svg?v=1', 'logo: query allowed')
  equal(bimiLogoUrl('https://cdn.example.com:443/logo.svg'), 'https://cdn.example.com/logo.svg', 'logo: default port normalized away')
  equal(bimiLogoUrl('https://cdn.example.com'), 'https://cdn.example.com/', 'logo: bare host normalized with root path')
  equal(bimiLogoUrl('https://cdn.example.com:8443/logo.svg'), null, 'logo: non-default port rejected')
  equal(bimiLogoUrl('http://cdn.example.com/logo.svg'), null, 'logo: HTTP rejected')
  equal(bimiLogoUrl('ftp://cdn.example.com/logo.svg'), null, 'logo: non-HTTPS scheme rejected')
  equal(bimiLogoUrl('//cdn.example.com/logo.svg'), null, 'logo: protocol-relative rejected')
  equal(bimiLogoUrl('cdn.example.com/logo.svg'), null, 'logo: relative rejected')
  equal(bimiLogoUrl('https://user:pass@cdn.example.com/logo.svg'), null, 'logo: userinfo rejected')
  equal(bimiLogoUrl('https://user@cdn.example.com/logo.svg'), null, 'logo: username rejected')
  equal(bimiLogoUrl('https://cdn.example.com/logo.svg#frag'), null, 'logo: fragment rejected')
  equal(bimiLogoUrl('https://cdn.example.com/logo.svg?next=#x'), null, 'logo: fragment in query rejected')
  equal(bimiLogoUrl('https://cdn.example.com\\@evil.com/logo.svg'), null, 'logo: backslash authority confusion rejected')
  equal(bimiLogoUrl('https://evil.com@cdn.example.com/logo.svg'), null, 'logo: @ in URL rejected')
  equal(bimiLogoUrl('https://127.0.0.1/logo.svg'), null, 'logo: IPv4 literal rejected')
  equal(bimiLogoUrl('https://[::1]/logo.svg'), null, 'logo: IPv6 literal rejected')
  equal(bimiLogoUrl('https://169.254.169.254/logo.svg'), null, 'logo: link-local literal rejected')
  equal(bimiLogoUrl('https://localhost/logo.svg'), null, 'logo: localhost rejected')
  equal(bimiLogoUrl('https://foo.local/logo.svg'), null, 'logo: .local host rejected')
  equal(bimiLogoUrl('https://cdn.example.com./logo.svg'), null, 'logo: trailing root dot rejected')
  equal(bimiLogoUrl('https://cdn.example.com/lo go.svg'), null, 'logo: space rejected')
  equal(bimiLogoUrl('https://cdn.example.com/lo\tgo.svg'), null, 'logo: tab rejected')
  equal(bimiLogoUrl('https://cdn.example.com/lo\u0000go.svg'), null, 'logo: NUL rejected')
  equal(bimiLogoUrl(''), null, 'logo: empty rejected')
  equal(bimiLogoUrl(null as unknown as string), null, 'logo: non-string rejected')
  const prefix = 'https://cdn.example.com/'
  equal(bimiLogoUrl(prefix + 'a'.repeat(2048 - prefix.length)), prefix + 'a'.repeat(2048 - prefix.length), 'logo: 2048 chars accepted')
  equal(bimiLogoUrl(prefix + 'a'.repeat(2049 - prefix.length)), null, 'logo: 2049 chars rejected')

  /* ------------------------------------------------------------------ */
  /* 4. TXT decoding: quoted chunks, escapes, bounded output             */
  /* ------------------------------------------------------------------ */
  equal(decodeDnsTxt(TXT), RECORD, 'txt: quoted record decoded')
  equal(decodeDnsTxt('"v=BIMI1; " "l=https://cdn.example.com/logo.svg"'), RECORD, 'txt: adjacent chunks concatenated')
  equal(decodeDnsTxt('plain'), 'plain', 'txt: unquoted passthrough')
  equal(decodeDnsTxt('""'), '', 'txt: empty quoted chunk')
  equal(decodeDnsTxt('"a" '), 'a', 'txt: trailing whitespace ignored')
  equal(decodeDnsTxt('"a"  "b"'), 'ab', 'txt: whitespace between chunks ignored')
  equal(decodeDnsTxt('"a""b"'), null, 'txt: chunks without separator rejected')
  equal(decodeDnsTxt('"a'), null, 'txt: unclosed chunk rejected')
  equal(decodeDnsTxt('"a" x'), null, 'txt: trailing junk rejected')
  equal(decodeDnsTxt('"a\\065b"'), 'aAb', 'txt: decimal escape decoded')
  equal(decodeDnsTxt('"a\\032b"'), 'a b', 'txt: escaped space decoded')
  equal(decodeDnsTxt('"a\\126b"'), 'a~b', 'txt: 126 boundary decoded')
  equal(decodeDnsTxt('"a\\127b"'), null, 'txt: DEL escape rejected')
  equal(decodeDnsTxt('"a\\256b"'), null, 'txt: escape above 255 rejected')
  equal(decodeDnsTxt('"a\\25"'), null, 'txt: short decimal escape rejected')
  equal(decodeDnsTxt('"a\\"'), null, 'txt: dangling backslash rejected')
  equal(decodeDnsTxt('"a\\"b"'), 'a"b', 'txt: escaped quote decoded')
  equal(decodeDnsTxt('"a\nb"'), null, 'txt: raw newline in chunk rejected')
  equal(decodeDnsTxt('a\nb'), null, 'txt: control char in unquoted text rejected')
  equal(decodeDnsTxt('"a\\000b"'), null, 'txt: escaped NUL rejected')
  equal(decodeDnsTxt('x'.repeat(8193)), null, 'txt: overlong input rejected')
  equal(decodeDnsTxt(null as unknown as string), null, 'txt: non-string rejected')
  equal(decodeDnsTxt(Array(64).fill('"a"').join(' ')), 'a'.repeat(64), 'txt: 64 chunks accepted')
  equal(decodeDnsTxt(Array(65).fill('"a"').join(' ')), null, 'txt: 65 chunks rejected')
  equal(decodeDnsTxt(' "a"'), 'a', 'TXT leading whitespace normalized')

  /* ------------------------------------------------------------------ */
  /* 5. BIMI record parser: first tag, exact version, one l=, safe URLs  */
  /* ------------------------------------------------------------------ */
  equal(parseBimiRecord(RECORD)?.logoUrl, LOGO, 'record: minimal valid record')
  equal(parseBimiRecord('v=BIMI1;l=https://cdn.example.com/logo.svg')?.logoUrl, LOGO, 'record: no spaces around semicolon')
  equal(parseBimiRecord(' v = BIMI1 ; l = https://cdn.example.com/logo.svg ')?.logoUrl, LOGO, 'record: whitespace around tags normalized')
  equal(parseBimiRecord(RECORD + ';')?.logoUrl, LOGO, 'record: trailing empty tag ignored')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/logo.svg; x=any')?.logoUrl, LOGO, 'record: unknown tag ignored')
  equal(parseBimiRecord('V=BIMI1; L=https://cdn.example.com/logo.svg')?.logoUrl, LOGO, 'record: tag names case-insensitive')
  equal(parseBimiRecord('v=BIMI1;; l=https://cdn.example.com/logo.svg'), null, 'record: empty middle tag rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; l=https://cdn.example.com/b.svg'), null, 'record: duplicate l rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; v=BIMI1'), null, 'record: duplicate v rejected')
  equal(parseBimiRecord('l=https://cdn.example.com/a.svg; v=BIMI1'), null, 'record: v must be first')
  equal(parseBimiRecord('v=BIMI2; l=https://cdn.example.com/a.svg'), null, 'record: wrong version rejected')
  equal(parseBimiRecord('v=bimi1; l=https://cdn.example.com/a.svg'), null, 'record: version value case-sensitive')
  equal(parseBimiRecord('v=BIMI1')?.logoUrl, '', 'record: absent l means no published logo')
  equal(parseBimiRecord('v=BIMI1; l=')?.logoUrl, '', 'record: empty l is valid no-logo opt-out')
  equal(parseBimiRecord('v=BIMI1; l=http://cdn.example.com/a.svg'), null, 'record: HTTP l rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://foo.local/a.svg'), null, 'record: private l rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; a=http://cdn.example.com/cert.pem'), null, 'record: HTTP authority rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; a=not-a-url'), null, 'record: invalid authority rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; a=https://cdn.example.com/cert.pem')?.authorityUrl, 'https://cdn.example.com/cert.pem', 'record: authority URL parsed as URL only')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; a=')?.authorityUrl, undefined, 'record: empty authority treated as absent')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg; a=https://cdn.example.com/cert.pem; a='), null, 'record: duplicate authority rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg\u0001'), null, 'record: control char rejected')
  equal(parseBimiRecord('v=BIMI1; l=https://cdn.example.com/a.svg' + ' '.repeat(4097)), null, 'record: overlong record rejected')
  const recordModel = parseBimiRecord(RECORD)!
  check(!Object.keys(recordModel).some(key => /verified|authenticated|trusted/i.test(key)), 'record: no verification flag in the data model')

  /* ------------------------------------------------------------------ */
  /* 6. DoH JSON: status/TC/answer bounds, TTL normalization             */
  /* ------------------------------------------------------------------ */
  const parsedAnswer = parseDnsAnswer({
    Status: 0,
    Answer: [{ name: 'Default._BIMI.Example.COM.', type: 16, data: TXT, TTL: 123.9 }],
  } as unknown as object)
  equal(parsedAnswer.status, 0, 'dns: NOERROR accepted')
  equal(parsedAnswer.records[0].name, 'default._bimi.example.com', 'dns: name lowercased and root dot removed')
  equal(parsedAnswer.records[0].TTL, 123, 'dns: fractional TTL floored')
  equal(parseDnsAnswer({ Status: 3 } as unknown as object).records.length, 0, 'dns: NXDOMAIN accepted with no answers')
  throws(() => parseDnsAnswer({ Status: 2 } as unknown as object), 'dns: SERVFAIL rejected')
  throws(() => parseDnsAnswer({ Status: 5 } as unknown as object), 'dns: REFUSED rejected')
  throws(() => parseDnsAnswer({ Status: 0, TC: true } as unknown as object), 'dns: truncated response rejected')
  const numericTcAccepted = (() => { try { parseDnsAnswer({ Status: 0, TC: 1, Answer: [] } as unknown as object); return true } catch { return false } })()
  check(!numericTcAccepted, 'numeric TC rejected as malformed/truncated')
  throws(() => parseDnsAnswer({ Status: 0, Answer: null } as unknown as object), 'dns: null Answer rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: {} } as unknown as object), 'dns: non-array Answer rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [null] } as unknown as object), 'dns: null answer row rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: TXT, TTL: -1 }] } as unknown as object), 'dns: negative TTL rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: TXT, TTL: NaN }] } as unknown as object), 'dns: NaN TTL rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: TXT, TTL: Infinity }] } as unknown as object), 'dns: infinite TTL rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: TXT, TTL: '300' }] } as unknown as object), 'dns: string TTL rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: '16', data: TXT, TTL: 300 }] } as unknown as object), 'dns: string type rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: 123, TTL: 300 }] } as unknown as object), 'dns: non-string data rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: 'x'.repeat(8193), TTL: 300 }] } as unknown as object), 'dns: overlong data rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: 'a b.com', type: 16, data: TXT, TTL: 300 }] } as unknown as object), 'dns: invalid name rejected')
  throws(() => parseDnsAnswer({ Status: 0, Answer: [{ name: 'a'.repeat(254), type: 16, data: TXT, TTL: 300 }] } as unknown as object), 'dns: overlong name rejected')
  const clamped = parseDnsAnswer({ Status: 0, Answer: [{ name: Q, type: 16, data: TXT, TTL: 1e9 }] } as unknown as object)
  equal(clamped.records[0].TTL, 86400, 'dns: TTL clamped to one day')
  const maxAnswers = Array.from({ length: 96 }, (_, i) => ({ name: `a${i}.example.com`, type: 16, data: TXT, TTL: 300 }))
  equal(parseDnsAnswer({ Status: 0, Answer: maxAnswers } as unknown as object).records.length, 96, 'dns: 96 answers accepted')
  throws(() => parseDnsAnswer({ Status: 0, Answer: maxAnswers.concat([{ name: 'overflow.example.com', type: 16, data: TXT, TTL: 300 }]) } as unknown as object), 'dns: 97 answers rejected')

  /* ------------------------------------------------------------------ */
  /* 7. CNAME chase: bounded, single chain, no alias/terminal confusion  */
  /* ------------------------------------------------------------------ */
  const direct = ans(0, [rec(Q, 16, TXT)])
  equal(dnsTerminal(direct, Q, 16).length, 1, 'cname: direct TXT')
  equal(dnsTerminal(direct, Q, 1).length, 0, 'cname: other RR type ignored')
  equal(dnsTerminal(ans(0, [rec('other.example.com', 16, TXT)]), Q, 16).length, 0, 'cname: unrelated name ignored')
  equal(dnsTerminal(ans(3, [rec(Q, 16, TXT)]), Q, 16).length, 0, 'cname: NXDOMAIN never yields records')
  equal(dnsTerminal(ans(0, []), Q, 16).length, 0, 'cname: empty answer')
  equal(dnsTerminal(direct, 'bad name', 16).length, 0, 'cname: invalid question yields nothing')
  equal(dnsTerminal(direct, Q.toUpperCase() + '.', 16).length, 1, 'cname: case/trailing dot normalized')
  const chain4 = ans(0, [
    rec(Q, 5, 'a1.example.net.'),
    rec('a1.example.net', 5, 'a2.example.net'),
    rec('a2.example.net', 5, 'a3.example.net'),
    rec('a3.example.net', 5, 'a4.example.net'),
    rec('a4.example.net', 16, TXT, 60),
  ])
  equal(dnsTerminal(chain4, Q, 16).length, 1, 'cname: four-hop chain accepted')
  const chain6 = ans(0, [
    rec(Q, 5, 'a1.example.net'),
    rec('a1.example.net', 5, 'a2.example.net'),
    rec('a2.example.net', 5, 'a3.example.net'),
    rec('a3.example.net', 5, 'a4.example.net'),
    rec('a4.example.net', 5, 'a5.example.net'),
    rec('a5.example.net', 5, 'a6.example.net'),
    rec('a6.example.net', 16, TXT),
  ])
  throws(() => dnsTerminal(chain6, Q, 16), 'cname: six-hop chain rejected')
  throws(() => dnsTerminal(ans(0, [rec(Q, 5, Q), rec(Q, 16, TXT)]), Q, 16), 'cname: self-cycle rejected')
  throws(() => dnsTerminal(ans(0, [
    rec(Q, 5, 'a.example.net'),
    rec('a.example.net', 5, Q),
  ]), Q, 16), 'cname: two-node cycle rejected')
  throws(() => dnsTerminal(ans(0, [
    rec(Q, 5, 'a.example.net'),
    rec(Q, 5, 'b.example.net'),
  ]), Q, 16), 'cname: multiple aliases rejected')
  throws(() => dnsTerminal(ans(0, [
    rec(Q, 5, 'a.example.net'),
    rec(Q, 16, TXT),
  ]), Q, 16), 'cname: alias plus terminal at same name rejected')
  throws(() => dnsTerminal(ans(0, [rec(Q, 5, 'bad name')]), Q, 16), 'cname: invalid alias target rejected')
  throws(() => dnsTerminal(ans(0, [rec(Q, 5, '')]), Q, 16), 'cname: empty alias target rejected')
  const dangling = ans(0, [rec(Q, 5, 'a.example.net')])
  equal(dnsTerminal(dangling, Q, 16).length, 0, 'cname: dangling alias yields no terminal records')
  equal(dnsTtl(ans(0, [])), 300, 'ttl: empty answer default')
  equal(dnsTtl(ans(0, [rec(Q, 5, 'a.example.net', 60), rec('a.example.net', 16, TXT, 600)])), 60, 'ttl: CNAME bounds lifetime')
  equal(dnsTtl(ans(0, [rec(Q, 16, TXT, 0)])), 0, 'ttl: zero means no positive cache')

  /* ------------------------------------------------------------------ */
  /* 8. Record from DNS: one candidate, exact v, fail closed             */
  /* ------------------------------------------------------------------ */
  const found = bimiRecordFromDns(direct, Q)
  equal(found.status, 'logo', 'record-dns: valid TXT becomes logo')
  equal(found.record?.logoUrl, LOGO, 'record-dns: logo URL extracted')
  equal(found.ttl, 300, 'record-dns: TTL propagated')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, `"v=BIMI1; l=${LOGO}"`), rec(Q, 16, '"v=DMARC1; p=none"')]), Q).status, 'logo', 'record-dns: unrelated TXT ignored')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, `"v=BIMI1; l=${LOGO}"`), rec(Q, 16, `"v=BIMI1; l=${LOGO}"`)]), Q).status, 'invalid-record', 'record-dns: two BIMI candidates rejected')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, '"hello"')]), Q).status, 'not-found', 'record-dns: non-BIMI TXT is not found')
  equal(bimiRecordFromDns(ans(0, []), Q).status, 'not-found', 'record-dns: no TXT is not found')
  equal(bimiRecordFromDns(ans(3, []), Q).status, 'not-found', 'record-dns: NXDOMAIN is not found')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, '"v=BIMI1"')]), Q).status, 'no-logo', 'record-dns: missing l does not publish a logo')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, '"v=BIMI1; l=http://cdn.example.com/a.svg"')]), Q).status, 'invalid-record', 'record-dns: unsafe logo URL is invalid')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, '"v=BIMI1; l=https://cdn.example.com/a.svg\u0001"')]), Q).status, 'invalid-record', 'record-dns: undecodable TXT is invalid')
  equal(bimiRecordFromDns(chain4, Q).status, 'logo', 'record-dns: CNAME chain resolved')
  equal(bimiRecordFromDns(chain4, Q).ttl, 60, 'record-dns: CNAME TTL propagated')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, `"v=BIMI1; l=${LOGO}"`, 0)]), Q).ttl, 0, 'record-dns: zero TTL propagated')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, `"v=BIMI1; " "l=${LOGO}"`)]), Q).status, 'logo', 'record-dns: chunked TXT resolved')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, `"V=BIMI1; l=${LOGO}"`)]), Q).status, 'logo', 'uppercase V tag recognized')
  equal(bimiRecordFromDns(ans(0, [rec(Q, 16, '"v=BIMI1; a=https://cdn.example.com/cert.pem"')]), Q).status, 'no-logo', 'authority-only record is no-logo, not invalid')

  /* ------------------------------------------------------------------ */
  /* 9. IPv4 preflight: no private, loopback, link-local, special-use    */
  /* ------------------------------------------------------------------ */
  const ipv4Allowed = [
    '8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1',
    '100.63.255.255', '100.128.0.1', '192.0.1.1', '192.88.98.1', '198.20.0.1',
    '203.0.112.255', '203.0.114.1',
  ]
  for (const ip of ipv4Allowed) check(publicBimiAddress(ip), 'ipv4 allowed: ' + ip)
  const ipv4Blocked = [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '127.0.0.1', '127.255.255.255',
    '169.254.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '100.64.0.1', '100.127.255.255', '192.0.0.8', '192.0.0.9',
    '192.0.0.255', '192.0.2.1', '192.88.99.0', '192.88.99.1', '192.88.99.255',
    '198.18.0.0', '198.19.255.255', '198.51.100.1', '203.0.113.0', '203.0.113.255',
    '224.0.0.1', '239.255.255.255', '255.255.255.255',
  ]
  for (const ip of ipv4Blocked) check(!publicBimiAddress(ip), 'ipv4 blocked: ' + ip)
  for (const ip of ['010.0.0.1', '1.2.3.04', '0.0.0.00', '256.0.0.1', '999.1.1.1']) check(!publicBimiAddress(ip), 'ipv4 malformed/leading zero blocked: ' + ip)
  for (const ip of ['1.2.3', '1.2.3.4.5', '1.2.3.4.', '1.2.3.4/24', '1.2.3.4:80', ' 1.2.3.4', '1.2.3.4 ', '+1.2.3.4', '1.2.3.4\u0000']) check(!publicBimiAddress(ip), 'ipv4 syntax blocked: ' + JSON.stringify(ip))

  /* ------------------------------------------------------------------ */
  /* 10. IPv6 preflight: global unicast only, no transition/documentation */
  /* ------------------------------------------------------------------ */
  const ipv6Allowed = [
    '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:80b::200e',
    '2001:200::1', '2001:4860:4860:0:0:0:0:8888', '2001:4860:4860::',
    '2606:4700:4700::1111'.toUpperCase(),
  ]
  for (const ip of ipv6Allowed) check(publicBimiAddress(ip), 'ipv6 allowed: ' + ip)
  const ipv6Blocked = [
    '2001:db8::1', '2001:0db8:0:0:0:0:0:1', '2001:0::1', '2001:2::1',
    '2001:10::1', '2001:20::1', '2002::1', '3fff::1', 'fc00::1', 'fd00:ec2::254',
    'fe80::1', '::1', '::', 'ff02::1', '64:ff9b::1', '::ffff:192.168.1.1',
    '2001:4860:4860::8888::', '2001:4860:4860:0:0:0:0', '2001:4860:4860:0:0:0:0:0:0',
    '2001:4860:4860::8888%en0', 'g::1', '2001:4860:4860::88888',
    '2001:4860:4860::8888:', ':2001:4860:4860::8888', '2001:4860:4860:1:2:3:4',
    ' 2001:4860:4860::8888', '2001:4860:4860::8888 ',
  ]
  for (const ip of ipv6Blocked) check(!publicBimiAddress(ip), 'ipv6 blocked: ' + ip)

  /* ------------------------------------------------------------------ */
  /* 11. Address-set gate: exactly A+AAAA, both NOERROR, bounded, public */
  /* ------------------------------------------------------------------ */
  const host = 'cdn.example.com'
  const aOk = ans(0, [rec(host, 1, '93.184.216.34')])
  const aaaaOk = ans(0, [rec(host, 28, '2606:4700:4700::1111')])
  check(bimiAddressesSafe([aOk, aaaaOk], host), 'addresses: public A+AAAA accepted')
  check(bimiAddressesSafe([aOk, ans(0, [])], host), 'addresses: IPv4-only host accepted')
  check(bimiAddressesSafe([ans(0, []), aaaaOk], host), 'addresses: IPv6-only host accepted')
  check(!bimiAddressesSafe([aOk], host), 'addresses: missing AAAA answer rejected')
  check(!bimiAddressesSafe([aOk, aaaaOk, ans(0, [])], host), 'addresses: extra answer rejected')
  check(!bimiAddressesSafe([ans(3, []), aaaaOk], host), 'addresses: NXDOMAIN A rejected')
  check(!bimiAddressesSafe([aOk, ans(3, [])], host), 'addresses: NXDOMAIN AAAA rejected')
  check(!bimiAddressesSafe([ans(0, [rec(host, 1, '192.168.1.1')]), aaaaOk], host), 'addresses: private A rejected')
  check(!bimiAddressesSafe([aOk, ans(0, [rec(host, 28, 'fd00::1')])], host), 'addresses: private AAAA rejected')
  check(!bimiAddressesSafe([ans(0, [rec(host, 1, '8.8.8.8'), rec(host, 1, '10.0.0.1')]), aaaaOk], host), 'addresses: one private among public rejected')
  check(!bimiAddressesSafe([ans(0, []), ans(0, [])], host), 'addresses: no addresses rejected')
  const a32 = ans(0, Array.from({ length: 32 }, (_, i) => rec(host, 1, `8.8.8.${i + 1}`)))
  check(bimiAddressesSafe([a32, ans(0, [])], host), 'addresses: 32 A records accepted')
  const a33 = ans(0, Array.from({ length: 33 }, (_, i) => rec(host, 1, `8.8.8.${(i % 250) + 1}`)))
  check(!bimiAddressesSafe([a33, ans(0, [])], host), 'addresses: 33 A records rejected')
  const aCname = ans(0, [rec(host, 5, 'edge.example.net'), rec('edge.example.net', 1, '8.8.8.8')])
  check(bimiAddressesSafe([aCname, aaaaOk], host), 'addresses: CNAME chain accepted')
  throws(() => bimiAddressesSafe([ans(0, [rec(host, 5, host)]), aaaaOk], host), 'addresses: CNAME cycle rejected')

  /* ------------------------------------------------------------------ */
  /* 12. SVG: exact Tiny PS root and inert reconstruction                */
  /* ------------------------------------------------------------------ */
  const ROOT = 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 128 128"'
  const RECT = '<rect x="0" y="0" width="128" height="128" fill="#fff"/>'
  const doc = (inner: string, root = ROOT): string => `<svg ${root}>${inner}</svg>`
  const base = sanitizeBimiSvg(doc(RECT))
  check(base !== null, 'svg: minimal tiny-ps logo accepted')
  check(base!.startsWith('<svg ') && base!.endsWith('</svg>'), 'svg: output is a single reconstructed root')
  check(base!.includes('width="128"') && base!.includes('height="128"'), 'svg: output size forced to 128')
  check(base!.includes('viewBox="0 0 128 128"'), 'svg: viewBox preserved')
  check(!base!.includes('style=') && !base!.includes('href=') && !/<script/i.test(base!), 'svg: output has no style/href/script')
  check(!/\son[a-z]+\s*=/i.test(base!), 'svg: output has no event handler')
  check(!/<\/?(?:script|style|image|use|a|foreignObject|text)\b/i.test(base!), 'svg: no non-geometry content tags in output')

  const overridden = sanitizeBimiSvg(doc(RECT, ROOT + ' width="999" height="999"'))
  check(overridden !== null && overridden.includes('width="128"') && !overridden.includes('999'), 'svg: root width/height cannot override 128')

  const withDeclaration = sanitizeBimiSvg('<?xml version="1.0" encoding="UTF-8" standalone="no"?>' + doc(RECT))
  check(withDeclaration !== null, 'svg: XML declaration accepted')
  check(sanitizeBimiSvg('<?xml version="1.1" encoding="utf-8"?>' + doc(RECT)) !== null, 'svg: declaration 1.1/lowercase encoding accepted')
  check(sanitizeBimiSvg('\ufeff' + doc(RECT)) !== null, 'svg: leading BOM accepted')
  check(sanitizeBimiSvg('<?xml version="2.0"?>' + doc(RECT)) === null, 'svg: unsupported XML version rejected')
  check(sanitizeBimiSvg('<?xml version="1.0" encoding="UTF-16"?>' + doc(RECT)) === null, 'svg: non-UTF-8 declaration rejected')
  check(sanitizeBimiSvg('<?xml version="1.0"' + doc(RECT)) === null, 'svg: malformed declaration rejected')
  check(sanitizeBimiSvg('<?xml-stylesheet href="x"?>' + doc(RECT)) === null, 'svg: processing instruction rejected')
  check(sanitizeBimiSvg('<!DOCTYPE svg>' + doc(RECT)) === null, 'svg: DOCTYPE rejected')
  check(sanitizeBimiSvg('<!ENTITY x "y">' + doc(RECT)) === null, 'svg: ENTITY rejected')
  check(sanitizeBimiSvg('<!-- <!DOCTYPE svg> -->' + doc(RECT)) === null, 'svg: DOCTYPE hidden in comment rejected')
  check(sanitizeBimiSvg('<!-- note -->' + doc(RECT)) !== null, 'svg: ordinary comment stripped')
  check(sanitizeBimiSvg(doc(RECT) + '<!-- note -->') !== null, 'svg: trailing comment stripped')
  check(sanitizeBimiSvg(doc('<![CDATA[x]]>' + RECT)) === null, 'svg: CDATA rejected')
  check(sanitizeBimiSvg(doc('<script>alert(1)</script>' + RECT)) === null, 'svg: script rejected')
  check(sanitizeBimiSvg(doc('<style>rect{fill:red}</style>' + RECT)) === null, 'svg: style element rejected')
  check(sanitizeBimiSvg(doc('<image href="https://evil.example/x.png"/>' + RECT)) === null, 'svg: image rejected')
  check(sanitizeBimiSvg(doc('<use href="#x"/>' + RECT)) === null, 'svg: use rejected')
  check(sanitizeBimiSvg(doc('<a href="https://evil.example/">x</a>' + RECT)) === null, 'svg: link rejected')
  check(sanitizeBimiSvg(doc('<foreignObject><div/></foreignObject>' + RECT)) === null, 'svg: foreignObject rejected')
  check(sanitizeBimiSvg(doc('<text>hello</text>' + RECT)) === null, 'svg: text rejected')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" onload="alert(1)"/>')) === null, 'svg: event attribute rejected')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" href="https://evil"/>')) === null, 'svg: href attribute rejected')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="red" style="stroke:blue"/>')) !== null, 'svg: style merged into allowlisted attribute')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="&#x72;ed"/>')) === null, 'svg: entity in attribute rejected')

  const wrongXmlns = sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/1999/xhtml" version="1.2" baseProfile="tiny-ps" viewBox="0 0 128 128"'))
  equal(wrongXmlns, null, 'svg: wrong namespace rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" viewBox="0 0 128 128"')), null, 'svg: missing baseProfile rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.1" baseProfile="tiny-ps" viewBox="0 0 128 128"')), null, 'svg: wrong version rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 128 64"')), null, 'svg: non-square viewBox rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 128"')), null, 'svg: 3-number viewBox rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 0 0"')), null, 'svg: zero viewBox rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 -1 -1"')), null, 'svg: negative viewBox rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 128px 128px"')), null, 'svg: units in viewBox rejected')
  equal(sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100% 100%"')), null, 'svg: percent viewBox rejected')
  const normalizedViewBox = sanitizeBimiSvg(doc(RECT, 'xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 1e2 1e2"'))
  check(normalizedViewBox !== null && normalizedViewBox.includes('viewBox="0 0 100 100"'), 'svg: numeric viewBox normalized')

  const rootXlink = ROOT + ' xmlns:xlink="http://www.w3.org/1999/xlink"'
  const xlinkOut = sanitizeBimiSvg(doc(RECT, rootXlink))
  check(xlinkOut !== null && !xlinkOut.includes('xlink'), 'svg: xlink namespace dropped')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" xlink:href="https://evil"/>', rootXlink)), null, 'svg: xlink:href rejected even when namespace declared')
  equal(sanitizeBimiSvg(doc(RECT, ROOT + ' xmlns:xlink="http://evil.example/xlink"')), null, 'svg: wrong xlink namespace rejected')
  equal(sanitizeBimiSvg(doc('<rect xmlns="http://www.w3.org/2000/svg" width="128" height="128"/>')), null, 'svg: nested namespace declaration rejected')

  equal(sanitizeBimiSvg(doc(RECT) + '<svg ' + ROOT + '>' + RECT + '</svg>'), null, 'svg: second root rejected')
  equal(sanitizeBimiSvg(doc('<svg ' + ROOT + '>' + RECT + '</svg>')), null, 'svg: nested svg rejected')
  equal(sanitizeBimiSvg('<g>' + RECT + '</g>'), null, 'svg: root must be svg')
  equal(sanitizeBimiSvg(RECT), null, 'svg: rootless shape rejected')
  equal(sanitizeBimiSvg('text' + doc(RECT)), null, 'svg: text before root rejected')
  equal(sanitizeBimiSvg(doc(RECT) + 'junk'), null, 'svg: text after root rejected')
  equal(sanitizeBimiSvg(doc(RECT).slice(0, -6)), null, 'svg: unclosed root rejected')
  equal(sanitizeBimiSvg(doc(RECT).replace('</svg>', '</g>')), null, 'svg: mismatched close rejected')
  equal(sanitizeBimiSvg(doc(RECT) + '</svg>'), null, 'svg: extra close rejected')
  equal(sanitizeBimiSvg(doc('<desc><g/></desc>' + RECT)), null, 'svg: element inside desc rejected')

  const titleOut = sanitizeBimiSvg(doc('<title>a & b &lt; c "q"</title>' + RECT))
  check(titleOut !== null && titleOut.includes('a &amp; b &amp;lt; c &quot;q&quot;'), 'svg: title text escaped, not parsed as markup')
  check(sanitizeBimiSvg(doc('<title>a\nb</title>' + RECT)) !== null, 'svg: whitespace text in title accepted')
  check(sanitizeBimiSvg(doc('\u0001' + RECT)) === null, 'svg: C0 control rejected')
  check(sanitizeBimiSvg(doc('\u007f' + RECT)) === null, 'svg: DEL rejected')
  check(sanitizeBimiSvg(doc('\ufffd' + RECT)) === null, 'svg: replacement char rejected')
  equal(sanitizeBimiSvg(''), null, 'svg: empty rejected')
  equal(sanitizeBimiSvg('   '), null, 'svg: whitespace-only rejected')
  equal(sanitizeBimiSvg(null as unknown as string), null, 'svg: non-string rejected')

  /* ------------------------------------------------------------------ */
  /* 13. SVG attribute allowlist and reference integrity                */
  /* ------------------------------------------------------------------ */
  const grad = '<defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>' + '<rect width="128" height="128" fill="url(#g)"/>'
  check(sanitizeBimiSvg(doc(grad)) !== null, 'svg: gradient reference accepted')
  const radial = '<defs><radialGradient id="r" gradientUnits="userSpaceOnUse" spreadMethod="pad"><stop offset="50%" stop-color="red"/></radialGradient></defs>' + '<circle cx="64" cy="64" r="60" fill="url(#r)"/>'
  check(sanitizeBimiSvg(doc(radial)) !== null, 'svg: radial gradient accepted')
  const clip = '<defs><clipPath id="c" clipPathUnits="userSpaceOnUse"><rect width="64" height="64"/></clipPath></defs>' + '<rect width="128" height="128" fill="#fff" clip-path="url(#c)"/>'
  check(sanitizeBimiSvg(doc(clip)) !== null, 'svg: clipPath reference accepted')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="url(#missing)"/>')), null, 'svg: missing reference rejected')
  equal(sanitizeBimiSvg(doc('<path id="p" d="M0 0L1 1"/><rect width="128" height="128" fill="url(#p)"/>')), null, 'svg: fill cannot reference a shape id')
  equal(sanitizeBimiSvg(doc('<defs><clipPath id="c"><rect width="1" height="1" clip-path="url(#c)"/></clipPath></defs><rect width="128" height="128" clip-path="url(#c)"/>')), null, 'svg: clipPath self/nested clip rejected')
  equal(sanitizeBimiSvg(doc('<defs><linearGradient id="g"><stop offset="0" stop-color="url(#g2)"/></linearGradient></defs><rect width="128" height="128" fill="url(#g)"/>')), null, 'svg: gradient cannot paint-reference')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="url(#g"/>')), null, 'svg: malformed url() rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="URL(#g)"/>')), null, 'svg: uppercase URL() rejected')
  equal(sanitizeBimiSvg(doc('<defs><clipPath id="c"><rect width="1" height="1"/></clipPath></defs><rect width="128" height="128" fill="url(#c)"/>')), null, 'svg: fill cannot reference a clipPath id')
  equal(sanitizeBimiSvg(doc(grad.replace('fill="url(#g)"', 'clip-path="url(#g)"'))), null, 'svg: clip-path cannot reference a gradient id')

  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="red" fill="blue"/>')), null, 'svg: duplicate attribute rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" class="x"/>')), null, 'svg: unknown attribute rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill="red" style="fill:blue"/>')), null, 'svg: style/attribute duplicate rejected')
  equal(sanitizeBimiSvg(doc('<rect id="a" width="128" height="128"/><circle id="a" cx="1" cy="1" r="1"/>')), null, 'svg: duplicate id rejected')
  equal(sanitizeBimiSvg(doc('<rect id="1bad" width="128" height="128"/>')), null, 'svg: invalid id rejected')
  equal(sanitizeBimiSvg(doc('<rect id="a b" width="128" height="128"/>')), null, 'svg: id with space rejected')
  check(sanitizeBimiSvg(doc('<rect id="__proto__" width="128" height="128"/>')) !== null, 'svg: prototype-looking id stays an inert map key')

  const styleOk = sanitizeBimiSvg(doc('<rect width="128" height="128" style="fill:red;stroke:blue;stroke-width:2"/>'))
  check(styleOk !== null && !styleOk.includes('style=') && styleOk.includes('fill="red"'), 'svg: style split into validated attributes')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" style="fill : red"/>')) !== null, 'svg: whitespace around style colon accepted')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" style="fill:red;fill:blue"/>')), null, 'svg: duplicate style property rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" style="FILL:red"/>')), null, 'svg: uppercase style property rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" style="behavior:url(#x)"/>')), null, 'svg: non-presentation style property rejected')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" style="fill:red:blue"/>')), null, 'svg: colon in style value rejected')

  for (const paint of ['none', 'transparent', 'currentColor', '#abc', '#abcd', '#aabbccdd', 'red', 'rgb(0,0,0)', 'rgba(0,0,0,0.5)', 'rgb(0 0 0)']) {
    check(sanitizeBimiSvg(doc(`<rect width="128" height="128" fill="${paint}"/>`)) !== null, 'svg paint allowed: ' + paint)
  }
  for (const paint of ['#123456789', 'rgb(0 0 0 / 50%)', 'hsl(0,0%,0%)', 'url(#g) red', 'not a color']) {
    check(sanitizeBimiSvg(doc(`<rect width="128" height="128" fill="${paint}"/>`)) === null, 'svg paint rejected: ' + paint)
  }

  for (const attrs of ['width="100"', 'width="100%"', 'width="1e3"', 'x="-5"', 'r="10"']) {
    check(sanitizeBimiSvg(doc(`<rect ${attrs} height="128" fill="#000"/>`)) !== null, 'svg geometry allowed: ' + attrs)
  }
  for (const attrs of ['width="NaN"', 'width="1,2"', 'width="1 2"', 'width="1e999"', 'width="100001"']) {
    check(sanitizeBimiSvg(doc(`<rect ${attrs} height="128" fill="#000"/>`)) === null, 'svg geometry rejected: ' + attrs)
  }

  for (const value of ['0.5', '0', '1', '1e-1']) check(sanitizeBimiSvg(doc(`<rect width="128" height="128" opacity="${value}"/>`)) !== null, 'svg opacity allowed: ' + value)
  for (const value of ['-0.1', '1.1', '50%', '0.5 0.5', 'NaN']) check(sanitizeBimiSvg(doc(`<rect width="128" height="128" opacity="${value}"/>`)) === null, 'svg opacity rejected: ' + value)
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" fill-rule="evenodd"/>')) !== null, 'svg fill-rule allowed')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" fill-rule="bad"/>')), null, 'svg fill-rule rejected')
  for (const value of ['butt', 'round', 'square']) check(sanitizeBimiSvg(doc(`<rect width="128" height="128" stroke-linecap="${value}"/>`)) !== null, 'svg linecap allowed: ' + value)
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" stroke-linecap="bad"/>')), null, 'svg linecap rejected')
  for (const value of ['miter', 'round', 'bevel']) check(sanitizeBimiSvg(doc(`<rect width="128" height="128" stroke-linejoin="${value}"/>`)) !== null, 'svg linejoin allowed: ' + value)
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" stroke-linejoin="bad"/>')), null, 'svg linejoin rejected')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" stroke-dasharray="none"/>')) !== null, 'svg dasharray none allowed')
  check(sanitizeBimiSvg(doc('<rect width="128" height="128" stroke-dasharray="1 2"/>')) !== null, 'svg dasharray numbers allowed')
  equal(sanitizeBimiSvg(doc('<rect width="128" height="128" stroke-dasharray="1,a"/>')), null, 'svg dasharray invalid rejected')

  for (const value of ['translate(1,2)', 'rotate(45 64 64)', 'matrix(1 0 0 1 0 0)', 'scale(2)', 'rotate(45) translate(1,2)', 'translate(1)translate(2)']) {
    check(sanitizeBimiSvg(doc(`<rect width="128" height="128" transform="${value}"/>`)) !== null, 'svg transform allowed: ' + value)
  }
  for (const value of ['foo(1)', 'translate(1', 'translate(1) junk', 'translate(1e999)', 'translate(10001)', 'scale(1)'.repeat(17)]) {
    check(sanitizeBimiSvg(doc(`<rect width="128" height="128" transform="${value}"/>`)) === null, 'svg transform rejected: ' + value)
  }

  for (const d of ['M0 0L10 10Z', 'm0,0c1,2 3,4 5,6', 'M0 0 L100000 0', 'M0 0 L1-2']) {
    check(sanitizeBimiSvg(doc(`<path d="${d}" fill="#000"/>`)) !== null, 'svg path allowed: ' + d)
  }
  for (const d of ['M0 0 X1 1', 'M0 0 <1', 'M0 0 L1e999 1', 'M0 0 L100001 0', 'M0 0 L1e 2']) {
    check(sanitizeBimiSvg(doc(`<path d="${d}" fill="#000"/>`)) === null, 'svg path rejected: ' + d)
  }
  const longButValidD = 'M0 0 ' + '1 '.repeat(8190)
  check(sanitizeBimiSvg(doc(`<path d="${longButValidD}" fill="#000"/>`)) !== null, 'svg path with 8192 numbers accepted')
  const longD = 'M0 0 ' + '999999 '.repeat(8190)
  check(longD.length > 48 * 1024 && longD.length < 64 * 1024, 'svg long-path fixture stays under document limit')
  equal(sanitizeBimiSvg(doc(`<path d="${longD}" fill="#000"/>`)), null, 'svg path over 48 KiB rejected')
  const tooManyNumbersD = 'M0 0 ' + '1 '.repeat(8191)
  equal(sanitizeBimiSvg(doc(`<path d="${tooManyNumbersD}" fill="#000"/>`)), null, 'svg path over 8192 numbers rejected')
  check(sanitizeBimiSvg(doc('<path d="M.5.5L.6.6" fill="#000"/>')) !== null, 'svg: compact path decimals accepted by the restricted tokenizer')
  equal(sanitizeBimiSvg(doc('<path d="L0 0" fill="#000"/>')), null, 'svg: path must start with moveto')

  check(sanitizeBimiSvg(doc('<polygon points="0,0 10,10 0,10" fill="#000"/>')) !== null, 'svg points accepted')
  equal(sanitizeBimiSvg(doc('<polygon points="0,0 a,10" fill="#000"/>')), null, 'svg points invalid rejected')
  check(sanitizeBimiSvg(doc(`<polygon points="${'0 '.repeat(8192)}" fill="#000"/>`)) !== null, 'svg 8192 point numbers accepted')
  equal(sanitizeBimiSvg(doc(`<polygon points="${'0 '.repeat(8193)}" fill="#000"/>`)), null, 'svg 8193 point numbers rejected')

  /* ------------------------------------------------------------------ */
  /* 14. SVG bounds: element count, nesting, input size                 */
  /* ------------------------------------------------------------------ */
  check(sanitizeBimiSvg(doc('<g/>'.repeat(766) + RECT)) !== null, 'svg: 768 elements accepted')
  equal(sanitizeBimiSvg(doc('<g/>'.repeat(767) + RECT)), null, 'svg: 769 elements rejected')
  const nest = (n: number, body: string): string => '<g>'.repeat(n) + body + '</g>'.repeat(n)
  check(sanitizeBimiSvg(doc(nest(22, RECT))) !== null, 'svg: 22 nested groups accepted')
  equal(sanitizeBimiSvg(doc(nest(23, RECT))), null, 'svg: 23 nested groups rejected')
  check(sanitizeBimiSvg(doc('<defs><rect width="1" height="1"/></defs>')) === null, 'svg: defs-only geometry is not treated as visible')

  const exact = doc(RECT)
  const padded = exact + ' '.repeat(65536 - exact.length)
  equal(padded.length, 65536, 'svg: 64 KiB fixture exact size')
  check(sanitizeBimiSvg(padded) !== null, 'svg: 64 KiB document accepted')
  equal(sanitizeBimiSvg(padded + ' '), null, 'svg: 64 KiB + 1 document rejected')

  /* ------------------------------------------------------------------ */
  /* 15. Final invariant: discovery never asserts message authentication */
  /* ------------------------------------------------------------------ */
  const finalRecord = parseBimiRecord(RECORD)!
  check(!('verified' in finalRecord) && !('authenticated' in finalRecord), 'model: no runtime verification claim')
  check(!Object.values(finalRecord).some(value => typeof value === 'string' && /verified|authenticated/i.test(value)), 'model: no verification text smuggled into values')

  Script.exit({
    suite: 'bimi-adversarial-offline',
    passed: true,
    assertions: checks.length,
    failures: 0,
    gaps,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
    note: 'Pure mail-bimi-core.ts / mail-bimi-svg.ts only. No BimiResolver, runtime, UI, fetch, Keychain, Storage or disk cache was touched. Gaps are compatibility/correctness observations, not passing security invariants.',
  })
}

try {
  main()
} catch (error) {
  Script.exit({
    suite: 'bimi-adversarial-offline',
    passed: checks.length,
    failed: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
    checks,
    gaps,
    networkRequests: 0,
    keychainAccesses: 0,
    persistentStorageAccesses: 0,
  })
}
