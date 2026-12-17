// Fully offline QA for read-only folder discovery: pure selector, IMAP LIST
// metadata, Microsoft well-known endpoints/opaque ids, and the service port.
// No real network, credentials, Keychain, Storage, or mail writes.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { ExternalAccount, ExternalFolder, ExternalMailError, ExternalSecret, ProviderSession } from './external-types'
import { ExternalAccountStore } from './external-store'
import { ExternalMailService } from './external-service'
import { imapAdapter } from './external-imap'
import { __setMicrosoftTestHooks, microsoftAdapter } from './external-microsoft'
import { selectMailChatExternalFolder, planMailChatExternalFolders, planMailChatSeekFolders } from './mail-chat-folders'
import { ImapFixture } from './qa-imap-fixture'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function throws(action: () => unknown, label: string) {
  let error: unknown
  try { action() } catch (caught) { error = caught }
  check(error instanceof Error, label)
}
async function rejects(action: () => Promise<unknown>, predicate: (error: unknown) => boolean, label: string) {
  let error: unknown
  try { await action() } catch (caught) { error = caught }
  check(error !== undefined && predicate(error), label)
}
const folder = (id: string, name: string, extra: Partial<ExternalFolder> = {}): ExternalFolder => ({ id, name, ...extra })

async function main() {
  /* ---------------- pure selector: declared roles first ---------------- */
  check(selectMailChatExternalFolder([], 'archive', 'imap') === null, 'empty directory is not guessed')
  const declared = folder('a', 'Random server name', { searchUse: 'archive' })
  const named = folder('b', 'Archive')
  check(selectMailChatExternalFolder([named, declared], 'archive', 'imap')?.id === 'a', 'unique searchUse archive beats a name match')
  check(selectMailChatExternalFolder([folder('t', 'Custom', { searchUse: 'trash' })], 'trash', 'microsoft')?.id === 't', 'unique searchUse trash is selected')
  throws(() => selectMailChatExternalFolder([folder('a', 'One', { searchUse: 'archive' }), folder('b', 'Two', { searchUse: 'archive' })], 'archive', 'imap'), 'multiple declared archive roles fail closed')
  throws(() => selectMailChatExternalFolder([folder('a', 'One', { searchUse: 'trash' }), folder('b', 'Two', { searchUse: 'trash' })], 'trash', 'imap'), 'multiple declared trash roles fail closed')

  /* ---------------- Gmail All Mail fallback ---------------- */
  const allMail = folder('g-all', 'All Mail', { searchUse: 'all' })
  const gmailArchive = folder('g-arch', 'Archive')
  check(selectMailChatExternalFolder([allMail, gmailArchive], 'archive', 'gmail')?.id === 'g-all', 'Gmail unique searchUse all stands in for archive')
  check(selectMailChatExternalFolder([allMail, gmailArchive], 'archive', 'microsoft')?.id === 'g-arch', 'searchUse all is never an archive fallback for non-Gmail')
  check(selectMailChatExternalFolder([allMail], 'archive', 'imap') === null, 'non-Gmail provider does not borrow Gmail All Mail')
  check(selectMailChatExternalFolder([allMail], 'trash', 'gmail') === null, 'All Mail is never a trash fallback')
  const knownGmail = folder('g-known', '[Gmail]/All Mail')
  const gmailKnown = selectMailChatExternalFolder([knownGmail], 'archive', 'gmail')
  check(gmailKnown?.id === 'g-known' && gmailKnown.name === '[Gmail]/All Mail' && gmailKnown.searchUse === 'all', 'known [Gmail]/All Mail returns metadata explicitly marked searchUse all')
  check(selectMailChatExternalFolder([knownGmail], 'archive', 'imap') === null, 'known [Gmail]/All Mail name is ignored for other providers')
  check(selectMailChatExternalFolder([folder('g-other', '[Gmail]/All Mail', { searchUse: 'trash' })], 'archive', 'gmail') === null, 'known All Mail name with another declared role is never reused')
  check(selectMailChatExternalFolder([folder('g-other', '[Gmail]/All Mail', { searchUse: 'trash' }), folder('g-known2', '[Gmail]/All Mail')], 'archive', 'gmail')?.id === 'g-known2', 'undeclared known All Mail still resolves beside another declared-role name')
  check(selectMailChatExternalFolder([folder('g-other', '[Gmail]/All Mail', { searchUse: 'trash' }), folder('g-known2', '[Gmail]/All Mail')], 'archive', 'gmail')?.searchUse === 'all', 'resolved known All Mail is marked as all even beside a declared-role folder')
  throws(() => selectMailChatExternalFolder([folder('g1', 'All Mail', { searchUse: 'all' }), folder('g2', 'All Mail', { searchUse: 'all' })], 'archive', 'gmail'), 'multiple Gmail All Mail folders fail closed')

  /* ---------------- exact basename fallbacks ---------------- */
  for (const name of ['archive', 'ARCHIVES', '归档', '存档', 'Work/Archive']) {
    check(selectMailChatExternalFolder([folder('n', name), folder('x', 'Random')], 'archive', 'imap')?.id === 'n', `archive name ${name} is matched exactly`)
  }
  for (const name of ['trash', 'Deleted Items', 'deleted messages', 'Bin', '回收箱', '回收站', '已删除邮件', '已删除', '2024.Trash']) {
    check(selectMailChatExternalFolder([folder('n', name), folder('x', 'Random')], 'trash', 'imap')?.id === 'n', `trash name ${name} is matched exactly`)
  }
  check(selectMailChatExternalFolder([folder('n', 'my archive notes')], 'archive', 'imap') === null, 'substring names are never guessed')
  check(selectMailChatExternalFolder([folder('n', 'Archive 2024')], 'archive', 'imap') === null, 'prefix names are never guessed')
  check(selectMailChatExternalFolder([folder('t', 'Archive', { searchUse: 'trash' })], 'archive', 'imap') === null, 'declared trash named Archive is never reused as archive')
  check(selectMailChatExternalFolder([folder('t', 'Archive', { searchUse: 'trash' }), folder('a', 'Archive')], 'archive', 'imap')?.id === 'a', 'name fallback still finds an undeclared archive beside a declared-role namesake')
  check(selectMailChatExternalFolder([folder('a', 'Archive', { searchUse: 'all' })], 'archive', 'imap') === null, 'declared all named Archive is not a name fallback for non-Gmail archive')
  check(selectMailChatExternalFolder([folder('a', 'Trash', { searchUse: 'archive' })], 'trash', 'imap') === null, 'declared archive named Trash is never reused as trash')
  check(selectMailChatExternalFolder([folder('a', 'Trash', { searchUse: 'all' })], 'trash', 'gmail') === null, 'declared all named Trash is never reused as trash')
  throws(() => selectMailChatExternalFolder([folder('a', 'Archive'), folder('b', '归档')], 'archive', 'imap'), 'two name-matched archive folders fail closed')
  throws(() => selectMailChatExternalFolder([folder('a', 'Trash'), folder('b', 'Trash')], 'trash', 'imap'), 'duplicate ids/names fail closed')

  /* ---------------- junk, noselect, invalid identity ---------------- */
  check(selectMailChatExternalFolder([folder('j', 'Archive', { specialUse: 'junk' })], 'archive', 'imap') === null, 'junk is never selected by a matching name')
  check(selectMailChatExternalFolder([folder('j', 'Custom', { specialUse: 'junk', searchUse: 'archive' })], 'archive', 'imap') === null, 'junk is never selected by a declared role')
  check(selectMailChatExternalFolder([folder('n', 'Archive', { selectable: false })], 'archive', 'imap') === null, 'non-selectable archive is skipped')
  check(selectMailChatExternalFolder([folder('n', 'Archive', { selectable: false }), folder('m', 'Archive')], 'archive', 'imap')?.id === 'm', 'selectable false is skipped while a real folder remains')
  throws(() => selectMailChatExternalFolder([folder('dup', 'Archive'), folder('dup', 'Trash')], 'archive', 'imap'), 'duplicate folder ids fail closed')
  throws(() => selectMailChatExternalFolder([folder('', 'Archive')], 'archive', 'imap'), 'empty folder id fails closed')
  throws(() => selectMailChatExternalFolder([folder('bad\r\nid', 'Archive')], 'archive', 'imap'), 'folder id with CRLF fails closed')
  throws(() => selectMailChatExternalFolder([folder('a', '   ')], 'archive', 'imap'), 'blank folder name fails closed')
  throws(() => selectMailChatExternalFolder([folder('a', 'Archive', { searchUse: 'bogus' as any })], 'archive', 'imap'), 'unknown searchUse fails closed')
  throws(() => selectMailChatExternalFolder([folder('a', 'Archive', { selectable: 'yes' as any })], 'archive', 'imap'), 'invalid selectable fails closed')
  throws(() => selectMailChatExternalFolder(null as any, 'archive', 'imap'), 'non-array directory fails closed')

  /* ---------------- all-folder pure planner ---------------- */
  const completeDirectory = [
    folder('inbox', 'INBOX'),
    folder('a', 'Archive', { searchUse: 'archive' }),
    folder('t', 'Trash', { searchUse: 'trash' }),
    folder('c', 'Receipts'),
    folder('j', 'Junk', { specialUse: 'junk' }),
    folder('n', 'Containers', { selectable: false }),
  ]
  const complete = planMailChatExternalFolders(completeDirectory, 'imap')
  check(complete.entries.map(entry => entry.folder.id).sort().join(',') === 'a,c,inbox,j,t', 'all-folder plan includes every selectable folder and excludes noselect')
  check(!complete.coversAllMail && complete.coveredByAll === 0, 'no All Mail role means no location is skipped')
  check(complete.entries.find(entry => entry.folder.id === 'inbox')?.label === '收件箱', 'inbox keeps a short honest label')
  check(complete.entries.find(entry => entry.folder.id === 'a')?.label === '归档：Archive', 'archive label names the real server folder')
  check(complete.entries.find(entry => entry.folder.id === 't')?.label === '回收箱：Trash', 'trash label names the real server folder')
  check(complete.entries.find(entry => entry.folder.id === 'j')?.label === '垃圾邮件：Junk', 'junk is searched as an explicit labelled location')
  check(complete.entries.find(entry => entry.folder.id === 'c')?.label === 'Receipts', 'custom folder keeps its real name')

  const gmailDirectory = [
    folder('g-all', 'All Mail', { searchUse: 'all' }),
    folder('g-arch', 'Archive', { searchUse: 'archive' }),
    folder('g-custom', 'Receipts'),
    folder('g-drafts', 'Drafts'),
    folder('g-sent', 'Sent'),
    folder('g-trash', 'Trash', { searchUse: 'trash' }),
    folder('g-junk', 'Junk', { specialUse: 'junk' }),
    folder('g-hidden', 'Hidden', { selectable: false }),
  ]
  const gmailPlan = planMailChatExternalFolders(gmailDirectory, 'gmail')
  check(gmailPlan.entries.map(entry => entry.folder.id).sort().join(',') === 'g-all,g-arch,g-custom,g-drafts,g-junk,g-sent,g-trash', 'All Mail is searched alongside every label/custom/drafts/sent/archive folder, never used to skip one')
  check(gmailPlan.coversAllMail && gmailPlan.coveredByAll === 0, 'All Mail is a priority hint only; zero locations are skipped')
  check(gmailPlan.entries.find(entry => entry.folder.id === 'g-all')?.label === '全部邮件：All Mail', 'All Mail is labelled as a search scope, not a pure archive')
  const knownGmailPlan = planMailChatExternalFolders([folder('known', '[Gmail]/All Mail'), folder('g-trash', 'Trash', { searchUse: 'trash' }), folder('g-custom', 'Custom')], 'gmail')
  check(knownGmailPlan.coversAllMail && knownGmailPlan.entries.map(entry => entry.folder.id).sort().join(',') === 'g-custom,g-trash,known', 'known Gmail All Mail name is searched without omitting custom folders')
  const nonGmailPlan = planMailChatExternalFolders([folder('known', '[Gmail]/All Mail'), folder('g-trash', 'Trash', { searchUse: 'trash' }), folder('g-custom', 'Custom')], 'imap')
  check(!nonGmailPlan.coversAllMail && nonGmailPlan.entries.length === 3, 'non-Gmail providers never borrow an All Mail name to skip folders')
  const ambiguousPlan = planMailChatExternalFolders([folder('a1', 'All Mail', { searchUse: 'all' }), folder('a2', 'All Mail 2', { searchUse: 'all' }), folder('c', 'Custom')], 'imap')
  check(!ambiguousPlan.coversAllMail && ambiguousPlan.ambiguousAll && ambiguousPlan.entries.length === 3, 'multiple All Mail roles search the whole directory instead of guessing')
  throws(() => planMailChatExternalFolders([folder('dup', 'A'), folder('dup', 'B')], 'imap'), 'all-folder plan rejects duplicate folder identities')
  throws(() => planMailChatExternalFolders([folder('a', 'A', { searchUse: 'bogus' as any })], 'imap'), 'all-folder plan rejects an unknown role')
  throws(() => planMailChatExternalFolders([], 'bogus' as any), 'all-folder plan rejects an unknown provider')

  const seekPlan = planMailChatSeekFolders([{ id: 9, name: '归档' }, { id: 10, name: 'Receipts' }])
  check(seekPlan.entries.filter(entry => entry.folder).map(entry => entry.folder).join(',') === 'inbox,sent,trash,spam', 'Seek all-folder plan uses every documented built-in filter')
  check(!seekPlan.entries.some(entry => String(entry.folder) === 'drafts'), 'Seek does not invent an undocumented drafts filter')
  check(seekPlan.entries.filter(entry => entry.folderId !== undefined).map(entry => entry.folderId).sort((a, b) => (a || 0) - (b || 0)).join(',') === '9,10', 'Seek custom folder ids are preserved')
  check(seekPlan.entries.find(entry => entry.folderId === 9)?.label === '归档：归档', 'Seek archive is the custom 归档 folder, not a guessed status')
  check(planMailChatSeekFolders([]).entries.length === 4, 'Seek all-folder plan still queries built-ins while custom folders are unavailable')
  throws(() => planMailChatSeekFolders([{ id: 9, name: 'A' }, { id: 9, name: 'B' }]), 'Seek all-folder plan rejects duplicate folder ids')
  throws(() => planMailChatSeekFolders([{ id: 0, name: 'A' }]), 'Seek all-folder plan rejects invalid folder ids')
  throws(() => planMailChatSeekFolders([{ id: 9, name: 'Bad\r\nName' }]), 'Seek all-folder plan rejects header injection in names')

  /* ---------------- IMAP LIST metadata ---------------- */
  const imapAccount: ExternalAccount = { id: '7'.repeat(32), provider: 'imap', address: 'fixture@example.test', name: 'Offline IMAP', imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 465 }, readOnly: true, createdAt: 1 }
  const imapSession: ProviderSession = { account: imapAccount, secret: { password: 'synthetic-only-password' }, saveSecret: () => { throw new Error('unexpected secret write') } }
  const listHandler = (command: { tag: string; name: string }, socket: any) => {
    if (command.name === 'CAPABILITY') { socket.send(`* CAPABILITY IMAP4rev1\r\n${command.tag} OK caps\r\n`); return }
    if (command.name === 'LOGIN') { socket.send(`${command.tag} OK login\r\n`); return }
    if (command.name === 'LIST') {
      socket.send('* LIST (\\Archive) "/" "Archive"\r\n')
      socket.send('* LIST (\\Trash) "/" "Trash"\r\n')
      socket.send('* LIST (\\All) "/" "All Mail"\r\n')
      socket.send('* LIST (\\Junk) "/" "Junk"\r\n')
      socket.send('* LIST (\\Noselect) "/" "Containers"\r\n')
      socket.send('* LIST () "/" "Work"\r\n')
      socket.send(`${command.tag} OK list\r\n`)
      return
    }
    socket.send(`${command.tag} OK\r\n`)
  }
  const fixture = new ImapFixture(listHandler, { sessionIdleMs: 0 })
  let list: ExternalFolder[] = []
  try {
    const result = await fixture.settle(imapAdapter.folders(imapSession))
    check(!result.error && Array.isArray(result.result), 'IMAP LIST runs offline')
    list = result.result || []
  } finally { fixture.close() }
  check(list.find(item => item.name === 'Archive')?.searchUse === 'archive', 'IMAP \\Archive maps to searchUse archive')
  check(list.find(item => item.name === 'Trash')?.searchUse === 'trash' && list.find(item => item.name === 'Trash')?.specialUse === undefined, 'IMAP \\Trash maps to searchUse trash, never junk')
  check(list.find(item => item.name === 'All Mail')?.searchUse === 'all', 'IMAP \\All maps to searchUse all')
  check(list.find(item => item.name === 'Junk')?.specialUse === 'junk' && list.find(item => item.name === 'Junk')?.searchUse === undefined, 'IMAP \\Junk keeps its original specialUse junk')
  check(list.find(item => item.name === 'Containers')?.selectable === false, 'IMAP \\Noselect maps to selectable false')
  check(list.find(item => item.name === 'Work')?.searchUse === undefined && list.find(item => item.name === 'Work')?.selectable === undefined, 'ordinary IMAP folders keep no inferred role')
  check(selectMailChatExternalFolder(list, 'archive', 'imap')?.name === 'Archive', 'selector consumes the IMAP directory without guessing')
  check(selectMailChatExternalFolder(list, 'trash', 'imap')?.name === 'Trash', 'selector consumes the IMAP trash role')
  const imapPlan = planMailChatExternalFolders(list, 'imap')
  check(imapPlan.entries.map(entry => entry.folder.name).sort().join(',') === 'All Mail,Archive,INBOX,Junk,Trash,Work', 'IMAP all-folder plan includes every selectable folder, even beside \\All')
  check(imapPlan.coversAllMail && imapPlan.coveredByAll === 0, 'IMAP All Mail never suppresses Archive, Work or any other selectable folder')

  for (const duplicate of [false, true]) {
    const conflict = new ImapFixture((command, socket) => {
      if (command.name !== 'LIST') { listHandler(command, socket); return }
      if (duplicate) socket.send('* LIST (\\Archive) "/" "Archive"\r\n* LIST (\\Trash) "/" "Archive"\r\n')
      else socket.send('* LIST (\\Archive \\Trash) "/" "Archive"\r\n')
      socket.send(`${command.tag} OK list\r\n`)
    }, { sessionIdleMs: 0 })
    try {
      const result = await conflict.settle(imapAdapter.folders(imapSession))
      check(result.error instanceof ExternalMailError && result.error.code === 'protocol', duplicate ? 'conflicting roles across repeated LIST rows fail closed' : 'conflicting roles within a LIST row cannot fall back to a guessed name')
    } finally { conflict.close() }
  }

  for (const count of [220, 499, 500]) {
    const many = new ImapFixture((command, socket) => {
      if (command.name !== 'LIST') { listHandler(command, socket); return }
      socket.send(Array.from({ length: count }, (_, index) => `* LIST () \"/\" \"${index === 219 ? 'TestFlight' : 'Folder' + index}\"\r\n`).join('') + `${command.tag} OK list\r\n`)
    }, { sessionIdleMs: 0 })
    try {
      // A large single-chunk LIST drains more per-line promise continuations
      // than the ordinary 400-microtask fixture flush. Do not advance the fake
      // command timeout while those already-received lines are still draining.
      many.clock.flush = async () => { for (let microtask = 0; microtask < 4000; microtask++) await Promise.resolve() }
      const result = await many.settle(imapAdapter.folders(imapSession))
      if (count < 500) {
        check(!result.error && result.result?.length === count + 1, 'IMAP directory preserves every row beyond the old 200 limit: ' + count)
        check(result.result?.some(folder => folder.name === 'TestFlight'), 'TestFlight folder after position 200 is not silently lost: ' + count)
      } else check(result.error instanceof ExternalMailError && result.error.code === 'too-large' && result.error.message.includes('未能完整'), 'IMAP directory budget exhaustion is explicit, never a partial complete directory')
    } finally { many.close() }
  }

  /* ---------------- Microsoft adapter endpoints and real ids ---------------- */
  const microsoftAccount: ExternalAccount = { id: '8'.repeat(32), provider: 'microsoft', address: 'owner@example.test', name: 'Offline Microsoft', clientId: '12345678-1234-1234-1234-123456789abc', tenant: 'common', readOnly: true, createdAt: 1 }
  function storeWith(account: ExternalAccount, secret: ExternalSecret) {
    let raw: string | null = null
    const store = new ExternalAccountStore({ get: () => raw, set: (_key, value) => { raw = value; return true } })
    const saved = store.save(account, secret)
    return { store, saved }
  }
  function response(status: number, data: any) { return { status, ok: status >= 200 && status < 300, headers: { get: (_key: string) => null }, json: async () => data } }
  function session(secret: ExternalSecret = { accessToken: 'fake-access-token' }): ProviderSession { return { account: microsoftAccount, secret, saveSecret: next => { Object.assign(secret, next) } } }

  let requests: Array<{ url: string; init: any }> = []
  const restoreGraph = __setMicrosoftTestHooks({ fetch: (async (url: any, init: any) => { requests.push({ url: String(url), init: init || {} }); return response(200, { id: 'AAMkADAwArchiveOpaqueId', displayName: 'Archive' }) }) as any })
  try {
    const archive = await microsoftAdapter.specialFolder!(session(), 'archive')
    check(archive.id === 'AAMkADAwArchiveOpaqueId' && archive.name === 'Archive' && archive.searchUse === 'archive', 'Microsoft archive returns the real opaque id, displayName and searchUse')
    const parsed = new URL(requests[0].url)
    check(parsed.origin === 'https://graph.microsoft.com' && parsed.pathname === '/v1.0/me/mailFolders/archive' && parsed.searchParams.get('$select') === 'id,displayName', 'Microsoft archive requests the well-known endpoint with bounded fields')
    check((requests[0].init.method || 'GET') === 'GET' && requests.length === 1, 'Microsoft archive discovery is one read-only GET and performs no move')
  } finally { restoreGraph() }

  requests = []
  const restoreTrash = __setMicrosoftTestHooks({ fetch: (async (url: any, init: any) => { requests.push({ url: String(url), init: init || {} }); return response(200, { id: 'AAMkADAwDeletedOpaqueId', displayName: 'Deleted Items' }) }) as any })
  try {
    const trash = await microsoftAdapter.specialFolder!(session(), 'trash')
    check(trash.id === 'AAMkADAwDeletedOpaqueId' && trash.name === 'Deleted Items' && trash.searchUse === 'trash', 'Microsoft trash returns the real opaque id and searchUse trash')
    const parsed = new URL(requests[0].url)
    check(parsed.pathname === '/v1.0/me/mailFolders/deleteditems', 'Microsoft trash requests deleteditems, not the archive alias')
    check(requests.length === 1 && !/\/move\b/.test(requests[0].url), 'Microsoft trash discovery never calls message move')
  } finally { restoreTrash() }

  for (const malformed of [
    { data: { displayName: 'Archive' }, label: 'missing id' },
    { data: { id: 'archive', displayName: 'Archive' }, label: 'archive alias instead of opaque id' },
    { data: { id: 'DeletedItems', displayName: 'Deleted Items' }, label: 'case-varied alias' },
    { data: { id: 'AAMk\r\ninjected: header', displayName: 'Archive' }, label: 'id containing CRLF' },
    { data: { id: 987654, displayName: 'Archive' }, label: 'non-string id' },
  ]) {
    const restore = __setMicrosoftTestHooks({ fetch: (async () => response(200, malformed.data)) as any })
    try { await rejects(() => microsoftAdapter.specialFolder!(session(), 'archive'), error => error instanceof ExternalMailError, `reject malformed Microsoft special folder (${malformed.label})`) }
    finally { restore() }
  }

  /* ---------------- service port and fail-closed behavior ---------------- */
  const { store, saved } = storeWith(microsoftAccount, { accessToken: 'fake-access-token' })
  const service = new ExternalMailService(store, { imap: imapAdapter, microsoft: microsoftAdapter })
  requests = []
  const restoreService = __setMicrosoftTestHooks({ fetch: (async (url: any) => { requests.push({ url: String(url), init: {} }); return response(200, { id: 'AAMkADAwArchiveOpaqueId', displayName: 'Archive' }) }) as any })
  try {
    const found = await service.specialFolder(saved.id, 'archive')
    check(found.id === 'AAMkADAwArchiveOpaqueId' && found.searchUse === 'archive', 'service specialFolder returns the read-only adapter result through run')
    check(requests.length === 1 && new URL(requests[0].url).pathname.endsWith('/mailFolders/archive'), 'service specialFolder does not call the full folders directory')
    await rejects(() => service.specialFolder(saved.id, 'archive', () => true), error => error instanceof ExternalMailError && error.code === 'cancelled', 'cancelled specialFolder stops before the adapter request')
    check(requests.length === 1, 'cancelled specialFolder performs no extra Graph request')
  } finally { restoreService() }

  const wrongStore = storeWith(microsoftAccount, { accessToken: 'fake-access-token' })
  const wrongAdapter = { ...microsoftAdapter, specialFolder: async () => folder('AAMkADAwArchiveOpaqueId', 'Archive', { searchUse: 'trash' }) }
  const wrongService = new ExternalMailService(wrongStore.store, { imap: imapAdapter, microsoft: wrongAdapter as any })
  await rejects(() => wrongService.specialFolder(wrongStore.saved.id, 'archive'), error => error instanceof ExternalMailError && error.code === 'protocol', 'service refuses a special folder bound to another target')

  const imapStore = storeWith(imapAccount, { password: 'synthetic-only-password' })
  const imapService = new ExternalMailService(imapStore.store, { imap: imapAdapter, microsoft: microsoftAdapter })
  await rejects(() => imapService.specialFolder(imapStore.saved.id, 'archive'), error => error instanceof ExternalMailError && error.code === 'permission', 'missing adapter port throws a safe ExternalMailError, never a guessed id')
  throws(() => imapService.specialFolder(imapStore.saved.id, 'bogus' as any), 'invalid specialFolder target throws')

  let incompatibleReads = 0
  const directoryAdapter = { ...microsoftAdapter, folders: async () => [folder('container', 'Container', { selectable: false }), folder('real-folder', 'Real')], junk: async () => folder('nonselect-junk', 'Junk', { selectable: false, specialUse: 'junk' as const }), list: async () => { incompatibleReads++; return { items: [] } } }
  const compatible = new ExternalMailService(store, { imap: imapAdapter, microsoft: directoryAdapter })
  const browsable = await compatible.folders(saved.id)
  check(browsable.length === 1 && browsable[0].id === 'real-folder', 'normal folder browsing preserves the old selectable-only directory contract')
  check((await compatible.scanJunkCodes(saved.id)).length === 0 && incompatibleReads === 0, 'dedicated Junk resolver cannot trigger reads on a non-selectable folder')
  const fallbackAdapter = { ...directoryAdapter, junk: undefined, folders: async () => [folder('nonselect-junk', 'Junk', { selectable: false, specialUse: 'junk' as const })] }
  const fallback = new ExternalMailService(store, { imap: imapAdapter, microsoft: fallbackAdapter })
  check((await fallback.scanJunkCodes(saved.id)).length === 0 && incompatibleReads === 0, 'directory-based Junk fallback also skips non-selectable role metadata')

  Script.exit({ passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, nativeStorageAccesses: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'offline mail-chat folder test failed', checksPassed: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0 }))
