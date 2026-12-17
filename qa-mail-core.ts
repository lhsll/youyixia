// 1a 离线断言：账号身份、账号索引迁移、发送隔离、正文归一化。
// 不发起网络请求，不读写 Keychain / Storage（全部走纯函数与假 store）。
import { Script } from 'scripting'
import { mailKey, parseMailKey, numericId, isSameMail, belongsTo, isMailRef } from './mail/ids'
import {
  emptyIndex, normalizeIndex, migrateLegacy, canAddKind, upsertAccount, removeAccount, setActive,
  activeAccount, seekAccountFrom, secretNameFor, findAccount, LEGACY_ACCOUNT_ID, LEGACY_SECRET_KEY,
} from './mail/accounts'
import {
  normalizeJournal, recoverInterrupted, beginSend, settle, markUnknown, hasUnknown, canSend,
  pendingFor, acknowledge, legacyPendingRecord, clientMessageId, persistJournal, loadJournal,
  SendJournalError, type JournalStore, type SendJournalCode,
} from './mail/send-journal'
import { plainBody, htmlToText, richAvailable } from './mail/richtext'
import { plainBody as uiPlainBody } from './ui'

async function main() {
  const passed: string[] = []
  function check(value: boolean, name: string) {
    if (!value) throw new Error(name)
    passed.push(name)
  }
  function throws(action: () => unknown, name: string, code?: SendJournalCode) {
    try { action() } catch (e) {
      if (code) {
        if (!(e instanceof SendJournalError) || e.code !== code) throw new Error(name)
      } else if (!(e instanceof Error)) throw new Error(name)
      passed.push(name)
      return
    }
    throw new Error(name)
  }

  /* ---------------- 邮件身份 ---------------- */
  const seek = { accountId: 'acct_lp8x2q', kind: 'numeric' as const, nativeId: '42', scope: '7' }
  check(parseMailKey(mailKey(seek))?.nativeId === '42', 'seek ref round-trip')
  check(parseMailKey(mailKey(seek))?.scope === '7', 'seek scope survives round-trip')
  check(mailKey(seek) === mailKey({ ...seek }), 'mailKey is idempotent')

  const imap = { accountId: 'acct_qq99aa', kind: 'imap-uid' as const, nativeId: '9182', scope: 'INBOX/子文件夹', revision: '1234:9182' }
  const imapKey = mailKey(imap)
  check(imapKey.split('/').length === 5, 'imap scope slash stays inside one segment')
  check(parseMailKey(imapKey)?.scope === 'INBOX/子文件夹', 'imap unicode folder round-trip')
  check(parseMailKey(imapKey)?.revision === '1234:9182', 'imap revision round-trip')

  const odd = { accountId: 'acct_odd001', kind: 'gmail' as const, nativeId: '18c9f%2F&x', scope: 'a b' }
  check(parseMailKey(mailKey(odd))?.nativeId === '18c9f%2F&x', 'percent and ampersand round-trip')
  check(parseMailKey(mailKey(odd))?.scope === 'a b', 'space in scope round-trip')

  check(parseMailKey('a/b/c/d') === null, 'reject four segments')
  check(parseMailKey('a/gmail/s/i/r/x') === null, 'reject six segments')
  check(parseMailKey('acct_aaaaaa/unknown/s/i/r') === null, 'reject unknown id kind')
  check(parseMailKey('acct_aaaaaa/gmail/s//r') === null, 'reject empty native id')
  check(parseMailKey('acct_aaaaaa/gmail/%E0%A4%A/i/r') === null, 'reject malformed percent encoding')
  check(parseMailKey(42 as unknown) === null, 'reject non-string key')
  check(parseMailKey(mailKey({ accountId: 'acct_aaaaaa', kind: 'gmail', nativeId: 'x' }))?.scope === undefined, 'omit empty scope instead of empty string')

  check(mailKey({ ...seek, accountId: 'acct_bbbbbb' }) !== mailKey(seek), 'different accounts produce different keys')
  check(isSameMail(seek, { ...seek }) && !isSameMail(seek, { ...seek, accountId: 'acct_bbbbbb' }), 'isSameMail respects account')
  check(belongsTo(seek, 'acct_lp8x2q') && !belongsTo(seek, 'acct_bbbbbb'), 'belongsTo respects account')
  check(isMailRef(seek) && !isMailRef({ accountId: 'a', kind: 'numeric', nativeId: '' }), 'isMailRef validates native id')

  check(numericId(seek) === 42, 'numericId returns safe integer')
  throws(() => numericId({ ...seek, nativeId: '0' }), 'numericId rejects zero')
  throws(() => numericId({ ...seek, nativeId: '1.5' }), 'numericId rejects decimals')
  throws(() => numericId({ ...seek, nativeId: 'abc' }), 'numericId rejects non digits')
  throws(() => numericId({ ...seek, nativeId: '9007199254740993' }), 'numericId rejects unsafe integers')
  throws(() => numericId({ ...seek, kind: 'gmail' }), 'numericId rejects foreign id kinds')
  throws(() => mailKey({ ...seek, nativeId: '' }), 'mailKey rejects empty native id')

  /* ---------------- 账号索引 ---------------- */
  check(normalizeIndex(null).accounts.length === 0, 'normalizeIndex tolerates null')
  const mixed = normalizeIndex({
    version: 1,
    activeId: 'acct_missing1',
    accounts: [
      { id: 'acct_lp8x2q', kind: 'seek', address: 'a@example.com', secretRef: LEGACY_SECRET_KEY, createdAt: '2026-11-28T00:00:00Z', legacyRef: true },
      { id: 'acct_lp8x2q', kind: 'seek', address: 'dup@example.com', secretRef: LEGACY_SECRET_KEY, createdAt: '' },
      { id: 'acct_qq99aa', kind: 'imap', address: 'qq@example.com', secretRef: 'seek-mail.acct.acct_qq99aa.secret', createdAt: '' },
      { id: 'acct_bad001', kind: 'unknown', address: 'x@example.com', secretRef: LEGACY_SECRET_KEY, createdAt: '' },
      { id: 'acct_bad002', kind: 'gmail', address: 'x@example.com', secretRef: 'other.key', createdAt: '' },
      { id: 'acct_bad003', kind: 'gmail', address: 'x@example.com', secretRef: 'seek-mail.acct.other.secret', createdAt: '' },
    ],
  })
  check(mixed.accounts.length === 2, 'normalizeIndex drops malformed and duplicate ids')
  check(mixed.activeId === undefined, 'normalizeIndex drops unknown active id')
  check(mixed.accounts[0].auth === 'api-key' && mixed.accounts[1].auth === 'app-password', 'normalizeIndex forces auth by kind')
  check(mixed.accounts[0].legacyRef === true, 'normalizeIndex keeps legacyRef flag')

  check(migrateLegacy(false, emptyIndex(), 'now').accounts.length === 0, 'migrateLegacy no-op without key')
  const migrated = migrateLegacy(true, emptyIndex(), '2026-11-28T00:00:00Z')
  check(migrated.accounts.length === 1 && migrated.activeId === LEGACY_ACCOUNT_ID, 'migrateLegacy adds legacy account')
  check(migrated.accounts[0].secretRef === LEGACY_SECRET_KEY && migrated.accounts[0].legacyRef === true, 'migrateLegacy references instead of copying')
  check(migrateLegacy(true, migrated, '2026-11-29T00:00:00Z').accounts.length === 1, 'migrateLegacy is idempotent')
  const withSeek = upsertAccount(emptyIndex(), seekAccountFrom('acct_seek01', 'me@example.com', 'now'))
  check(migrateLegacy(true, withSeek, 'now').accounts.length === 1, 'migrateLegacy skips when seek account exists')
  check(migrated.legacyMigrated === true, 'migrateLegacy marks the one-time migration')
  const afterRemoval = removeAccount(migrated, LEGACY_ACCOUNT_ID)
  check(migrateLegacy(true, afterRemoval, '2026-11-30T00:00:00Z').accounts.length === 0, 'removed legacy account is not resurrected')
  check(normalizeIndex({ version: 1, accounts: [], legacyMigrated: true }).legacyMigrated === true, 'normalizeIndex preserves the migration flag')

  check(canAddKind('seek', emptyIndex()) && !canAddKind('seek', withSeek), 'phase 0 allows a single seek account')
  check(canAddKind('gmail', withSeek) && canAddKind('imap', withSeek), 'other kinds are not limited by seek')

  const first = seekAccountFrom('acct_seek01', 'me@example.com', '2026-11-28T00:00:00Z')
  const second = seekAccountFrom('acct_seek02', 'other@example.com', '2026-11-28T00:00:00Z')
  let index = upsertAccount(emptyIndex(), first)
  index = upsertAccount(index, { ...first, address: 'me2@example.com' })
  check(index.accounts.length === 1 && index.accounts[0].address === 'me2@example.com', 'upsert replaces same account id')
  index = upsertAccount(index, second)
  check(index.accounts.length === 2 && index.activeId === 'acct_seek02', 'upsert activates the added account')
  const replaced = upsertAccount(upsertAccount(emptyIndex(), first), { ...first, id: 'acct_seek09' })
  check(replaced.accounts.length === 1, 'upsert de-duplicates same kind and address')
  check(removeAccount(index, 'acct_seek02').activeId === 'acct_seek01', 'removeAccount falls back to remaining account')
  check(removeAccount(index, 'acct_seek01').activeId === 'acct_seek02', 'removeAccount keeps unrelated active id')
  check(setActive(index, 'acct_missing1') === index, 'setActive ignores unknown id')
  check(activeAccount(emptyIndex()) === null, 'activeAccount handles empty index')
  const noActive = { version: 1 as const, accounts: index.accounts }
  check(activeAccount(noActive)?.id === 'acct_seek01', 'activeAccount falls back to first')
  check(findAccount(index, 'acct_seek02')?.address === 'other@example.com', 'findAccount locates account')
  check(secretNameFor('acct_seek01') === 'seek-mail.acct.acct_seek01.secret', 'secretNameFor namespaces account secrets')
  throws(() => secretNameFor('bad id'), 'secretNameFor rejects invalid ids')
  check(first.secretRef === secretNameFor('acct_seek01') && first.address === 'me@example.com', 'seekAccountFrom builds scoped secret ref')

  /* ---------------- 发送隔离 ---------------- */
  const rawJournal = [
    { id: 'a1', accountId: 'acct_a', scopeId: '1', state: 'unknown', attempt: 1, createdAt: 't', updatedAt: 't' },
    { id: 'a1', accountId: 'acct_a', scopeId: '1', state: 'unknown', attempt: 1, createdAt: 't', updatedAt: 't' },
    { id: 'a2', accountId: 'acct_b', scopeId: '', state: 'sent', attempt: 1, createdAt: 't', updatedAt: 't' },
    { id: 'a3', accountId: 'acct_b', scopeId: '', state: 'unknown', attempt: 1, createdAt: 't', updatedAt: 't' },
    { id: '', accountId: 'acct_b', scopeId: '', state: 'unknown', attempt: 1, createdAt: 't', updatedAt: 't' },
    { id: 'a4', accountId: 'acct_c', scopeId: '', state: 'weird', attempt: 1, createdAt: 't', updatedAt: 't' },
    null,
  ]
  let records = normalizeJournal(rawJournal)
  check(records.length === 2, 'normalizeJournal drops terminal, duplicate and malformed records')
  check(records.every(record => record.state !== 'sent'), 'normalizeJournal never keeps terminal states')

  records = normalizeJournal([
    { id: 'a5', accountId: 'acct_a', scopeId: '', state: 'sending', attempt: 3, createdAt: 't0', updatedAt: 't0' },
  ])
  const recovered = recoverInterrupted(records, 't1')
  check(recovered[0].state === 'unknown' && recovered[0].updatedAt === 't1' && recovered[0].attempt === 3, 'recoverInterrupted promotes sending to unknown')

  const started = beginSend([], { accountId: 'acct_a', scopeId: '1', id: 'a6', now: 't2' })
  check(started.record.state === 'sending' && started.record.attempt === 1, 'beginSend records a sending attempt')
  throws(() => beginSend(recovered, { accountId: 'acct_a', scopeId: '1', id: 'a7', now: 't2' }), 'beginSend blocks the same account', 'send_locked')
  throws(() => beginSend(started.records, { accountId: 'acct_a', scopeId: '2', id: 'a8', now: 't2' }), 'beginSend blocks a second scope of the same account', 'send_locked')
  throws(() => beginSend(started.records, { accountId: 'acct_a', scopeId: '1', id: 'a6', now: 't2' }), 'beginSend rejects duplicate ids', 'duplicate_id')
  const otherAccount = beginSend([], { accountId: 'acct_b', scopeId: '', id: 'b1', now: 't2' })
  check(otherAccount.records.length === 1, 'beginSend is isolated per account')
  check(canSend(recovered, 'acct_b') && !canSend(recovered, 'acct_a'), 'canSend isolates accounts')
  check(hasUnknown(recovered, 'acct_a') && !hasUnknown(recovered, 'acct_b'), 'hasUnknown isolates accounts')
  check(pendingFor(recovered, 'acct_a').length === 1 && pendingFor(recovered, 'acct_b').length === 0, 'pendingFor isolates accounts')

  const unresolved = markUnknown([...started.records], 'a6', 't3')
  check(unresolved[0].state === 'unknown' && unresolved[0].updatedAt === 't3', 'markUnknown flips state')
  check(settle(unresolved, 'a6').length === 0, 'settle clears the record')
  check(settle(unresolved, 'nope').length === 1, 'settle ignores unknown ids')
  check(acknowledge(unresolved, 'a6').length === 0, 'acknowledge unlocks')
  const legacyTwice = legacyPendingRecord(legacyPendingRecord([], 'acct_a', 't4'), 'acct_a', 't5')
  check(legacyTwice.length === 1 && legacyTwice[0].id === 'legacy:acct_a', 'legacy placeholder is added once')
  check(legacyPendingRecord(recovered, 'acct_a', 't5').length === recovered.length, 'legacy placeholder skips accounts that already have records')
  check(clientMessageId('abc12345-6789', 'example.com') === '<abc12345-6789@example.com>', 'clientMessageId formats a Message-ID')
  throws(() => clientMessageId('x', 'example.com'), 'clientMessageId rejects short tokens')
  throws(() => clientMessageId('abc12345-6789', 'bad domain'), 'clientMessageId rejects invalid domains')

  const written: unknown[][] = []
  const okStore: JournalStore = { read: () => null, write: values => { written.push(values); return true } }
  persistJournal(okStore, [...unresolved, { id: 'z', accountId: 'acct_z', scopeId: '', state: 'sent', attempt: 1, createdAt: 't', updatedAt: 't' }])
  check(written.length === 1 && (written[0] as unknown[]).length === 1, 'persistJournal prunes terminal states')
  const badStore: JournalStore = { read: () => null, write: () => false }
  throws(() => persistJournal(badStore, unresolved), 'persistJournal refuses to continue when storage fails', 'journal_unavailable')
  const loadedStore: JournalStore = { read: () => [{ id: 'r1', accountId: 'acct_a', scopeId: '', state: 'sending', attempt: 2, createdAt: 't0', updatedAt: 't0' }], write: () => true }
  check(loadJournal(loadedStore, 't9')[0].state === 'unknown', 'loadJournal promotes interrupted sends')
  check(loadJournal({ read: () => 'not-an-array', write: () => true }, 't9').length === 0, 'loadJournal tolerates corrupt payloads')

  /* ---------------- 正文归一化 ---------------- */
  check(plainBody({ bodyText: 'Plain', bodyHtml: '<b>HTML</b>' }) === 'Plain', 'plainBody prefers plain text')
  const html = '<style>hidden</style><script>hidden</script><p>Hello &amp; welcome</p><img src="https://example.com/tracker" />'
  check(plainBody({ bodyHtml: html }) === 'Hello & welcome', 'plainBody extracts inert text')
  check(htmlToText('a<br>b</p>c') === 'a\nb\nc', 'htmlToText keeps line breaks')
  check(htmlToText('<b>x</b>') === 'x', 'htmlToText does not add newlines for inline tags')
  check(!richAvailable({ bodyHtml: '   ' }) && !richAvailable(undefined) && richAvailable({ bodyHtml: '<p>x</p>' }), 'richAvailable follows html presence')
  check(uiPlainBody({ id: 1, mailboxId: 1, fromAddress: '', bodyText: 'Same' } as any) === plainBody({ bodyText: 'Same' }), 'ui re-export matches shared implementation')

  Script.exit({ passed: passed.length, checks: passed, networkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}

main().catch(e => Script.exit({ error: e instanceof Error ? e.message : String(e) }))