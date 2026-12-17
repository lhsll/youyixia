// Offline only: injected TLS, virtual clock, synthetic BODYSTRUCTURE. No network.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter } from './external-imap'
import { ExternalMailError, ExternalMessage, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:' + Buffer.from('Junk').toString('base64url')
const uid = 2
type Mode = 'small' | 'html' | 'oversize' | 'attachment' | 'related' | 'split' | 'lie'
let mode: Mode = 'small'

function session(): ProviderSession {
  return {
    account: validateAccount({ id: 'e'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') },
  }
}
function header(contentType = 'text/plain; charset=utf-8'): Uint8Array {
  return encode(`From: Junk Sender <junk@example.net>\r\nTo: fixture@example.com\r\nSubject: Your verification code\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: ${contentType}\r\n\r\n`)
}
const smallText = 'Your verification code is 654321.\r\n'
const smallBytes = encode(smallText)
const htmlText = '<p>Your verification code is 654321.</p>'
const htmlBytes = encode(htmlText)
const splitText = encode('A'.repeat(99980) + '\r\ncode 654321\r\n')
const splitHtml = encode('B'.repeat(99980) + '\r\ncode 654321\r\n')
const lieBytes = encode('C'.repeat(200000))
function leaf(type: string, subtype: string, octets: number, lines: number, extra = ''): string {
  return `("${type}" "${subtype}" ("charset" "utf-8") NIL NIL "7bit" ${octets} ${lines} NIL NIL${extra} NIL NIL)`
}
function multipart(parts: string, subtype: string, boundary: string): string {
  return `(${parts}"${subtype}" ("boundary" "${boundary}") NIL NIL NIL)`
}
function structure(): string {
  if (mode === 'small') return leaf('text', 'plain', smallBytes.byteLength, 1)
  if (mode === 'html') return leaf('text', 'html', htmlBytes.byteLength, 1)
  if (mode === 'oversize') return leaf('text', 'plain', 200000, 1)
  if (mode === 'split') return multipart(leaf('text', 'plain', splitText.byteLength, 1) + leaf('text', 'html', splitHtml.byteLength, 1), 'alternative', 'b')
  if (mode === 'attachment') return multipart(leaf('text', 'plain', smallBytes.byteLength, 1) + `("application" "octet-stream" ("name" "a.bin") NIL NIL "base64" 4 NIL ("attachment" ("filename" "a.bin")) NIL NIL)`, 'mixed', 'm')
  if (mode === 'related') return multipart(leaf('text', 'html', htmlBytes.byteLength, 1) + `("image" "png" ("name" "x.png") "<cid1>" NIL "base64" 4 NIL ("inline" ("filename" "x.png")) NIL NIL)`, 'related', 'r')
  return leaf('text', 'plain', 5, 1)
}
function sectionBytes(section: string): Uint8Array {
  if (mode === 'lie') return lieBytes
  if (mode === 'split') return section === '1' ? splitText : splitHtml
  if (mode === 'html' || mode === 'related') return htmlBytes
  return smallBytes
}
function handler(command: FixtureCommand, socket: FixtureSocket) {
  const send = (value: string | Uint8Array) => socket.send(value)
  if (command.name === 'CAPABILITY') { send(`* CAPABILITY IMAP4rev1\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') { send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'EXAMINE') { send(`* OK [UIDVALIDITY 5] selected\r\n${command.tag} OK selected\r\n`); return }
  if (command.name === 'UID' && /^FETCH\b/.test(command.args)) {
    if (/BODYSTRUCTURE/.test(command.args)) {
      const bytes = header(mode === 'html' || mode === 'related' ? 'text/html; charset=utf-8' : 'multipart/alternative; boundary="b"')
      send(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 10:00:00 +0000" BODYSTRUCTURE ${structure()} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${bytes.byteLength}}\r\n`)
      send(bytes); send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BODY\.PEEK\[/.test(command.args)) {
      const sections = [...command.args.matchAll(/BODY\.PEEK\[([^\]]*)\]/g)].map(match => match[1].trim())
      let line = `* 1 FETCH (UID ${uid}`
      const payloads: Array<{ section: string; bytes: Uint8Array }> = []
      for (const section of sections) { const bytes = sectionBytes(section); payloads.push({ section, bytes }) }
      for (const item of payloads) {
        line += ` BODY[${item.section}] {${item.bytes.byteLength}}\r\n`
        send(line); send(item.bytes); line = ''
      }
      send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
  }
  send(`${command.tag} OK\r\n`)
}
async function run(nextMode: Mode, idleMs?: number): Promise<{ result?: ExternalMessage | null; error?: unknown; writes: string[]; sockets: FixtureSocket[] }> {
  mode = nextMode
  const fixture = new ImapFixture(handler, idleMs === undefined ? { sessionIdleMs: 0 } : { sessionIdleMs: idleMs })
  try {
    const settled = await fixture.settle(imapAdapter.getForJunk!(session(), inbox, `5:${uid}`), fixture.clock.now() + 120_000)
    return { ...settled, writes: fixture.sockets.flatMap(socket => socket.writes), sockets: fixture.sockets }
  } finally { fixture.close() }
}
function noFullFetch(writes: string[]): boolean { return !writes.some(value => /BODY\.PEEK\[\]/.test(value)) }
function noWrite(writes: string[]): boolean { return !writes.some(value => / (STORE|EXPUNGE|MOVE) /.test(value)) }

async function main() {
  // 1) Small plain text: read-only EXAMINE + structure + one text part.
  {
    const result = await run('small')
    check(!result.error && result.result?.bodyText?.includes('654321') === true, 'small junk text is readable')
    check(result.result?.hasAttachments === false && result.result?.attachments === undefined, 'junk result carries no attachments')
    check(result.writes.some(value => / EXAMINE /.test(value)) && !result.writes.some(value => / SELECT /.test(value)), 'junk body uses read-only EXAMINE')
    check(result.writes.some(value => /BODYSTRUCTURE/.test(value)) && result.writes.some(value => /BODY\.PEEK\[1\]/.test(value)), 'junk body uses BODYSTRUCTURE + text section')
    check(noFullFetch(result.writes) && noWrite(result.writes), 'junk body never requests full MIME or writes')
  }

  // 2) Small HTML-only text is allowed, still no attachments.
  {
    const result = await run('html')
    check(!result.error && result.result?.bodyHtml?.includes('654321') === true, 'small junk HTML is readable')
    check(noFullFetch(result.writes), 'HTML junk body never requests full MIME')
  }

  // 3) Over-budget structure: skip before any text FETCH.
  {
    const result = await run('oversize')
    check(!result.error && result.result === null, 'over-budget junk body is skipped')
    check(!result.writes.some(value => /BODY\.PEEK\[1\]/.test(value)), 'over-budget text is never requested')
    check(result.writes.some(value => /BODYSTRUCTURE/.test(value)), 'over-budget still uses BODYSTRUCTURE budget')
  }

  // 4) Attachments / inline CID images require the full reader; junk returns null.
  for (const next of ['attachment', 'related'] as const) {
    const result = await run(next)
    check(!result.error && result.result === null, next + ' junk body is skipped')
    check(!result.writes.some(value => /BODY\.PEEK\[1\]/.test(value) || /BODY\.PEEK\[2\]/.test(value)), next + ' never fetches body or attachment bytes')
    check(noFullFetch(result.writes) && noWrite(result.writes), next + ' never falls back to full MIME or writes')
  }

  // 5) Only the affordable text part is requested (plain 100 KiB, HTML 100 KiB).
  {
    const result = await run('split')
    check(!result.error && result.result?.bodyText?.includes('654321') === true, 'split junk body keeps the affordable plain part')
    check(result.writes.some(value => /BODY\.PEEK\[1\]/.test(value)) && !result.writes.some(value => /BODY\.PEEK\[2\]/.test(value)), 'split junk body never requests the over-budget part')
    check(noFullFetch(result.writes), 'split junk body never requests full MIME')
  }

  // 6) A lying server cannot make us read a larger literal.
  {
    const result = await run('lie')
    check(result.error instanceof ExternalMailError && result.error.code === 'too-large', 'lying literal length is rejected before reading')
    check(result.sockets[0]?.destroyed === true, 'lying literal closes the unusable session')
    check(noFullFetch(result.writes), 'lying literal never falls back to full MIME')
  }

  // 7) The pooled session can serve more than one junk body in a round.
  {
    mode = 'small'
    const fixture = new ImapFixture(handler, { sessionIdleMs: 90_000 })
    try {
      const first = await fixture.settle(imapAdapter.getForJunk!(session(), inbox, `5:${uid}`))
      const second = await fixture.settle(imapAdapter.getForJunk!(session(), inbox, `5:${uid}`))
      check(!first.error && !second.error && first.result?.bodyText?.includes('654321') && second.result?.bodyText?.includes('654321'), 'multiple junk bodies read successfully')
      check(fixture.sockets.length === 1, 'junk bodies reuse the pooled session')
      check(!fixture.sockets[0].writes.some(value => / (STORE|EXPUNGE|MOVE) /.test(value)), 'junk round performs no writes')
    } finally { fixture.close() }
  }

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, realWrites: 0, storageAccesses: 0, keychainAccesses: 0, virtualTime: true })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_junk_budget_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, realWrites: 0, storageAccesses: 0, keychainAccesses: 0 }))
