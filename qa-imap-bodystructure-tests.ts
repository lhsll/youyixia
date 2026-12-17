// Offline only: synthetic BODYSTRUCTURE/FETCH transcripts, injected TLS.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter } from './external-imap'
import { EXTERNAL_MAIL_LIMIT, ExternalMailError, ExternalMessage, ProviderSession } from './external-types'
import { validateAccount } from './external-validation'
import { parseImapBodyStructure } from './external-mime'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const inbox = 'imap:' + Buffer.from('INBOX').toString('base64url')
const uid = 2
type Mode = 'text' | 'attachment-nobinary' | 'attachment-binary' | 'binary-missing' | 'binary-wrong-uid' | 'rfc822' | 'encrypted' | 'oversize' | 'text-wrong-uid' | 'text-duplicate-part' | 'text-mismatch'
let mode: Mode = 'text'
let binaryCaps = false
function makeSession(): ProviderSession {
  return {
    account: validateAccount({ id: 'c'.repeat(32), provider: 'imap', address: 'fixture@example.com', name: 'Offline', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: true, createdAt: 1 }),
    secret: { password: 'abcdefghijklmnop' }, saveSecret: () => { throw new Error('unexpected secret write') },
  }
}
const PLAIN = encode('hello')
const HTML = encode('<p>hi</p>')
function header(): Uint8Array {
  return encode('From: Sender <sender@example.net>\r\nTo: fixture@example.com\r\nSubject: Partial body\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n')
}
function fullRaw(): Uint8Array {
  if (mode === 'attachment-nobinary' || mode === 'attachment-binary') {
    return encode('From: Sender <sender@example.net>\r\nTo: fixture@example.com\r\nSubject: Partial body\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="m"\r\n\r\n--m\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n--m\r\nContent-Type: application/octet-stream; name="a.bin"\r\nContent-Disposition: attachment; filename="a.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGk=\r\n--m--\r\n')
  }
  return encode('From: Sender <sender@example.net>\r\nTo: fixture@example.com\r\nSubject: Partial body\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n')
}
const TEXT_STRUCTURE = '(("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)("text" "html" ("charset" "utf-8") NIL NIL "7bit" 9 1 NIL NIL NIL NIL)"alternative" ("boundary" "b") NIL NIL NIL)'
const ATTACHMENT_STRUCTURE = '(("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)("application" "octet-stream" ("name" "a.bin") NIL NIL "base64" 4 NIL ("attachment" ("filename" "a.bin")) NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)'
function structure(): string {
  if (mode === 'rfc822') return '("message" "rfc822" NIL NIL NIL "7bit" 10 NIL ("subject" "x") ("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL) 1 NIL NIL NIL NIL)'
  if (mode === 'encrypted') return '(("application" "pgp-encrypted" NIL NIL NIL "7bit" 10 NIL NIL NIL NIL)("application" "octet-stream" NIL NIL NIL "base64" 10 NIL NIL NIL NIL)"encrypted" ("protocol" "x") NIL NIL NIL)'
  if (mode === 'oversize') return '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 3000000 1 NIL NIL NIL NIL)'
  if (mode === 'attachment-nobinary' || mode === 'attachment-binary' || mode === 'binary-missing' || mode === 'binary-wrong-uid') return ATTACHMENT_STRUCTURE
  return TEXT_STRUCTURE
}
function handler(command: FixtureCommand, socket: FixtureSocket) {
  const send = (value: string) => socket.send(value)
  if (command.name === 'CAPABILITY') { send(`* CAPABILITY IMAP4rev1 UIDPLUS${binaryCaps ? ' BINARY' : ''}\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') { send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'EXAMINE') { send(`* OK [UIDVALIDITY 5] selected\r\n${command.tag} OK selected\r\n`); return }
  if (command.name === 'UID' && /^FETCH\b/.test(command.args)) {
    if (/BODYSTRUCTURE/.test(command.args)) {
      const bytes = header()
      send(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 10:00:00 +0000" BODYSTRUCTURE ${structure()} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${bytes.byteLength}}\r\n`)
      socket.send(bytes)
      send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BINARY\.SIZE/.test(command.args)) {
      if (mode === 'binary-missing') { send(`${command.tag} OK fetch\r\n`); return }
      send(`* 1 FETCH (UID ${mode === 'binary-wrong-uid' ? 3 : uid} BINARY.SIZE[2] 2)\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BODY\.PEEK\[\]/.test(command.args)) {
      const raw = fullRaw()
      send(`* 1 FETCH (UID ${uid} BODY[] {${raw.byteLength}}\r\n`)
      socket.send(raw)
      send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BODY\.PEEK\[/.test(command.args)) {
      const recordUid = mode === 'text-wrong-uid' ? 3 : uid
      if (mode === 'text-duplicate-part') {
        send(`* 1 FETCH (UID ${recordUid} BODY[1] {${PLAIN.byteLength}}\r\n`)
        socket.send(PLAIN)
        send(` BODY[1] {${PLAIN.byteLength}}\r\n`)
        socket.send(PLAIN)
        send(`)\r\n${command.tag} OK fetch\r\n`); return
      }
      if (mode === 'text-mismatch') {
        const wrong = encode('hello!')
        send(`* 1 FETCH (UID ${recordUid} BODY[1] {${wrong.byteLength}}\r\n`)
        socket.send(wrong)
        send(` BODY[2] {${HTML.byteLength}}\r\n`)
        socket.send(HTML)
        send(`)\r\n${command.tag} OK fetch\r\n`); return
      }
      send(`* 1 FETCH (UID ${recordUid} BODY[1] {${PLAIN.byteLength}}\r\n`)
      socket.send(PLAIN)
      if (command.args.includes('BODY.PEEK[2]')) {
        send(` BODY[2] {${HTML.byteLength}}\r\n`)
        socket.send(HTML)
      }
      send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
  }
  send(`${command.tag} OK\r\n`)
}
async function run(nextMode: Mode, nextBinary: boolean) {
  mode = nextMode; binaryCaps = nextBinary
  const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
  try {
    const settled = await fixture.settle(imapAdapter.get(makeSession(), inbox, '5:2'), fixture.clock.now() + 60_000)
    return { ...settled, writes: fixture.sockets.flatMap(socket => socket.writes) }
  } finally { fixture.close() }
}
function peeked(writes: string[], section: string): boolean { return writes.some(value => new RegExp('BODY\\.PEEK\\[' + section + '\\]').test(value)) }
function fullFetch(writes: string[]): boolean { return writes.some(value => /BODY\.PEEK\[\]/.test(value)) }
async function main() {
  // Parser-level structure checks.
  const parsed = parseImapBodyStructure(TEXT_STRUCTURE)
  check(parsed.safe && parsed.text.length === 2 && parsed.text[0].section === '1' && parsed.text[1].section === '2' && parsed.attachments.length === 0, 'parse multipart/alternative sections and body text parts')
  const mixed = parseImapBodyStructure(ATTACHMENT_STRUCTURE)
  check(mixed.safe && mixed.attachments.length === 1 && mixed.attachments[0].section === '2' && mixed.attachments[0].filename === 'a.bin' && mixed.attachments[0].disposition === 'attachment', 'parse attachment section, filename and disposition')
  let literalRejected = false
  try { parseImapBodyStructure('("text" "plain" ({5} NIL) NIL NIL "7bit" 5 1 NIL NIL NIL NIL)') } catch { literalRejected = true }
  check(literalRejected, 'reject BODYSTRUCTURE literal parameters instead of misbinding them')
  check(!parseImapBodyStructure('("text" "plain" NIL NIL NIL "7bit" 3000000 1 NIL NIL NIL NIL)').safe, 'reject oversized text sections before any download')

  // Text-only fastpath.
  const text = await run('text', false)
  check(!text.error && text.result?.bodyText?.trim() === 'hello' && text.result?.bodyHtml?.trim() === '<p>hi</p>', 'text-only fastpath decodes plain and HTML sections')
  check(!fullFetch(text.writes) && peeked(text.writes, '1') && peeked(text.writes, '2'), 'text-only fastpath requests only the text sections and never the full MIME')
  check(text.writes.some(value => /BODYSTRUCTURE/.test(value)), 'text-only fastpath starts from BODYSTRUCTURE')

  // No BINARY: full fallback must keep the attachment list and export.
  const noBinary = await run('attachment-nobinary', false)
  check(!noBinary.error && noBinary.result?.attachments?.length === 1 && noBinary.result.attachments[0].size === 2 && noBinary.result.hasAttachments, 'without BINARY, attachment metadata survives via the bounded full-MIME fallback')
  check(fullFetch(noBinary.writes) && !peeked(noBinary.writes, '2'), 'without BINARY, the adapter keeps the original full-MIME path instead of a metadata-less fastpath')

  // BINARY: metadata without attachment bytes, then explicit export forces full MIME.
  const binary = await run('attachment-binary', true)
  check(!binary.error && binary.result?.attachments?.length === 1 && binary.result.attachments[0].size === 2 && binary.result.attachments[0].filename === 'a.bin', 'BINARY.SIZE supplies exact decoded attachment metadata for the fastpath')
  check(!fullFetch(binary.writes) && !peeked(binary.writes, '2'), 'BINARY fastpath never downloads the attachment body')
  const mail = binary.result as ExternalMessage
  check(!!mail, 'BINARY fastpath returns a readable mail')
  const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
  try {
    mode = 'attachment-binary'; binaryCaps = true
    const exported = await fixture.settle(imapAdapter.attachment!(makeSession(), mail, mail.attachments![0]), fixture.clock.now() + 60_000)
    const bytes = exported.result
    check(!exported.error && bytes && bytes.byteLength === 2 && bytes[0] === 72 && bytes[1] === 105, 'explicit attachment export returns exact bytes from the full MIME')
    check(fixture.sockets.flatMap(socket => socket.writes).some(value => /BODY\.PEEK\[\]/.test(value)), 'explicit attachment export forces the full-MIME path and bypasses the partial body')
  } finally { fixture.close() }

  // Safe fallbacks for structure/metadata/UID disagreement.
  check(fullFetch((await run('binary-missing', true)).writes), 'missing BINARY.SIZE falls back to full MIME')
  check(fullFetch((await run('binary-wrong-uid', true)).writes), 'BINARY.SIZE from a foreign UID falls back instead of binding to this message')
  check(fullFetch((await run('rfc822', false)).writes), 'message/rfc822 structure falls back to full MIME')
  check(fullFetch((await run('encrypted', false)).writes), 'encrypted multipart falls back to full MIME')
  check(fullFetch((await run('oversize', false)).writes), 'oversized text section falls back to the bounded full MIME')
  check(fullFetch((await run('text-wrong-uid', false)).writes), 'text FETCH from a foreign UID falls back instead of donating another message body')
  check(fullFetch((await run('text-duplicate-part', false)).writes), 'duplicate BODY section in one FETCH falls back instead of last-write-wins')
  check(fullFetch((await run('text-mismatch', false)).writes), 'text literal length disagreeing with BODYSTRUCTURE falls back to full MIME')

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0, maxMime: EXTERNAL_MAIL_LIMIT })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_bodystructure_offline_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
