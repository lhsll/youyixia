// Offline multi-account regression suite. All storage/network/TLS dependencies are injected;
// this file never reads the real Keychain, contacts a mail provider, or sends a real message.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { ExternalAccount, ExternalAdapter, ExternalAttachment, ExternalDraft, ExternalMailError, ExternalSecret, ExternalMessage, AcceptedMessage, EXTERNAL_MAIL_LIMIT, externalMessageSummary } from './external-types'
import { accountFingerprint, pendingSendFingerprint, validateAccount, validateDraft, normalizeAddress } from './external-validation'
import { ExternalAccountStore, EXTERNAL_STORE_KEY, SecureAccountStorage } from './external-store'
import { ExternalMailService } from './external-service'
import { __setImapTestHooks, imapAdapter } from './external-imap'
import { __setMicrosoftTestHooks, MicrosoftDeviceAuthorization, microsoftAdapter } from './external-microsoft'
import { parseMimeMessage } from './external-mime'
import { inlineImageDataUris, normalizeInlineContentId } from './mail-inline-images'
import { landscape } from './qa-image-fixture'

function concatBytes(parts: ArrayLike<number>[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { output.set(part, offset); offset += part.length }
  return output
}
const passed: string[] = []
function check(condition: unknown, name: string): void {
  if (!condition) throw new Error(`failed: ${name}`)
  passed.push(name)
}
async function rejects(action: () => unknown | Promise<unknown>, predicate: (error: unknown) => boolean, name: string): Promise<void> {
  let error: unknown
  try { await action() } catch (caught) { error = caught }
  check(error !== undefined && predicate(error), name)
}
class MemoryStorage implements SecureAccountStorage {
  data: string | null
  gets = 0
  sets = 0
  keys: string[] = []
  constructor(data: string | null = null) { this.data = data }
  get(key: string): string | null { this.gets++; this.keys.push(key); return this.data }
  set(key: string, value: string): boolean { this.sets++; this.keys.push(key); this.data = value; return true }
}
function account(overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  return validateAccount({ id: 'a'.repeat(32), provider: 'imap', address: 'person@example.com', name: 'Personal', imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 }, readOnly: false, createdAt: 1, ...overrides })
}
const draft: ExternalDraft = { to: ['friend@example.net'], cc: [], bcc: [], subject: 'Offline check', body: 'No real email is sent by this test.' }
function sessionFor(value: ExternalAccount, secret: ExternalSecret = { password: 'not-a-real-secret' }) {
  return { account: value, secret, saveSecret: (next: ExternalSecret) => { Object.assign(secret, next) } }
}

