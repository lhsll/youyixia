// Offline only: synthetic MIME, injected TLS, no real account/storage access.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { imapAdapter } from './external-imap'
import { parseImapBodyStructure, parseMimeMessage } from './external-mime'
import { inlineImageDataUris } from './mail-inline-images'
import { validateAccount } from './external-validation'
import type { ExternalMessage, ProviderSession } from './external-types'
import { encode, ImapFixture } from './qa-imap-fixture'
import type { FixtureCommand, FixtureSocket } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error(label); checks.push(label) }
const inbox = 'imap:SU5CT1g'
const session: ProviderSession = {
  account: validateAccount({ id: 'd'.repeat(32), provider: 'imap', address: 'fixture@example.test', name: 'Offline', imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 465 }, readOnly: true, createdAt: 1 }),
  secret: { password: 'synthetic-only-password' }, saveSecret: () => { throw new Error('unexpected secret write') },
}
const prefix = 'From: sender@example.test\r\nTo: fixture@example.test\r\nSubject: Compatibility\r\nMIME-Version: 1.0\r\n'
const plain = '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)'
const binary = '("application" "octet-stream" ("name" "a.bin") NIL NIL "base64" 4 NIL ("attachment" ("filename" "a.bin")) NIL NIL)'
const mixed = '(' + plain + binary + '"mixed" ("boundary" "m") NIL NIL NIL)'
type CaseName = 'base64' | 'quoted-printable' | 'empty' | 'inline-cid' | 'named-text' | 'text-attachment' | 'rfc2231-name' | 'encoded-name' | 'duplicate-alternative' | 'body-offset' | 'extra-section' | 'invalid-octets' | 'duplicate-size' | 'uppercase-type' | 'empty-attachment'
interface Scenario { name: CaseName; structure: string; raw: Uint8Array; text: Uint8Array; fallback: boolean; expected?: string }
function textRaw(value: string, encoding = '7bit') { return encode(prefix + 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: ' + encoding + '\r\n\r\n' + value) }
function attachmentRaw(partHeaders: string, body = 'SGk=') {
  return encode(prefix + 'Content-Type: multipart/mixed; boundary="m"\r\n\r\n--m\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello\r\n--m\r\n' + partHeaders + '\r\n\r\n' + body + '\r\n--m--\r\n')
}
const scenarios: Scenario[] = [
  { name: 'base64', structure: '("text" "plain" ("charset" "utf-8") NIL NIL "base64" 8 1 NIL NIL NIL NIL)', raw: textRaw('aGVsbG8=', 'base64'), text: encode('aGVsbG8='), fallback: false, expected: 'hello' },
  { name: 'quoted-printable', structure: '("text" "plain" ("charset" "utf-8") NIL NIL "quoted-printable" 10 1 NIL NIL NIL NIL)', raw: textRaw('h=C3=A9llo', 'quoted-printable'), text: encode('h=C3=A9llo'), fallback: false, expected: 'héllo' },
  { name: 'empty', structure: '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 0 0 NIL NIL NIL NIL)', raw: textRaw(''), text: encode(''), fallback: false, expected: '' },
  { name: 'inline-cid', structure: '(("text" "html" ("charset" "utf-8") NIL NIL "7bit" 5 1 NIL NIL NIL NIL)("image" "png" NIL "<pixel>" NIL "base64" 12 NIL ("inline" NIL) NIL NIL)"related" ("boundary" "m") NIL NIL NIL)', raw: encode(prefix + 'Content-Type: multipart/related; boundary="m"\r\n\r\n--m\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>image</p><img src="cid:pixel">\r\n--m\r\nContent-Type: image/png\r\nContent-ID: <pixel>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--m--\r\n'), text: encode('hello'), fallback: true },
  { name: 'named-text', structure: '(' + plain + '("text" "plain" ("charset" "utf-8" "name" "note.txt") NIL NIL "7bit" 4 1 NIL NIL NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw('Content-Type: text/plain; charset=utf-8; name="note.txt"', 'note'), text: encode('hello'), fallback: true },
  { name: 'text-attachment', structure: '(' + plain + '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 4 1 NIL ("attachment" ("filename" "note.txt")) NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw('Content-Type: text/plain; charset=utf-8\r\nContent-Disposition: attachment; filename="note.txt"', 'note'), text: encode('hello'), fallback: true },
  { name: 'rfc2231-name', structure: '(' + plain + '("application" "octet-stream" NIL NIL NIL "base64" 4 NIL ("attachment" ("filename*" "utf-8\'\'test%20name.bin")) NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw("Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename*=utf-8''test%20name.bin\r\nContent-Transfer-Encoding: base64"), text: encode('hello'), fallback: true },
  { name: 'encoded-name', structure: '(' + plain + '("application" "octet-stream" NIL NIL NIL "base64" 4 NIL ("attachment" ("filename" "=?UTF-8?B?5rWL6K+VLmJpbg==?=")) NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw('Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="=?UTF-8?B?5rWL6K+VLmJpbg==?="\r\nContent-Transfer-Encoding: base64'), text: encode('hello'), fallback: true },
  { name: 'duplicate-alternative', structure: '(' + plain + plain + '"alternative" ("boundary" "m") NIL NIL NIL)', raw: encode(prefix + 'Content-Type: multipart/alternative; boundary="m"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nfirst\r\n--m\r\nContent-Type: text/plain\r\n\r\nsecond\r\n--m--\r\n'), text: encode('hello'), fallback: true },
  { name: 'body-offset', structure: plain, raw: textRaw('hello'), text: encode('hello'), fallback: true },
  { name: 'extra-section', structure: plain, raw: textRaw('hello'), text: encode('hello'), fallback: true },
  { name: 'invalid-octets', structure: '("text" "plain" NIL NIL NIL "7bit" NIL 1 NIL NIL NIL NIL)', raw: textRaw('hello'), text: encode(''), fallback: true },
  { name: 'uppercase-type', structure: '(' + plain + '("application" "pdf" ("name" "a.bin") NIL NIL "base64" 4 NIL ("attachment" ("filename" "a.bin")) NIL NIL)"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw('Content-Type: Application/PDF; name="a.bin"\r\nContent-Disposition: attachment; filename="a.bin"\r\nContent-Transfer-Encoding: base64'), text: encode('hello'), fallback: false, expected: 'hello' },
  { name: 'empty-attachment', structure: '(' + plain + '("application" "octet-stream" ("name" "empty.bin") NIL NIL "base64" 0 NIL ("attachment" ("filename" "empty.bin")) NIL NIL)' + binary + '"mixed" ("boundary" "m") NIL NIL NIL)', raw: attachmentRaw('Content-Type: application/octet-stream; name="empty.bin"\r\nContent-Disposition: attachment; filename="empty.bin"\r\nContent-Transfer-Encoding: base64', '\r\n--m\r\nContent-Type: application/octet-stream; name="a.bin"\r\nContent-Disposition: attachment; filename="a.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGk='), text: encode('hello'), fallback: true },
  { name: 'duplicate-size', structure: mixed, raw: attachmentRaw('Content-Type: application/octet-stream; name="a.bin"\r\nContent-Disposition: attachment; filename="a.bin"\r\nContent-Transfer-Encoding: base64'), text: encode('hello'), fallback: true },
]
let current: Scenario
function handler(command: FixtureCommand, socket: FixtureSocket) {
  const send = (value: string) => socket.send(value)
  if (command.name === 'CAPABILITY') { send(`* CAPABILITY IMAP4rev1 BINARY\r\n${command.tag} OK caps\r\n`); return }
  if (command.name === 'LOGIN') { send(`${command.tag} OK login\r\n`); return }
  if (command.name === 'EXAMINE') { send(`* OK [UIDVALIDITY 5] selected\r\n${command.tag} OK selected\r\n`); return }
  if (command.name === 'UID' && /^FETCH/.test(command.args)) {
    if (/BODYSTRUCTURE/.test(command.args)) {
      const rawText = Buffer.from(current.raw).toString('utf8')
      const header = encode(rawText.slice(0, rawText.indexOf('\r\n\r\n') + 4))
      send(`* 1 FETCH (UID 2 FLAGS () BODYSTRUCTURE ${current.structure} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${header.byteLength}}\r\n`)
      socket.send(header); send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BINARY\.SIZE/.test(command.args)) {
      const sizes = [...command.args.matchAll(/BINARY\.SIZE\[([\d.]+)\]/g)].map(match => `BINARY.SIZE[${match[1]}] ${current.name === 'empty-attachment' && match[1] === '2' ? 0 : 2}`).join(' ')
      send(`* 1 FETCH (UID 2 ${sizes}${current.name === 'duplicate-size' ? ' BINARY.SIZE[2] 2' : ''})\r\n${command.tag} OK fetch\r\n`); return
    }
    if (/BODY\.PEEK\[\]/.test(command.args)) {
      send(`* 1 FETCH (UID 2 FLAGS () BODY[] {${current.raw.byteLength}}\r\n`)
      socket.send(current.raw); send(`)\r\n${command.tag} OK fetch\r\n`); return
    }
    const offset = current.name === 'body-offset' ? '<1>' : ''
    send(`* 1 FETCH (UID 2 BODY[1]${offset} {${current.text.byteLength}}\r\n`)
    socket.send(current.text)
    if (current.name === 'extra-section') { send(' BODY[99] {5}\r\n'); socket.send(encode('other')) }
    send(`)\r\n${command.tag} OK fetch\r\n`); return
  }
  send(`${command.tag} OK\r\n`)
}
function metadata(mail: ExternalMessage) { return (mail.attachments || []).map(({ id, filename, contentType, size }) => ({ id, filename, contentType, size })) }
async function main() {
  for (const scenario of scenarios) {
    current = scenario
    const fixture = new ImapFixture(handler, { sessionIdleMs: 0 })
    try {
      const result = await fixture.settle(imapAdapter.get(session, inbox, '5:2'))
      const mail = result.result
      check(result.settled && !result.error && !!mail, scenario.name + ': readable result')
      const full = fixture.sockets.flatMap(socket => socket.writes).some(value => /BODY\.PEEK\[\]/.test(value))
      check(full === scenario.fallback, scenario.name + ': expected safe fastpath/fallback')
      if (!mail) throw new Error('missing result')
      if (scenario.fallback) {
        const expected = await parseMimeMessage(scenario.raw, inbox, '5:2')
        check(mail.bodyText === expected.bodyText && mail.bodyHtml === expected.bodyHtml, scenario.name + ': body matches original full MIME parser')
        check(JSON.stringify(metadata(mail)) === JSON.stringify(metadata(expected)), scenario.name + ': attachment identities and exact decoded sizes survive')
        if (scenario.name === 'inline-cid') check(!!inlineImageDataUris(mail.attachments).pixel, 'CID image remains available from the full MIME bytes')
        if (['text-attachment', 'rfc2231-name', 'encoded-name'].includes(scenario.name)) {
          const attachment = mail.attachments?.[0]
          check(!!attachment && attachment.content instanceof Uint8Array, scenario.name + ': parser retains exportable attachment bytes')
          if (attachment) {
            const exported = await fixture.settle(imapAdapter.attachment!(session, mail, attachment))
            check(!exported.error && exported.result?.byteLength === attachment.size, scenario.name + ': explicit attachment export still succeeds')
          }
        }
      } else check((mail.bodyText || '').trim() === scenario.expected, scenario.name + ': transfer encoding is decoded correctly')
      if (['uppercase-type', 'empty-attachment'].includes(scenario.name)) {
        check((mail.attachments?.length || 0) >= 1, scenario.name + ': canonical attachment list remains available')
        for (const attachment of mail.attachments || []) {
          // Strip in-memory bytes to exercise export after a persistent cache hit.
          const cached = { ...mail, attachments: mail.attachments?.map(({ content, ...metadata }) => metadata) }
          const member = cached.attachments!.find(item => item.id === attachment.id)!
          const exported = await fixture.settle(imapAdapter.attachment!(session, cached, member))
          check(!exported.error && exported.result?.byteLength === attachment.size, scenario.name + ': metadata-only export preserves member ' + attachment.id)
        }
      }
    } finally { fixture.close() }
  }
  let rejected = false
  try { parseImapBodyStructure('("text" "plain" NIL NIL NIL "7bit" NIL 1 NIL NIL NIL NIL)') } catch { rejected = true }
  check(rejected, 'missing octet count is not silently treated as an empty text body')
  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'imap_compatibility_failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realWrites: 0 }))
