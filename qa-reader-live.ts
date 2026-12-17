import { Script } from 'scripting'
import { getKey, getMailboxes, listMails, getMailForReader, clearMailReaderCache, SeekMailError } from './api'
import { prepareRichHtml } from './mail-content'
import { plainBody } from './mail/richtext'
// Opt-in only, in the original project scope. No credentials or message fields leave this function.
export async function runReaderLive(): Promise<void> {
  let stage = 'credentials'; let getCalls = 0
  const base = { mutations: 0, attachmentReads: 0, renderedRemoteImages: 0, retries: 0, diskBodyWrites: 0 }
  try {
    if (!getKey()) { Script.exit({ ...base, outcome: 'not_connected', getCalls }); return }
    stage = 'mailboxes'; getCalls++; const boxes = await getMailboxes()
    stage = 'list'; getCalls++; const page = await listMails({ folder: 'inbox' })
    const header = page.data.find(mail => boxes.some(box => box.id === mail.mailboxId))
    if (!header) { Script.exit({ ...base, outcome: 'no_inbox_sample', getCalls, mailboxCount: boxes.length, headerCount: page.data.length }); return }
    stage = 'detail'; getCalls++; const start = Date.now(); const mail = await getMailForReader(header.id, true); const networkDetailMs = Date.now() - start
    if (mail.id !== header.id || mail.mailboxId !== header.mailboxId) throw new Error('identity')
    const prepared = prepareRichHtml(mail.bodyHtml || '', false)
    const text = plainBody(mail)
    stage = 'memory-cache'; const cachedStart = Date.now(); const cached = await getMailForReader(header.id); const cachedReadMs = Date.now() - cachedStart
    Script.exit({ ...base, outcome: 'passed', stage: 'done', getCalls, mailboxCount: boxes.length, headerCount: page.data.length, identityMatched: true, bodyTextChars: typeof mail.bodyText === 'string' ? mail.bodyText.length : 0, bodyHtmlChars: typeof mail.bodyHtml === 'string' ? mail.bodyHtml.length : 0, readableTextChars: text.length, sanitizedHtmlHasContent: prepared.hasContent, sanitizedTextChars: prepared.textLength, inlineImageCount: prepared.imageCount, networkDetailMs, cachedReadMs, cachedBodyMatched: cached.bodyText === mail.bodyText && cached.bodyHtml === mail.bodyHtml, listDetailReadStateEqual: header.isRead === mail.isRead })
  } catch (error) {
    const safeCodes = ['auth', 'forbidden', 'not_found', 'rate_limit', 'timeout', 'network', 'server', 'unknown', 'validation', 'redirect']
    const errorCode = error instanceof SeekMailError && safeCodes.includes(error.code) ? error.code : 'unknown'
    Script.exit({ ...base, outcome: 'stopped', stage, getCalls, errorCode, ...(error instanceof SeekMailError && typeof error.status === 'number' ? { httpStatus: error.status } : {}) })
  } finally { clearMailReaderCache() }
}