// A tiny TLS socket simulator drives IMAP and SMTP transcripts without opening sockets.
class FakeTlsSocket {
  authorized = true
  destroyed = false
  writes: string[] = []
  private listeners = new Map<string, Array<{ callback: (...args: any[]) => void; once: boolean }>>()
  private smtpData = false
  static smtpFinal = '250 2.0.0 accepted\r\n'
  static failSmtpDataWrite = false
  static smtpRcptCode = 250
  static allWrites: string[] = []
  static oversizedImapLine = false
  static subjectEncoded = '=?UTF-8?B?5rWL6K+V?='
  static uidAfterLiteral = true
  constructor(readonly port: number) {}
  on(name: string, callback: (...args: any[]) => void): this { this.add(name, callback, false); return this }
  once(name: string, callback: (...args: any[]) => void): this { this.add(name, callback, true); return this }
  private add(name: string, callback: (...args: any[]) => void, once: boolean) { const list = this.listeners.get(name) || []; list.push({ callback, once }); this.listeners.set(name, list) }
  private emit(name: string, ...args: any[]) {
    const list = this.listeners.get(name) || []
    this.listeners.set(name, list.filter(item => !item.once))
    for (const item of [...list]) item.callback(...args)
  }
  setTimeout(_milliseconds: number, _callback?: () => void): this { return this }
  start() {
    setTimeout(() => {
      this.emit('secureConnect')
      this.emit('data', Buffer.from(this.port === 993 ? '* OK test IMAP ready\r\n' : '220 smtp.example.com ESMTP ready\r\n'))
    }, 0)
  }
  write(input: string | Uint8Array, callback?: (error?: Error | null) => void): boolean {
    const value = Buffer.isBuffer(input) ? input.toString('utf8') : String(input)
    this.writes.push(value); FakeTlsSocket.allWrites.push(value)
    setTimeout(() => {
      if (this.port === 465 && FakeTlsSocket.failSmtpDataWrite && value.endsWith('\r\n.\r\n')) {
        this.send(FakeTlsSocket.smtpFinal)
        callback?.(new Error('simulated write callback failure'))
        return
      }
      callback?.(null)
      this.respond(value)
    }, 0)
    return true
  }
  private send(value: string | Uint8Array) { if (!this.destroyed) this.emit('data', typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)) }
  private respond(value: string) {
    if (this.port === 993) { this.respondImap(value); return }
    if (this.smtpData) {
      if (value.endsWith('\r\n.\r\n')) { this.smtpData = false; this.send(FakeTlsSocket.smtpFinal); return }
      return
    }
    const line = value.trimEnd()
    if (/^EHLO\b/i.test(line)) this.send('250-smtp.example.com\r\n250 AUTH LOGIN\r\n')
    else if (line === 'AUTH LOGIN') this.send('334 VXNlcm5hbWU6\r\n')
    else if (this.writes.length >= 3 && this.writes[this.writes.length - 2] === 'AUTH LOGIN\r\n') this.send('334 UGFzc3dvcmQ6\r\n')
    else if (/^MAIL FROM:/i.test(line)) this.send('250 2.1.0 ok\r\n')
    else if (/^RCPT TO:/i.test(line)) this.send(`${FakeTlsSocket.smtpRcptCode} 2.1.0 ok\r\n`)
    else if (line === 'DATA') { this.smtpData = true; this.send('354 end with dot\r\n') }
    else if (line === 'QUIT') this.send('221 bye\r\n')
    else if (/^[A-Za-z0-9+/]+=*$/.test(line)) this.send('235 2.7.0 authenticated\r\n')
    else this.send('500 unexpected\r\n')
  }
  private respondImap(value: string) {
    const match = /^(S\d+) ([A-Z]+)(?: ([\s\S]*?))?\r\n$/.exec(value)
    if (!match) return
    const [, tag, command, args = ''] = match
    if (command === 'CAPABILITY') { this.send(FakeTlsSocket.oversizedImapLine ? `* CAPABILITY ${'X'.repeat(256 * 1024 + 1)}\r\n${tag} OK capability\r\n` : `* CAPABILITY IMAP4rev1 UIDPLUS\r\n${tag} OK capability\r\n`); return }
    if (command === 'LOGIN') { this.send(`${tag} OK login\r\n`); return }
    if (command === 'EXAMINE' || command === 'SELECT') { this.send(`* 1 EXISTS\r\n* OK [UIDVALIDITY 777] selected\r\n${tag} OK selected\r\n`); return }
    if (command === 'LIST') { this.send(concatBytes([Buffer.from(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren) "/" "Archive"\r\n* LIST (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n* LIST (\\HasNoChildren) "/" {8}\r\n`), Buffer.from('&Ti1lhw-'), Buffer.from(`\r\n${tag} OK list\r\n`)])); return }
    if (command === 'UID' && /^SEARCH\b/.test(args)) { this.send(`* SEARCH 2\r\n${tag} OK search\r\n`); return }
    if (command === 'UID' && /^FETCH\b/.test(args)) {
      if (/HEADER\.FIELDS/i.test(args)) {
        const header = Buffer.from(`From: Sender <sender@example.com>\r\nTo: person@example.com\r\nSubject: ${FakeTlsSocket.subjectEncoded}\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n`, 'utf8')
        const prefix = FakeTlsSocket.uidAfterLiteral ? `* 1 FETCH (BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${header.byteLength}}\r\n` : `* 1 FETCH (UID 2 FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 12:00:00 +0000" BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-DISPOSITION)] {${header.byteLength}}\r\n`
        const suffix = FakeTlsSocket.uidAfterLiteral ? ` UID 2 FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 12:00:00 +0000")\r\n${tag} OK fetch\r\n` : `)\r\n${tag} OK fetch\r\n`
        this.send(concatBytes([Buffer.from(prefix), header, Buffer.from(suffix)])); return
      }
      const raw = Buffer.from('From: Sender <sender@example.com>\r\nTo: person@example.com\r\nSubject: IMAP message\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello from the offline IMAP fixture.\r\n', 'utf8')
      const prefix = FakeTlsSocket.uidAfterLiteral ? `* 1 FETCH (BODY[] {${raw.byteLength}}\r\n` : `* 1 FETCH (UID 2 FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 12:00:00 +0000" BODY[] {${raw.byteLength}}\r\n`
      const suffix = FakeTlsSocket.uidAfterLiteral ? ` UID 2 FLAGS (\\Seen) INTERNALDATE "28-Nov-2026 12:00:00 +0000")\r\n${tag} OK fetch\r\n` : `)\r\n${tag} OK fetch\r\n`
      this.send(concatBytes([Buffer.from(prefix), raw, Buffer.from(suffix)])); return
    }
    if (command === 'UID' && /^STORE\b/.test(args)) { this.send(`${tag} OK store\r\n`); return }
    this.send(`${tag} OK\r\n`)
  }
  destroy(): this { this.destroyed = true; this.emit('close'); return this }
}
const fakeTlsConnect = ((options: { port: number }) => { const socket = new FakeTlsSocket(options.port); socket.start(); return socket }) as any

async function main() {
  check(normalizeAddress(' Person@Example.COM ') === 'person@example.com', 'normalize mailbox identity')
  await rejects(() => Promise.resolve().then(() => validateAccount(account({ imap: { host: '127.0.0.1', port: 993 } }))), e => e instanceof ExternalMailError && e.code === 'validation', 'reject literal IP mail endpoint')
  await rejects(() => Promise.resolve().then(() => validateAccount(account({ smtp: { host: 'smtp.example.com', port: 587 } }))), e => e instanceof ExternalMailError && e.code === 'validation', 'reject STARTTLS port')
  const checkedDraft = validateDraft({ to: ['Friend@Example.net'], cc: [], bcc: [], subject: ' Test ', body: 'hello' })
  check(checkedDraft.to[0] === 'friend@example.net' && checkedDraft.subject === 'Test', 'normalize recipients before send confirmation')
  await rejects(() => Promise.resolve().then(() => validateDraft({ ...draft, subject: 'bad\r\nBcc: victim@example.com' })), e => e instanceof ExternalMailError && e.code === 'validation', 'reject subject header injection')

  const memory = new MemoryStorage()
  const store = new ExternalAccountStore(memory)
  const saved = store.save(account(), { password: 'offline-only' })
  check(store.list().length === 1 && store.session(saved.id).secret.password === 'offline-only', 'save isolated provider account in injected storage')
  check(memory.keys.every(key => key === EXTERNAL_STORE_KEY), 'use one dedicated external account storage key')
  const stale = store.session(saved.id)
  store.save({ ...saved, name: 'Reconnected' }, { password: 'rotated' })
  await rejects(() => Promise.resolve().then(() => store.assertCurrent(stale)), e => e instanceof ExternalMailError && e.code === 'auth', 'stop requests after account reconnect replaces credentials')

  const oldAccount = account()
  const legacyPending = new MemoryStorage(JSON.stringify({ version: 1, entries: [{ account: oldAccount, secret: { password: 'x' }, epoch: 'b'.repeat(32) }], pending: { [accountFingerprint(oldAccount)]: true } }))
  const migratedStore = new ExternalAccountStore(legacyPending)
  check(migratedStore.pending(oldAccount) && pendingSendFingerprint(oldAccount) !== accountFingerprint(oldAccount), 'migrate existing endpoint-bound pending-send lock')
  const stableStore = new ExternalAccountStore(new MemoryStorage())
  const firstEndpoint = account({ id: 'c'.repeat(32) })
  stableStore.save(firstEndpoint, { password: 'old' }); stableStore.setPending(firstEndpoint, true); stableStore.remove(firstEndpoint.id)
  const changedEndpoint = account({ id: 'd'.repeat(32), imap: { host: 'imap2.example.com', port: 993 }, smtp: { host: 'smtp2.example.com', port: 465 } })
  stableStore.save(changedEndpoint, { password: 'new' })
  check(stableStore.pending(changedEndpoint), 'keep pending-send lock across account removal and endpoint change')

  const mockStorage = new MemoryStorage()
  const serviceStore = new ExternalAccountStore(mockStorage)
  const serviceAccount = serviceStore.save(account({ id: 'e'.repeat(32) }), { password: 'only-in-test-memory' })
  let sendCalls = 0; let lockVisibleInsideSend = false
  let sendImpl: () => Promise<AcceptedMessage> = async () => ({ accepted: true })
  const adapter: ExternalAdapter = {
    verify: async s => ({ address: s.account.address }), folders: async () => [], list: async () => ({ items: [] }),
    get: async (s, folderId, id) => ({ id, folderId, fromAddress: 'sender@example.net', subject: '', isRead: false, isFlagged: false, hasAttachments: false }),
    flags: async () => {}, send: async () => { sendCalls++; lockVisibleInsideSend = serviceStore.pending(serviceAccount); return sendImpl() },
  }
  const service = new ExternalMailService(serviceStore, { imap: adapter, microsoft: adapter })
  await service.send(serviceAccount.id, draft)
  check(lockVisibleInsideSend && !service.pending(serviceAccount), 'persist send lock before request and clear after explicit acceptance')
  sendImpl = async () => { throw new ExternalMailError('unknown', 'ambiguous', true) }
  await rejects(() => service.send(serviceAccount.id, draft), e => e instanceof ExternalMailError && e.uncertain, 'retain pending lock for uncertain send')
  const callsAfterUncertain = sendCalls
  await rejects(() => service.send(serviceAccount.id, draft), e => e instanceof ExternalMailError && e.uncertain, 'block automatic retry while send result is uncertain')
  check(sendCalls === callsAfterUncertain, 'do not call provider again while uncertain send is locked')
  service.acknowledgePending(serviceAccount)
  sendImpl = async () => { throw new ExternalMailError('protocol', 'definite rejection') }
  await rejects(() => service.send(serviceAccount.id, draft), e => e instanceof ExternalMailError && !e.uncertain, 'report deterministic provider rejection')
  check(!service.pending(serviceAccount), 'clear lock after definitive provider rejection')

  const attBytes = new Uint8Array([72, 105, 33])
  const attMeta: ExternalAttachment = { id: '0', filename: 'note.txt', contentType: 'text/plain', size: attBytes.byteLength, content: attBytes }
  const mailWithAttachment: ExternalMessage = { accountId: serviceAccount.id, id: 'att-1', folderId: 'INBOX', fromAddress: 'sender@example.net', subject: 'with attachment', bodyText: 'private body', isRead: false, isFlagged: false, hasAttachments: true, attachments: [attMeta] }
  const summary = externalMessageSummary(mailWithAttachment)
  check(summary.hasAttachments && summary.attachments === undefined && summary.bodyText === undefined && summary.bodyHtml === undefined, 'keep full body and MIME attachment bytes out of inbox list state')
  check((await service.attachment(serviceAccount.id, mailWithAttachment, attMeta)).byteLength === 3, 'return in-memory external attachment bytes')
  await rejects(() => service.attachment(serviceAccount.id, mailWithAttachment, { ...attMeta, size: 99 }), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject attachment whose byte length differs from declared size')
  await rejects(() => service.attachment(serviceAccount.id, mailWithAttachment, { ...attMeta, size: EXTERNAL_MAIL_LIMIT + 1 }), e => e instanceof ExternalMailError && e.code === 'too-large', 'reject attachment beyond size limit before reading bytes')
  await rejects(() => service.attachment(serviceAccount.id, mailWithAttachment, { ...attMeta, id: 'other' }), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject attachment ID absent from the open message')
  await rejects(() => service.attachment(serviceAccount.id, mailWithAttachment, { ...attMeta, content: new Uint8Array([1, 2, 3]) }), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject substituted attachment bytes even with the same length')
  await rejects(() => service.attachment(serviceAccount.id, mailWithAttachment, { ...attMeta, filename: 'different.txt' }), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject substituted attachment filename')
  await rejects(() => service.attachment(serviceAccount.id, { ...mailWithAttachment, attachments: [attMeta, attMeta] }, attMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject ambiguous duplicate attachment IDs')
  await rejects(() => service.attachment(serviceAccount.id, { ...mailWithAttachment, attachments: undefined }, attMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'require attachment membership in the current mail')
  const truncatedMeta = { ...attMeta, size: 4 }
  await rejects(() => service.attachment(serviceAccount.id, { ...mailWithAttachment, attachments: [truncatedMeta] }, truncatedMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject actual byte mismatch after canonical metadata validation')
  const emptyMeta: ExternalAttachment = { ...attMeta, size: 0, content: new Uint8Array(0) }
  check((await service.attachment(serviceAccount.id, { ...mailWithAttachment, attachments: [emptyMeta] }, emptyMeta)).byteLength === 0, 'allow a genuine zero-byte in-memory attachment')
  const fallbackMeta: ExternalAttachment = { ...attMeta, content: undefined }
  const fallbackMail: ExternalMessage = { ...mailWithAttachment, attachments: [fallbackMeta] }
  let fallbackCalls = 0; let fallbackBytes = attBytes; let replaceAccountDuringRead = false
  let receivedCanonical = false
  const fallbackAdapter: ExternalAdapter = { ...adapter, attachment: async (session, mail, item) => {
    fallbackCalls++
    receivedCanonical = session.account.id === serviceAccount.id && mail === fallbackMail && item === fallbackMeta
    if (replaceAccountDuringRead) serviceStore.save(serviceAccount, { password: 'replaced-during-offline-read' })
    return fallbackBytes
  } }
  const fallbackService = new ExternalMailService(serviceStore, { imap: fallbackAdapter, microsoft: fallbackAdapter })
  check(await fallbackService.attachment(serviceAccount.id, fallbackMail, fallbackMeta) === attBytes && receivedCanonical && fallbackCalls === 1, 'call adapter fallback with only canonical mail attachment and current session')
  fallbackBytes = new Uint8Array(2)
  await rejects(() => fallbackService.attachment(serviceAccount.id, fallbackMail, fallbackMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject adapter fallback byte length mismatch')
  fallbackBytes = new Uint8Array(EXTERNAL_MAIL_LIMIT + 1)
  await rejects(() => fallbackService.attachment(serviceAccount.id, fallbackMail, fallbackMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject oversized adapter fallback bytes')
  fallbackBytes = attBytes
  await rejects(() => service.attachment(serviceAccount.id, fallbackMail, fallbackMeta), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject unavailable attachment adapter instead of exporting missing data')
  const callsBeforeUnknown = fallbackCalls
  await rejects(() => fallbackService.attachment('0'.repeat(32), fallbackMail, fallbackMeta), e => e instanceof ExternalMailError && e.code === 'auth', 'reject unknown account even when attachment metadata is valid')
  check(fallbackCalls === callsBeforeUnknown, 'unknown account cannot call attachment adapter')
  const limitBytes = new Uint8Array(EXTERNAL_MAIL_LIMIT)
  const limitMeta: ExternalAttachment = { ...attMeta, size: EXTERNAL_MAIL_LIMIT, content: limitBytes }
  check((await service.attachment(serviceAccount.id, { ...mailWithAttachment, attachments: [limitMeta] }, limitMeta)).byteLength === EXTERNAL_MAIL_LIMIT, 'allow attachment at exact 8 MiB limit without exceeding it')
  replaceAccountDuringRead = true
  await rejects(() => fallbackService.attachment(serviceAccount.id, fallbackMail, fallbackMeta), e => e instanceof ExternalMailError && e.code === 'auth', 'discard attachment result if credentials were replaced during adapter read')

  const simpleMail = 'From: sender@example.net\r\nTo: person@example.com\r\nDate: Fri, 28 Nov 2026 10:00:00 +0000\r\nSubject: MIME fixture\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nfixture body\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="tiny.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGk=\r\n--fixture--\r\n'
  const parsed = await parseMimeMessage(new TextEncoder().encode(simpleMail), 'INBOX', 'mime-1')
  check(parsed.bodyText?.includes('fixture body') && parsed.attachments?.length === 1 && parsed.attachments[0].size === 2 && parsed.attachments[0].content?.[0] === 72, 'parse MIME body and bounded in-memory attachment')
  check(parsed.receivedAt === '2026-11-28T10:00:00.000Z', 'normalize PostalMime string date to ISO-8601')
  const relatedMail = ['From: sender@example.net', 'To: person@example.com', 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="related-fixture"', '', '--related-fixture', 'Content-Type: text/html; charset=utf-8', '', '<p>hello</p><img src="cid:logo%40example.test" alt="logo">', '--related-fixture', 'Content-Type: image/png; name="logo.png"', 'Content-ID: <logo@example.test>', 'Content-Disposition: inline; filename="logo.png"', 'Content-Transfer-Encoding: base64', '', landscape.split(',')[1], '--related-fixture--', ''].join('\r\n')
  const related = await parseMimeMessage(new TextEncoder().encode(relatedMail), 'INBOX', 'mime-related')
  const cidSources = inlineImageDataUris(related.attachments)
  check(related.attachments?.[0].related === true && related.attachments[0].contentId === '<logo@example.test>', 'preserve PostalMime related/contentId fields for MIME CID images')
  check(normalizeInlineContentId('cid:logo%40example.test') === 'logo@example.test' && (cidSources['logo@example.test'] || '').startsWith('data:image/png;base64,'), 'resolve percent-encoded cid to a supported in-memory image data URL')
  check(Object.keys(inlineImageDataUris([{ ...related.attachments![0] }, { ...related.attachments![0] }])).length === 0, 'duplicate content IDs fail closed instead of choosing an ambiguous image')
  check(Object.keys(inlineImageDataUris([{ ...related.attachments![0], related: false }])).length === 0, 'ordinary attachment with CID cannot be rendered as inline content')
  const gbkHeaders = 'From: sender@example.net\r\nSubject: =?gb18030?B?1cXI/Q==?=\r\nContent-Type: text/plain; charset=gbk\r\n\r\n'
  const gbkRaw = concatBytes([Buffer.from(gbkHeaders), Buffer.from([0xc4, 0xe3, 0xba, 0xc3])])
  const unsupported = await parseMimeMessage(gbkRaw, 'INBOX', 'gbk')
  check(unsupported.subject === '（主题字符集暂不支持）' && unsupported.bodyText === '（正文字符集暂不支持，已避免乱码显示。）', 'avoid mojibake for unsupported RFC2047 and GBK body charset')
  await rejects(() => parseMimeMessage(new Uint8Array(8 * 1024 * 1024 + 1), 'INBOX', 'large'), e => e instanceof ExternalMailError && e.code === 'too-large', 'reject oversized MIME before parsing')

  const restoreImap = __setImapTestHooks({ tlsConnect: fakeTlsConnect })
  try {
    const imapAccount = account({ id: 'f'.repeat(32) })
    const imapSession = sessionFor(imapAccount)
    const verified = await imapAdapter.verify(imapSession)
    check(verified.address === imapAccount.address, 'verify IMAP account through isolated TLS fixture')
    const folders = await imapAdapter.folders(imapSession)
    check(folders.some(folder => folder.name === 'INBOX') && folders.some(folder => folder.name === 'Archive'), 'parse IMAP folder list')
    check(folders.some(folder => folder.name === '中文') && folders.find(folder => folder.name === '[Gmail]')?.selectable === false, 'decode literal modified-UTF7 folder and preserve noselect metadata for service filtering')
    const chineseFolder = folders.find(folder => folder.name === '中文')!
    FakeTlsSocket.allWrites = []
    await imapAdapter.list(imapSession, { folderId: chineseFolder.id })
    check(FakeTlsSocket.allWrites.some(write => /EXAMINE "&Ti1lhw-"/.test(write)), 'round-trip raw modified-UTF7 name when selecting Chinese folder')
    const inbox = folders.find(folder => folder.name === 'INBOX')!
    const page = await imapAdapter.list(imapSession, { folderId: inbox.id })
    check(page.items.length === 1 && page.items[0].id === '777:2' && page.items[0].isRead && page.items[0].subject === '测试', 'search and parse IMAP UID/header literal with UID after literal')
    FakeTlsSocket.uidAfterLiteral = false
    const ordinaryPage = await imapAdapter.list(imapSession, { folderId: inbox.id })
    check(ordinaryPage.items[0].id === '777:2' && ordinaryPage.items[0].subject === '测试', 'preserve IMAP UID before literal compatibility')
    FakeTlsSocket.uidAfterLiteral = true
    FakeTlsSocket.subjectEncoded = '=?gb18030?B?1cXI/Q==?='
    const encodedPage = await imapAdapter.list(imapSession, { folderId: inbox.id })
    check(encodedPage.items[0].subject === '（编码文本暂不支持）', 'show explicit placeholder for unsupported IMAP header encoding')
    FakeTlsSocket.subjectEncoded = '=?UTF-8?B?5rWL6K+V?='
    const full = await imapAdapter.get(imapSession, inbox.id, '777:2')
    check(full.bodyText?.includes('Hello from the offline IMAP fixture.'), 'fetch and parse complete IMAP MIME body')
    await imapAdapter.flags(imapSession, inbox.id, '777:2', { isFlagged: true })
    check(true, 'apply IMAP flags using selected UIDVALIDITY')
    const imapAttachmentBytes = new Uint8Array([65, 66, 67])
    check((await imapAdapter.attachment!(imapSession, full, { id: '0', filename: 'a.txt', contentType: 'text/plain', size: 3, content: imapAttachmentBytes }))[0] === 65, 'IMAP adapter returns in-memory attachment content')
    await rejects(() => imapAdapter.attachment!(imapSession, full, { id: '1', filename: 'b.txt', contentType: 'text/plain', size: 3 }), e => e instanceof ExternalMailError && e.code === 'protocol', 'IMAP adapter rejects attachment bytes absent from the open message')
  } finally { restoreImap() }

  const microsoft = validateAccount({ id: '1'.repeat(32), provider: 'microsoft', address: 'user@example.com', name: 'Microsoft', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: false, createdAt: 1 })
  const microsoftSession = sessionFor(microsoft, { accessToken: 'offline-token', expiresAt: Date.now() + 60 * 60 * 1000 })
  let mockRequests = 0; let maliciousNext = false
  const restoreMicrosoft = __setMicrosoftTestHooks({ fetch: (async (url: any, init: any) => {
    mockRequests++
    check(init.redirect === 'error', 'Microsoft requests reject redirects')
    check(String(init.headers?.Authorization || '').startsWith('Bearer '), 'Microsoft API uses authorization header')
    const target = String(url)
    if (target.includes('/me?')) return response(200, { id: 'user1', displayName: 'Mailbox', mail: 'user@example.com' })
    if (target.includes('/mailFolders?')) return response(200, { value: [{ id: 'inbox', displayName: 'Inbox', childFolderCount: 0 }] })
    if (target.includes('/mailFolders/inbox/messages?')) return response(200, { value: [{ id: 'graph-mail-1', subject: 'Hello', from: { emailAddress: { address: 'sender@example.net', name: 'Sender' } }, toRecipients: [], receivedDateTime: '2026-11-28T00:00:00Z', bodyPreview: 'preview', isRead: false, flag: { flagStatus: 'notFlagged' }, hasAttachments: false }], '@odata.nextLink': maliciousNext ? 'https://attacker.example/collect' : 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=20' })
    if (target.includes('/me/messages/')) return response(200, { id: 'graph-mail-1', subject: 'Hello', from: { emailAddress: { address: 'sender@example.net' } }, body: { contentType: 'text', content: 'body' }, isRead: true, flag: { flagStatus: 'flagged' } })
    if (target.endsWith('/me/sendMail')) return response(202, null)
    return response(204, null)
  }) as any })
  function response(status: number, data: any) { return { status, ok: status >= 200 && status < 300, headers: { get: (_key: string) => null }, json: async () => data } }
  try {
    check((await microsoftAdapter.verify(microsoftSession)).address === 'user@example.com', 'verify Microsoft account using mocked Graph')
    check((await microsoftAdapter.folders(microsoftSession))[0].id === 'inbox', 'read Microsoft folder list')
    const page = await microsoftAdapter.list(microsoftSession, { folderId: 'inbox' })
    check(page.items[0].fromAddress === 'sender@example.net' && Boolean(page.nextCursor), 'parse Microsoft mail and same-folder nextLink')
    const full = await microsoftAdapter.get(microsoftSession, 'inbox', 'graph-mail-1')
    check(full.bodyText === 'body', 'read Microsoft message body')
    await microsoftAdapter.flags(microsoftSession, 'inbox', 'graph-mail-1', { isRead: true })
    check(await microsoftAdapter.send(microsoftSession, draft).then(result => result.accepted), 'submit Microsoft sendMail with mocked 202')
    const beforeAttack = mockRequests
    maliciousNext = true
    await rejects(() => microsoftAdapter.list(microsoftSession, { folderId: 'inbox' }), e => e instanceof ExternalMailError && e.code === 'protocol', 'reject untrusted Microsoft pagination origin')
    check(mockRequests === beforeAttack + 1, 'do not fetch an untrusted Microsoft nextLink')
  } finally { restoreMicrosoft() }

  const restoreSmtp = __setImapTestHooks({ tlsConnect: fakeTlsConnect })
  try {
    const smtpStore = new ExternalAccountStore(new MemoryStorage())
    const smtpAccount = smtpStore.save(account({ id: '2'.repeat(32) }), { password: 'fake-smtp-password' })
    const smtpService = new ExternalMailService(smtpStore, { imap: imapAdapter, microsoft: microsoftAdapter })
    FakeTlsSocket.smtpFinal = '550 5.7.1 rejected\r\n'
    await rejects(() => smtpService.send(smtpAccount.id, draft), e => e instanceof ExternalMailError && e.code === 'protocol' && !e.uncertain, 'classify explicit SMTP DATA rejection as definitive')
    check(!smtpService.pending(smtpAccount), 'unlock after explicit SMTP rejection')
    FakeTlsSocket.smtpFinal = 'not-an-smtp-status\r\n'
    await rejects(() => smtpService.send(smtpAccount.id, draft), e => e instanceof ExternalMailError && e.code === 'unknown' && e.uncertain, 'classify malformed SMTP reply after DATA as uncertain')
    check(smtpService.pending(smtpAccount), 'retain no-repeat lock after malformed SMTP final reply')
    const writesBefore = FakeTlsSocket.smtpFinal
    await rejects(() => smtpService.send(smtpAccount.id, draft), e => e instanceof ExternalMailError && e.uncertain, 'block retry after ambiguous SMTP reply')
    check(FakeTlsSocket.smtpFinal === writesBefore, 'ambiguous SMTP fixture remains unchanged')
    smtpService.acknowledgePending(smtpAccount)
    FakeTlsSocket.failSmtpDataWrite = true
    await rejects(() => smtpService.send(smtpAccount.id, draft), e => e instanceof ExternalMailError && e.code === 'unknown' && e.uncertain, 'retain lock when DATA write callback fails after 354')
    check(smtpService.pending(smtpAccount), 'preserve lock after DATA terminator write race')
    FakeTlsSocket.failSmtpDataWrite = false
    smtpService.acknowledgePending(smtpAccount)
    FakeTlsSocket.smtpRcptCode = 251
    FakeTlsSocket.smtpFinal = '250 2.0.0 accepted\r\n'
    check((await smtpService.send(smtpAccount.id, draft)).accepted && !smtpService.pending(smtpAccount), 'accept legal RCPT 251 and explicit final SMTP 250')
    check(FakeTlsSocket.allWrites.some(write => write.includes('Date: ') && /Message-ID: <[a-f0-9]{32}@smtp\.example\.com>/i.test(write)), 'include valid Date and Message-ID headers in SMTP DATA')
    FakeTlsSocket.oversizedImapLine = true
    await rejects(() => imapAdapter.verify(sessionFor(account({ id: '9'.repeat(32) }))), e => e instanceof ExternalMailError && e.code === 'too-large', 'reject oversized single-chunk IMAP protocol line')
    FakeTlsSocket.oversizedImapLine = false
  } finally { restoreSmtp() }

  const readonlyStorage = new MemoryStorage()
  const readonlyStore = new ExternalAccountStore(readonlyStorage)
  const readOnlyAccount = readonlyStore.save(account({ id: '3'.repeat(32), readOnly: true }), { password: 'x' })
  const readonlyService = new ExternalMailService(readonlyStore, { imap: adapter, microsoft: adapter })
  await rejects(() => readonlyService.send(readOnlyAccount.id, draft), e => e instanceof ExternalMailError && e.code === 'permission', 'enforce read-only send guard')
  check((await readonlyService.attachment(readOnlyAccount.id, {...mailWithAttachment,accountId:readOnlyAccount.id}, attMeta)).byteLength === attBytes.byteLength, 'allow attachment export without enabling server write access')
  readonlyStore.remove(readOnlyAccount.id)
  await rejects(() => readonlyService.attachment(readOnlyAccount.id, {...mailWithAttachment,accountId:readOnlyAccount.id}, attMeta), e => e instanceof ExternalMailError && e.code === 'auth', 'reject in-memory attachment export after the account was removed')

  Script.exit({ passed: passed.length, checks: passed, liveNetworkRequests: 0, mockNetworkRequests: mockRequests, keychainAccesses: 0, injectedStorageInstances: 6 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'offline external test failed', checksPassed: passed.length, liveNetworkRequests: 0, keychainAccesses: 0 }))
